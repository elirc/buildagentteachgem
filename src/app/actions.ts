"use server";
import { revalidatePath } from 'next/cache';
import { db } from '@/db';
import { getActiveUser, setActiveUserCookie } from '@/shared/auth';
import { requireAction, requireSectionWrite, requireStudentWrite } from '@/shared/action-permissions';
import { schoolMutation } from '@/shared/school-mutation';
import { backfillStudentWork, promoteWaitlistInTransaction } from '@/shared/enrollment-workflows';
import { runJob, enqueueJob, requeueJob, processQueue } from '@/observability/jobs';
import { executeAgentRun } from '@/agents/core/orchestrator';
import { validateEnrollmentRules } from '@/domain/rules/enrollment';
import { validateAssignmentInput, validateAssignmentTransition } from '@/domain/rules/assignments';
import { parseInput, enrollStudentInput, dropStudentInput, saveGradeInput, recordAttendanceInput,
  createSupportNoteInput, createInterventionInput, createAssignmentInput, updateTeacherStatusInput, runAgentInput } from '@/shared/schemas';

export async function switchUserAction(userId: string) {
  await setActiveUserCookie(userId); revalidatePath('/');
}
export async function retryJobAction(jobId: string) {
  await requireAction('job.retry'); const result = await runJob(jobId);
  revalidatePath('/jobs'); revalidatePath('/jobs/' + jobId); revalidatePath('/'); return result;
}
export async function requeueJobAction(jobId: string) {
  const actor = await requireAction('job.requeue'); const result = await requeueJob(jobId, actor.id);
  revalidatePath('/jobs'); revalidatePath('/'); return result;
}
export async function processQueueAction() {
  await requireAction('job.process'); const result = await processQueue();
  for (const path of ['/jobs', '/', '/students', '/sections']) revalidatePath(path); return result;
}
export async function enqueueCourseworkSweepAction() {
  const actor = await requireAction('job.process');
  const job = await enqueueJob('CourseworkSweep', { requestedBy: actor.id, requestedAt: new Date().toISOString() });
  revalidatePath('/jobs'); return { jobId: job.id };
}
export async function generateDigestsAction() {
  return schoolMutation('job.process', async ({ db, actor, enqueue, invalidate }) => {
    const students = await db.student.findMany({ where: { enrollmentStatus: 'Active' }, select: { id: true } });
    for (const student of students) await enqueue('GuardianDigest', { studentId: student.id, requestedBy: actor.id }, { studentId: student.id });
    invalidate('/jobs'); invalidate('/digests'); return { queued: students.length };
  });
}
export async function approveDigestAction(digestId: string) {
  return schoolMutation('job.process', async ({ db, actor, audit, invalidate }) => {
    const before = await db.guardianDigest.findUniqueOrThrow({ where: { id: digestId } });
    if (before.status === 'Sent') return { success: false, reason: 'This digest has already been approved.' };
    const winner = await db.guardianDigest.updateMany({ where: { id: digestId, status: before.status }, data: { status: 'Sent', sentAt: new Date() } });
    if (winner.count !== 1) throw new Error('Digest changed; refresh and retry.');
    const after = await db.guardianDigest.findUniqueOrThrow({ where: { id: digestId } });
    await audit({ actorId: actor.id, action: 'digest.send', entityType: 'GuardianDigest', entityId: digestId, before, after });
    invalidate('/digests'); invalidate('/digests/' + digestId); return { success: true };
  });
}
export async function markNotificationReadAction(notificationId: string) {
  const actor = await getActiveUser();
  await db.notification.updateMany({ where: { id: notificationId, userId: actor.id, readAt: null }, data: { readAt: new Date() } });
  revalidatePath('/notifications'); revalidatePath('/');
}
export async function markAllNotificationsReadAction() {
  const actor = await getActiveUser();
  const result = await db.notification.updateMany({ where: { userId: actor.id, readAt: null }, data: { readAt: new Date() } });
  revalidatePath('/notifications'); revalidatePath('/'); return { marked: result.count };
}
export async function runAgentAction(payload: Record<string, unknown>) {
  const actor = await getActiveUser();
  const input = parseInput(runAgentInput, { ...payload, createdById: actor.id });
  const runId = await executeAgentRun(input);
  revalidatePath('/'); revalidatePath('/agent-runs'); revalidatePath('/agent-runs/' + runId); return runId;
}

export async function enrollStudentAction(payload: Record<string, unknown>) {
  return schoolMutation('enrollment.manage', async ({ db, actor, audit, enqueue, invalidate }) => {
    const { studentId, classSectionId } = parseInput(enrollStudentInput, { ...payload, actorId: actor.id });
    const student = await db.student.findUniqueOrThrow({ where: { id: studentId } });
    const section = await db.classSection.findUniqueOrThrow({ where: { id: classSectionId }, include: { teacher: true } });
    const count = await db.enrollment.count({ where: { classSectionId, status: 'Enrolled' } });
    const existing = await db.enrollment.findUnique({ where: { studentId_classSectionId: { studentId, classSectionId } } });
    const decision = validateEnrollmentRules({ studentStatus: student.enrollmentStatus, sectionStatus: section.status,
      teacherStatus: section.teacher.employmentStatus, currentEnrollmentCount: count, sectionCapacity: section.capacity, hasExistingEnrollment: !!existing });
    if (!decision.isValid && !decision.canWaitlist) throw new Error(decision.reason || 'Enrollment rejected.');
    const status = decision.isValid ? 'Enrolled' : 'Waitlisted';
    const enrollment = await db.enrollment.create({ data: { studentId, classSectionId, status } });
    if (status === 'Enrolled') {
      await backfillStudentWork(db, studentId, classSectionId);
      await enqueue('GradeRecalculation', { sectionId: classSectionId }, { classSectionId });
    }
    await audit({ actorId: actor.id, action: status === 'Enrolled' ? 'enrollment.create' : 'enrollment.waitlist', entityType: 'Enrollment', entityId: enrollment.id, after: enrollment });
    invalidate('/sections/' + classSectionId); invalidate('/students/' + studentId);
    return { success: true, status, message: status === 'Waitlisted' ? 'Class was full. Added student to the waitlist.' : undefined };
  });
}
export async function dropStudentAction(enrollmentId: string, _legacyActorId?: string) {
  return schoolMutation('enrollment.manage', async ({ db, actor, audit, enqueue, invalidate }) => {
    enrollmentId = parseInput(dropStudentInput, { enrollmentId, actorId: actor.id }).enrollmentId;
    const before = await db.enrollment.findUniqueOrThrow({ where: { id: enrollmentId } });
    if (before.status === 'Dropped') return;
    if (!['Enrolled', 'Waitlisted'].includes(before.status)) throw new Error('Only enrolled or waitlisted records can be dropped.');
    const winner = await db.enrollment.updateMany({ where: { id: enrollmentId, status: before.status }, data: { status: 'Dropped', droppedAt: new Date() } });
    if (winner.count !== 1) throw new Error('Enrollment changed; refresh and retry.');
    const after = await db.enrollment.findUniqueOrThrow({ where: { id: enrollmentId } });
    await audit({ actorId: actor.id, action: 'enrollment.drop', entityType: 'Enrollment', entityId: enrollmentId, before, after });
    if (before.status === 'Enrolled') await promoteWaitlistInTransaction(db, actor.id, before.classSectionId);
    await enqueue('GradeRecalculation', { sectionId: before.classSectionId }, { classSectionId: before.classSectionId });
    invalidate('/sections/' + before.classSectionId); invalidate('/students/' + before.studentId);
  });
}
export async function promoteFromWaitlist(classSectionId: string) {
  return schoolMutation('enrollment.promote', async ({ db, actor, invalidate }) => {
    const result = await promoteWaitlistInTransaction(db, actor.id, classSectionId);
    invalidate('/sections/' + classSectionId); invalidate('/students'); return result;
  });
}
export async function promoteWaitlistAction(classSectionId: string) { return promoteFromWaitlist(classSectionId); }

export async function saveGradeAction(payload: Record<string, unknown>) {
  return schoolMutation('submission.grade', async ({ db, actor, audit, enqueue, invalidate }) => {
    const { submissionId, score, feedback, agentRunId, acceptedDraftVerbatim } = parseInput(saveGradeInput, { ...payload, actorId: actor.id });
    const before = await db.submission.findUniqueOrThrow({ where: { id: submissionId }, include: { assignment: true } });
    await requireSectionWrite(actor, before.assignment.classSectionId, db);
    if (!Number.isFinite(score) || score > before.assignment.pointsPossible) throw new Error(`Grade score cannot exceed points possible (${before.assignment.pointsPossible}).`);
    if (agentRunId && !await db.agentRun.findFirst({ where: { id: agentRunId, targetType: 'Submission', targetId: submissionId, status: 'Succeeded' } })) throw new Error('Feedback run does not belong to this submission.');
    const after = await db.submission.update({ where: { id: submissionId }, data: { score, feedback, status: 'Graded', gradedById: actor.id, gradedAt: new Date() } });
    await audit({ actorId: actor.id, action: 'submission.grade', entityType: 'Submission', entityId: submissionId, before, after,
      metadata: agentRunId ? { agentRunId, feedbackAcceptedVerbatim: !!acceptedDraftVerbatim } : undefined });
    await enqueue('GradeRecalculation', { sectionId: before.assignment.classSectionId }, { classSectionId: before.assignment.classSectionId });
    for (const path of ['/sections/' + before.assignment.classSectionId, '/sections/' + before.assignment.classSectionId + '/gradebook', '/students/' + after.studentId, '/assignments/' + before.assignmentId]) invalidate(path);
    return after;
  });
}
export async function recordAttendanceAction(payload: Record<string, unknown>) {
  return schoolMutation('attendance.record', async ({ db, actor, audit, enqueue, invalidate }) => {
    const { classSectionId, date, records } = parseInput(recordAttendanceInput, { ...payload, actorId: actor.id });
    await requireSectionWrite(actor, classSectionId, db);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(date).toISOString().slice(0,10) !== date) throw new Error('Attendance requires a real YYYY-MM-DD date.');
    const targetDate = new Date(date), ids = records.map(item => item.studentId);
    if (new Set(ids).size !== ids.length) throw new Error('Attendance students must be unique.');
    const roster = await db.enrollment.findMany({ where: { classSectionId, status: 'Enrolled', studentId: { in: ids } }, select: { studentId: true } });
    if (roster.length !== ids.length) throw new Error('Every attendance record must belong to the current section roster.');
    for (const item of records) {
      const where = { studentId_classSectionId_date: { studentId: item.studentId, classSectionId, date: targetDate } };
      const before = await db.attendance.findUnique({ where });
      const after = await db.attendance.upsert({ where,
        create: { studentId: item.studentId, classSectionId, date: targetDate, status: item.status, notes: item.notes || null, recordedById: actor.id },
        update: { status: item.status, notes: item.notes || null, recordedById: actor.id } });
      await audit({ actorId: actor.id, action: before ? 'attendance.update' : 'attendance.record', entityType: 'Attendance', entityId: after.id, before, after });
    }
    await enqueue('AttendanceSummary', { sectionId: classSectionId, runDate: date }, { classSectionId });
    invalidate('/sections/' + classSectionId); invalidate('/sections/' + classSectionId + '/attendance'); invalidate('/students'); return { success: true };
  });
}
export async function createAssignmentAction(payload: Record<string, unknown>) {
  return schoolMutation('assignment.manage', async ({ db, actor, audit, invalidate }) => {
    const input = parseInput(createAssignmentInput, { ...payload, actorId: actor.id });
    await requireSectionWrite(actor, input.classSectionId, db);
    const dueDate = new Date(input.dueDate);
    const validation = validateAssignmentInput({ title: input.title, type: input.type, pointsPossible: input.pointsPossible, dueDate });
    if (!validation.isValid) throw new Error(validation.errors.join(' '));
    const assignment = await db.assignment.create({ data: { classSectionId: input.classSectionId, title: input.title.trim(), description: input.description,
      type: input.type, status: 'Draft', dueDate, pointsPossible: input.pointsPossible, createdById: actor.id } });
    await audit({ actorId: actor.id, action: 'assignment.create', entityType: 'Assignment', entityId: assignment.id, after: assignment });
    invalidate('/sections/' + input.classSectionId); return assignment;
  });
}
export async function publishAssignmentAction(assignmentId: string, _legacyActorId?: string) {
  return schoolMutation('assignment.manage', async ({ db, actor, audit, enqueue, invalidate }) => {
    const before = await db.assignment.findUniqueOrThrow({ where: { id: assignmentId } });
    await requireSectionWrite(actor, before.classSectionId, db);
    const transition = validateAssignmentTransition(before.status, 'Published');
    if (!transition.isValid) throw new Error(transition.reason || 'Illegal assignment transition.');
    const roster = await db.enrollment.findMany({ where: { classSectionId: before.classSectionId, status: 'Enrolled' }, select: { studentId: true } });
    const winner = await db.assignment.updateMany({ where: { id: assignmentId, status: before.status }, data: { status: 'Published' } });
    if (winner.count !== 1) throw new Error('Assignment changed; refresh and retry.');
    const existing = await db.submission.findMany({ where: { assignmentId }, select: { studentId: true } });
    const seen = new Set(existing.map(row => row.studentId)), missing = roster.filter(row => !seen.has(row.studentId));
    const createdCount = missing.length ? (await db.submission.createMany({ data: missing.map(row => ({ assignmentId, studentId: row.studentId, status: 'NotStarted' })) })).count : 0;
    const after = await db.assignment.findUniqueOrThrow({ where: { id: assignmentId } });
    await audit({ actorId: actor.id, action: 'assignment.publish', entityType: 'Assignment', entityId: assignmentId, before, after, metadata: { submissionsCreated: createdCount } });
    await enqueue('EmailNotification', { assignmentId, studentIds: roster.map(row => row.studentId), title: after.title }, { classSectionId: before.classSectionId, assignmentId });
    invalidate('/sections/' + before.classSectionId); invalidate('/sections/' + before.classSectionId + '/gradebook'); return { success: true, submissionsCreated: createdCount };
  });
}
export async function closeAssignmentAction(assignmentId: string, _legacyActorId?: string) {
  return schoolMutation('assignment.manage', async ({ db, actor, audit, invalidate }) => {
    const before = await db.assignment.findUniqueOrThrow({ where: { id: assignmentId } });
    await requireSectionWrite(actor, before.classSectionId, db);
    const transition = validateAssignmentTransition(before.status, 'Closed');
    if (!transition.isValid) throw new Error(transition.reason || 'Illegal assignment transition.');
    const winner = await db.assignment.updateMany({ where: { id: assignmentId, status: before.status }, data: { status: 'Closed' } });
    if (winner.count !== 1) throw new Error('Assignment changed; refresh and retry.');
    const after = await db.assignment.findUniqueOrThrow({ where: { id: assignmentId } });
    await audit({ actorId: actor.id, action: 'assignment.close', entityType: 'Assignment', entityId: assignmentId, before, after });
    invalidate('/sections/' + before.classSectionId); return after;
  });
}
export async function updateTeacherStatusAction(payload: Record<string, unknown>) {
  return schoolMutation('teacher.status.change', async ({ db, actor, audit, invalidate }) => {
    const input = parseInput(updateTeacherStatusInput, { ...payload, actorId: actor.id });
    const before = await db.teacher.findUniqueOrThrow({ where: { id: input.teacherId } });
    const after = await db.teacher.update({ where: { id: input.teacherId }, data: { employmentStatus: input.employmentStatus } });
    const liveSections = await db.classSection.count({ where: { teacherId: input.teacherId, status: 'Active' } });
    await audit({ actorId: actor.id, action: 'teacher.status.change', entityType: 'Teacher', entityId: input.teacherId, before, after, metadata: { liveSectionsAtChange: liveSections } });
    invalidate('/teachers'); invalidate('/teachers/' + input.teacherId); return after;
  });
}
export async function createSupportNoteAction(payload: Record<string, unknown>) {
  return schoolMutation('supportNote.create', async ({ db, actor, audit, invalidate }) => {
    const input = parseInput(createSupportNoteInput, { ...payload, authorId: actor.id });
    await requireStudentWrite(actor, input.studentId, db);
    const note = await db.supportNote.create({ data: input });
    await audit({ actorId: actor.id, action: 'supportNote.create', entityType: 'SupportNote', entityId: note.id, after: note });
    invalidate('/students/' + input.studentId); return note;
  });
}
export async function createInterventionPlanAction(payload: Record<string, unknown>) {
  return schoolMutation('intervention.create', async ({ db, actor, audit, invalidate }) => {
    const input = parseInput(createInterventionInput, { ...payload, createdById: actor.id });
    await requireStudentWrite(actor, input.studentId, db);
    const plan = await db.interventionPlan.create({ data: { ...input, status: 'Active', followUpDate: new Date(input.followUpDate) } });
    await audit({ actorId: actor.id, action: 'intervention.create', entityType: 'InterventionPlan', entityId: plan.id, after: plan });
    invalidate('/students/' + input.studentId); invalidate('/interventions'); return plan;
  });
}
