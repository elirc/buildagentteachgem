import { db } from '@/db';
import { logger } from './logging';
import { recordAuditEvent } from './audit';
import { notifyDeadLetter } from './notifications';
import { calculateSectionGrade } from '@/domain/rules/grades';
import { resolveSubmissionStatus } from '@/domain/rules/coursework';
import { composeGuardianDigest, startOfWeekUTC } from '@/domain/rules/digest';

export type JobType =
  | 'EmailNotification'
  | 'GradeRecalculation'
  | 'AttendanceSummary'
  | 'ReportGeneration'
  | 'EnrollmentSync'
  | 'GuardianDigest'
  | 'CourseworkSweep'
  | 'AgentRun';

export type JobStatus = 'Queued' | 'Running' | 'Succeeded' | 'Failed' | 'Retrying' | 'DeadLettered';

/**
 * The job lifecycle, written down.
 *
 * This map is documentation with teeth: it is the single place that answers
 * "can a job in state X move to state Y?". Before this existed the rules were
 * spread across runJob() and a `disabled` prop in the jobs page, and the two
 * disagreed — the page let you retry a DeadLettered job, which runJob happily
 * executed, pushing `attempts` past `maxAttempts`.
 *
 * Succeeded and DeadLettered are terminal. The only way out of DeadLettered is
 * an explicit human requeue, which resets the attempt budget.
 */
export const JOB_TRANSITIONS: Record<JobStatus, JobStatus[]> = {
  Queued: ['Running'],
  Running: ['Succeeded', 'Failed', 'DeadLettered'],
  Failed: ['Running'],
  Retrying: ['Running'],
  Succeeded: [],
  DeadLettered: ['Queued'], // requeue only
};

/** States a worker is allowed to pick up. */
export const RUNNABLE_STATUSES: JobStatus[] = ['Queued', 'Failed', 'Retrying'];

export function canRunJob(status: string): boolean {
  return RUNNABLE_STATUSES.includes(status as JobStatus);
}

/**
 * Enqueues a job in the database.
 */
export async function enqueueJob(
  type: JobType,
  payload: Record<string, any>,
  relations?: {
    studentId?: string;
    teacherId?: string;
    classSectionId?: string;
    assignmentId?: string;
  },
  client: import("@prisma/client").Prisma.TransactionClient = db
) {
  try {
    const job = await client.backgroundJob.create({
      data: {
        type,
        status: 'Queued',
        attempts: 0,
        maxAttempts: 3,
        payloadJSON: JSON.stringify(payload),
        studentId: relations?.studentId || null,
        teacherId: relations?.teacherId || null,
        classSectionId: relations?.classSectionId || null,
        assignmentId: relations?.assignmentId || null,
      },
    });

    if (client === db) {
      try {
    await logger.info({
      service: 'JobQueue',
      message: `Enqueued background job [${job.id}] of type [${type}]`,
      entityType: 'BackgroundJob',
      entityId: job.id,
      metadata: { type, jobId: job.id },
    });
      } catch { /* Optional logging does not invalidate a queued job. */ }
    }

    return job;
  } catch (err) {
    console.error('⚠️ Failed to enqueue job:', err);
    throw err;
  }
}

/**
 * Moves a dead-lettered job back into the queue with a fresh attempt budget.
 *
 * This is deliberately a separate, explicit operation rather than a special case
 * inside runJob. A dead letter means "we gave up on this and a human must look
 * at it" — if the retry button could silently drain the dead-letter queue, the
 * queue would not be telling you anything. Requeue is the human saying "I have
 * looked, I believe the cause is fixed, try again."
 *
 * Note that it does NOT execute the job. Deciding to retry and actually
 * retrying are two different actions, and conflating them means an operator who
 * wanted to inspect the payload first has already run it.
 */
export async function requeueJob(jobId: string, actorId: string): Promise<{ success: boolean; reason?: string }> {
  const before = await db.backgroundJob.findUnique({ where: { id: jobId } });

  if (!before) {
    return { success: false, reason: `Job ${jobId} not found.` };
  }

  if (!JOB_TRANSITIONS[before.status as JobStatus]?.includes('Queued')) {
    await logger.warn({
      service: 'JobQueue',
      message: `Refusing to requeue job [${jobId}]: status [${before.status}] cannot transition to Queued`,
      entityType: 'BackgroundJob',
      entityId: jobId,
    });
    return { success: false, reason: `A job in status "${before.status}" cannot be requeued.` };
  }

  const after = await db.backgroundJob.update({
    where: { id: jobId },
    data: {
      status: 'Queued',
      attempts: 0,
      errorMessage: null,
      startedAt: null,
      finishedAt: null,
    },
  });

  await recordAuditEvent({
    actorId,
    action: 'job.requeue',
    entityType: 'BackgroundJob',
    entityId: jobId,
    before,
    after,
    metadata: { previousAttempts: before.attempts, previousError: before.errorMessage },
  });

  await logger.info({
    service: 'JobQueue',
    message: `Job [${jobId}] requeued by [${actorId}] after ${before.attempts} failed attempts`,
    entityType: 'BackgroundJob',
    entityId: jobId,
    userId: actorId,
  });

  return { success: true };
}

/**
 * Atomically claims a job for execution.
 *
 * This is the whole reason a queue is not just "SELECT then UPDATE". Two
 * workers reading the same Queued row would both see it as runnable and both
 * execute it. The guard has to live in the WHERE clause of the write, so the
 * database decides the winner:
 *
 *   updateMany({ where: { id, status: { in: RUNNABLE } }, ... })
 *
 * updateMany returns a count. Exactly one caller sees count === 1; everyone
 * else sees 0 because the row no longer matches the status filter. `update`
 * could not express this — it matches on the id alone and would happily
 * overwrite a row another worker had already claimed.
 *
 * SQLite serialises writers, so this is airtight here. On Postgres the same
 * statement is still atomic, though a busy queue would want SKIP LOCKED.
 */
export async function claimJob(jobId: string): Promise<boolean> {
  const result = await db.backgroundJob.updateMany({
    where: { id: jobId, status: { in: RUNNABLE_STATUSES } },
    data: {
      status: 'Running',
      attempts: { increment: 1 },
      startedAt: new Date(),
      errorMessage: null,
    },
  });

  return result.count === 1;
}

export interface QueueRunSummary {
  processed: number;
  succeeded: number;
  failed: number;
  skipped: number;
}

/**
 * Drains up to `limit` runnable jobs, oldest first.
 *
 * `limit` is deliberately small. Several job types sleep 500ms to simulate
 * latency, so a large batch turns one HTTP request into a minute of blocking —
 * and SQLite has a single writer, so a long loop holds the write lock against
 * every page render. A real deployment runs this in a worker process on a
 * timer; here it is a button, and the button must return promptly.
 */
export async function processQueue(limit = 20): Promise<QueueRunSummary> {
  const candidates = await db.backgroundJob.findMany({
    where: { status: { in: RUNNABLE_STATUSES } },
    orderBy: { createdAt: 'asc' }, // FIFO: the oldest work has waited longest
    select: { id: true },
    take: limit,
  });

  const summary: QueueRunSummary = { processed: 0, succeeded: 0, failed: 0, skipped: 0 };

  for (const { id } of candidates) {
    // runJob claims internally, so a job taken by someone else since the
    // candidate query simply returns false here.
    const before = await db.backgroundJob.findUnique({ where: { id }, select: { status: true } });
    if (!before || !canRunJob(before.status)) {
      summary.skipped++;
      continue;
    }

    const ok = await runJob(id);
    summary.processed++;
    if (ok) summary.succeeded++;
    else summary.failed++;
  }

  await logger.info({
    service: 'BackgroundJobWorker',
    message: `Queue drain complete: processed ${summary.processed}, succeeded ${summary.succeeded}, failed ${summary.failed}, skipped ${summary.skipped}`,
    metadata: { ...summary, limit },
  });

  return summary;
}

/**
 * Worker execution simulation.
 * Resolves a specific job ID by running the associated mock or real logic.
 */
export async function runJob(jobId: string): Promise<boolean> {
  const job = await db.backgroundJob.findUnique({
    where: { id: jobId },
  });

  if (!job) {
    throw new Error(`Job ${jobId} not found.`);
  }

  // Refuse work the state machine forbids. Returning false rather than throwing
  // keeps the existing boolean contract with retryJobAction: a UI that races the
  // worker should get "nothing happened", not a 500.
  if (!canRunJob(job.status)) {
    await logger.warn({
      service: 'BackgroundJobWorker',
      message: `Refusing to execute job [${job.id}]: status [${job.status}] is not runnable`,
      entityType: 'BackgroundJob',
      entityId: job.id,
      metadata: { status: job.status, runnable: RUNNABLE_STATUSES },
    });
    return false;
  }

  // Claim the job before doing any work. If the claim fails, another worker
  // already took it between our read and our write — that is a normal outcome,
  // not an error.
  const claimed = await claimJob(jobId);
  if (!claimed) {
    await logger.warn({
      service: 'BackgroundJobWorker',
      message: `Job [${jobId}] was claimed by another worker; skipping`,
      entityType: 'BackgroundJob',
      entityId: jobId,
    });
    return false;
  }

  await logger.info({
    service: 'BackgroundJobWorker',
    message: `Executing job [${job.id}] of type [${job.type}] (Attempt ${job.attempts + 1}/${job.maxAttempts})`,
    entityType: 'BackgroundJob',
    entityId: job.id,
  });

  try {
    const payload = JSON.parse(job.payloadJSON);

    // Simulate work based on Job Type
    switch (job.type) {
      case 'GradeRecalculation': {
        const { sectionId } = payload;
        if (!sectionId) throw new Error('Missing parameter: sectionId');

        // Real work! Fetch all student enrollments in the section and recalculate their final grades
        const enrollments = await db.enrollment.findMany({
          where: { classSectionId: sectionId, status: 'Enrolled' },
          include: { student: true },
        });

        for (const enroll of enrollments) {
          const submissions = await db.submission.findMany({
            where: { studentId: enroll.studentId, assignment: { classSectionId: sectionId } },
            include: { assignment: true },
          });

          const calculated = calculateSectionGrade(
            submissions.map((sub) => ({
              status: sub.status,
              score: sub.score,
              pointsPossible: sub.assignment.pointsPossible,
            }))
          );

          // Update the student enrollment finalGrade in the database
          await db.enrollment.update({
            where: { id: enroll.id },
            data: { finalGrade: calculated.percentage },
          });
        }
        break;
      }

      case 'CourseworkSweep': {
        const now = new Date();

        // Only assignments that are live and overdue. Drafts have no submission
        // rows at all, and anything not yet due cannot be late.
        const overdue = await db.assignment.findMany({
          where: { status: { in: ['Published', 'Closed'] }, dueDate: { lt: now } },
          select: { id: true, dueDate: true, classSectionId: true },
          take: 500, // bounded: a sweep must not become an unbounded table scan
        });

        if (overdue.length === 0) {
          await logger.info({
            service: 'BackgroundJobWorker',
            message: 'Coursework sweep: no overdue assignments to scan',
            entityType: 'BackgroundJob',
            entityId: job.id,
          });
          break;
        }

        const dueById = new Map(overdue.map((a) => [a.id, a]));

        const submissions = await db.submission.findMany({
          where: {
            assignmentId: { in: overdue.map((a) => a.id) },
            // Graded/Returned work is excluded in the query as well as in the
            // rule. Cheaper, and it keeps a teacher's judgement out of reach of
            // the sweep even if the rule were ever loosened.
            status: { notIn: ['Graded', 'Returned'] },
          },
          select: { id: true, status: true, submittedAt: true, assignmentId: true },
        });

        const toMissing: string[] = [];
        const toLate: string[] = [];
        const affectedSections = new Set<string>();

        for (const sub of submissions) {
          const assignment = dueById.get(sub.assignmentId);
          if (!assignment) continue;

          const next = resolveSubmissionStatus({
            current: sub.status,
            dueDate: assignment.dueDate,
            submittedAt: sub.submittedAt,
            now,
          });

          if (next === 'Missing') toMissing.push(sub.id);
          else if (next === 'Late') toLate.push(sub.id);
          else continue;

          affectedSections.add(assignment.classSectionId);
        }

        if (toMissing.length > 0) {
          await db.submission.updateMany({ where: { id: { in: toMissing } }, data: { status: 'Missing' } });
        }
        if (toLate.length > 0) {
          await db.submission.updateMany({ where: { id: { in: toLate } }, data: { status: 'Late' } });
        }

        // updateMany does not return the changed rows, so per-row audit events
        // are not available from it. One summary event per sweep is the honest
        // alternative: it records what the system did without inventing
        // per-record provenance the query cannot supply.
        if (toMissing.length + toLate.length > 0) {
          await recordAuditEvent({
            actorId: 'system',
            action: 'coursework.sweep',
            entityType: 'BackgroundJob',
            entityId: job.id,
            after: {
              markedMissing: toMissing.length,
              markedLate: toLate.length,
              sectionsAffected: [...affectedSections],
            },
          });
        }

        // One recalculation per section, not per submission.
        for (const sectionId of affectedSections) {
          await enqueueJob('GradeRecalculation', { sectionId }, { classSectionId: sectionId });
        }

        await logger.info({
          service: 'BackgroundJobWorker',
          message: `Coursework sweep: scanned ${overdue.length} overdue assignments, marked ${toMissing.length} missing and ${toLate.length} late across ${affectedSections.size} sections`,
          entityType: 'BackgroundJob',
          entityId: job.id,
          metadata: { markedMissing: toMissing.length, markedLate: toLate.length },
        });

        break;
      }

      case 'AttendanceSummary': {
        const { sectionId, runDate } = payload;
        if (!sectionId) throw new Error('Missing parameter: sectionId');
        if (runDate === null || runDate === undefined) {
          // Trigger the exact seeded failure error for learning:
          throw new TypeError("Cannot read properties of null (reading 'toISOString') at attendanceSummaryJob (C:\\packages\\jobs\\attendance.ts:42:25)");
        }
        break;
      }

      case 'GuardianDigest': {
        const { studentId } = payload;
        if (!studentId) throw new Error('Missing parameter: studentId');

        const periodStart = startOfWeekUTC(new Date());
        const periodEnd = new Date(periodStart.getTime() + 7 * 24 * 60 * 60 * 1000);

        const student = await db.student.findUniqueOrThrow({
          where: { id: studentId },
          include: {
            enrollments: {
              where: { status: 'Enrolled' },
              include: { classSection: { include: { course: true } } },
            },
            interventionPlans: { where: { status: 'Active' }, take: 1 },
          },
        });

        const submissions = await db.submission.findMany({
          where: { studentId },
          include: { assignment: { include: { classSection: { include: { course: true } } } } },
        });

        const attendance = await db.attendance.findMany({
          where: { studentId, date: { gte: periodStart, lt: periodEnd } },
        });

        const upcoming = await db.assignment.findMany({
          where: {
            status: 'Published',
            dueDate: { gte: new Date(), lt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) },
            classSection: { enrollments: { some: { studentId, status: 'Enrolled' } } },
          },
          include: { classSection: { include: { course: true } } },
          orderBy: { dueDate: 'asc' },
        });

        // ONLY 'Shared' notes. An allowlist, never a denylist: a new visibility
        // level added later must default to invisible to a guardian, not
        // visible because nobody remembered to exclude it.
        const sharedNotes = await db.supportNote.findMany({
          where: { studentId, visibility: 'Shared' },
          orderBy: { createdAt: 'desc' },
          take: 5,
        });

        const composed = composeGuardianDigest({
          student: {
            firstName: student.firstName,
            lastName: student.lastName,
            guardianName: student.guardianName,
          },
          periodStart,
          periodEnd,
          sections: student.enrollments.map((e) => ({
            courseCode: e.classSection.course.code,
            courseTitle: e.classSection.course.title,
            finalGrade: e.finalGrade,
          })),
          newGrades: submissions
            .filter((s) => (s.status === 'Graded' || s.status === 'Returned') && s.gradedAt && s.gradedAt >= periodStart)
            .map((s) => ({
              assignmentTitle: s.assignment.title,
              courseCode: s.assignment.classSection.course.code,
              score: s.score,
              pointsPossible: s.assignment.pointsPossible,
            })),
          absences: attendance.filter((a) => a.status === 'Absent').length,
          tardies: attendance.filter((a) => a.status === 'Tardy').length,
          missingAssignments: submissions
            .filter((s) => s.status === 'Missing')
            .map((s) => ({
              assignmentTitle: s.assignment.title,
              courseCode: s.assignment.classSection.course.code,
            })),
          upcoming: upcoming.map((a) => ({
            assignmentTitle: a.title,
            courseCode: a.classSection.course.code,
            dueDate: a.dueDate,
          })),
          sharedNotes: sharedNotes.map((n) => ({ noteType: n.noteType, content: n.content })),
          activePlan: student.interventionPlans[0]
            ? {
                summary: student.interventionPlans[0].summary,
                followUpDate: student.interventionPlans[0].followUpDate,
              }
            : null,
        });

        // upsert on [studentId, periodStart]: regenerating a week updates the
        // existing draft instead of stacking duplicates.
        await db.guardianDigest.upsert({
          where: { studentId_periodStart: { studentId, periodStart } },
          create: {
            studentId,
            periodStart,
            periodEnd,
            status: 'Draft',
            subject: composed.subject,
            bodyText: composed.bodyText,
            metricsJSON: JSON.stringify(composed.metrics),
          },
          update: {
            subject: composed.subject,
            bodyText: composed.bodyText,
            metricsJSON: JSON.stringify(composed.metrics),
            // Regeneration returns it to Draft: an approved-and-sent digest
            // whose content silently changed would be a lie about what was sent.
            status: 'Draft',
            sentAt: null,
          },
        });

        await logger.info({
          service: 'BackgroundJobWorker',
          message: `Guardian digest composed for student [${studentId}] covering ${periodStart.toISOString().slice(0, 10)}`,
          entityType: 'BackgroundJob',
          entityId: job.id,
          metadata: composed.metrics,
        });

        break;
      }

      case 'EmailNotification':
      case 'ReportGeneration':
      case 'EnrollmentSync':
      case 'AgentRun':
        // Simulated latency
        await new Promise((resolve) => setTimeout(resolve, 500));
        break;

      default:
        throw new Error(`Unsupported job type: ${job.type}`);
    }

    // Mark as Succeeded
    await db.backgroundJob.update({
      where: { id: jobId },
      data: {
        status: 'Succeeded',
        finishedAt: new Date(),
      },
    });

    await logger.info({
      service: 'BackgroundJobWorker',
      message: `Job [${job.id}] completed successfully`,
      entityType: 'BackgroundJob',
      entityId: job.id,
    });

    return true;
  } catch (err) {
    const errorMsg = (err as Error).stack || (err as Error).message;
    const isDeadLetter = job.attempts + 1 >= job.maxAttempts;
    const nextStatus: JobStatus = isDeadLetter ? 'DeadLettered' : 'Failed';

    await db.backgroundJob.update({
      where: { id: jobId },
      data: {
        status: nextStatus,
        errorMessage: errorMsg,
        finishedAt: new Date(),
      },
    });

    await logger.error({
      service: 'BackgroundJobWorker',
      message: `Job [${job.id}] failed during execution: ${(err as Error).message}. Transitioned to status: [${nextStatus}]`,
      entityType: 'BackgroundJob',
      entityId: job.id,
      metadata: { error: errorMsg, attempts: job.attempts + 1 },
    });

    // Only on dead-letter, not on every failure. A job with retries left will
    // probably succeed on the next attempt, and alerting on transient failures
    // is how an inbox becomes noise.
    if (isDeadLetter) {
      await notifyDeadLetter({ id: job.id, type: job.type, errorMessage: (err as Error).message });
    }

    return false;
  }
}
