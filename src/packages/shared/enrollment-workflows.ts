import type { Prisma } from '@prisma/client';
import { recordAuditEvent as audit } from '@/observability/audit';
import { enqueueJob as enqueue, type JobType } from '@/observability/jobs';
import { selectWaitlistPromotion } from '@/domain/rules/enrollment';
export async function backfillStudentWork(db: Prisma.TransactionClient, studentId: string, classSectionId: string) {
  const assignments = await db.assignment.findMany({ where: { classSectionId, status: { in: ['Published', 'Closed'] } }, select: { id: true } });
  const existing = await db.submission.findMany({ where: { studentId, assignmentId: { in: assignments.map(a => a.id) } }, select: { assignmentId: true } });
  const seen = new Set(existing.map(row => row.assignmentId));
  const missing = assignments.filter(row => !seen.has(row.id));
  if (!missing.length) return 0;
  return (await db.submission.createMany({ data: missing.map(row => ({ assignmentId: row.id, studentId, status: 'NotStarted' })) })).count;
}
export async function promoteWaitlistInTransaction(db: Prisma.TransactionClient, actorId: string, classSectionId: string) {
  const recordAuditEvent = (input: Parameters<typeof audit>[0]) => audit(input, db);
  const enqueueJob = (type: JobType, payload: Record<string, unknown>, relations?: Parameters<typeof enqueue>[2]) => enqueue(type, payload, relations, db);

  const section = await db.classSection.findUniqueOrThrow({ where: { id: classSectionId }, include: { teacher: true } });
  if (section.teacher.employmentStatus !== 'Active') return { promoted: false, reason: 'Teacher is not active.' };

  // Recount inside the same transaction after the drop. Reusing a count captured before
  // the mutation is the classic bug in this function: it makes the section look
  // full and silently skips the promotion.
  const currentEnrollmentCount = await db.enrollment.count({
    where: { classSectionId, status: 'Enrolled' },
  });

  const waitlisted = await db.enrollment.findMany({
    where: { classSectionId, status: 'Waitlisted' },
    include: { student: { select: { id: true, enrollmentStatus: true } } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });

  const decision = selectWaitlistPromotion({
    candidates: waitlisted.map((w) => ({
      enrollmentId: w.id,
      studentId: w.studentId,
      studentStatus: w.student.enrollmentStatus,
      // createdAt is when the waitlist row was written, i.e. when they queued.
      queuedAt: w.createdAt,
    })),
    currentEnrollmentCount,
    sectionCapacity: section.capacity,
    sectionStatus: section.status,
  });

  if (!decision.promote) {
    return { promoted: false, reason: decision.reason };
  }

  const beforeRow = waitlisted.find((w) => w.id === decision.enrollmentId);

  // UPDATE the existing waitlist row — never create a new Enrollment.
  // @@unique([studentId, classSectionId]) means a second row is impossible, and
  // trying would surface as a constraint violation instead of a promotion.
  const winner = await db.enrollment.updateMany({
    where: { id: decision.enrollmentId, classSectionId, status: 'Waitlisted' },
    data: { status: 'Enrolled', enrolledAt: new Date() },
  });
  if (winner.count !== 1) throw new Error('Waitlist changed; refresh and retry.');
  const promoted = await db.enrollment.findUniqueOrThrow({ where: { id: decision.enrollmentId } });
  await backfillStudentWork(db, decision.studentId!, classSectionId);

  await recordAuditEvent({
    actorId,
    action: 'enrollment.promote',
    entityType: 'Enrollment',
    entityId: decision.enrollmentId,
    before: beforeRow,
    after: promoted,
    metadata: { seatsBefore: currentEnrollmentCount, capacity: section.capacity },
  });

  await enqueueJob(
    'EmailNotification',
    { studentId: decision.studentId, classSectionId, reason: 'waitlist-promotion' },
    { classSectionId, studentId: decision.studentId }
  );
  await enqueueJob('GradeRecalculation', { sectionId: classSectionId }, { classSectionId });


  return { promoted: true, studentId: decision.studentId };

}
