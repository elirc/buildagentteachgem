# Permission is not scope, and audit is part of the write

A role capability answers whether a teacher may grade. Resource scope answers which assignment that teacher may grade. A student can belong to two teachers' sections, so broad student visibility is insufficient for grading. The action loads the assignment's section and checks the current teacher relation before updating the submission or attributing the grade.

Atomicity concerns the whole promised operation. Enrolling a student can create an enrollment, backfill published work, queue grade recalculation and append an audit. If only the first write commits, a later error leaves the application disagreeing with its own response. Passing the same Prisma transaction client to each write makes rollback cover that full set.

Conditional writes answer a separate concurrency question. A drop matches the previously read active enrollment status; publication matches the previous assignment status; promotion matches Waitlisted. A count-zero result is a stale command. Repeating a completed drop returns without freeing another seat, promoting another student or queuing more work.

SQLite serializes writers, and the application keeps capacity reads and enrollment writes within the transaction. The regression suite races two actual actions for the last seat and verifies that only one consumes it. A competing operation may receive a transaction conflict; the change does not promise transparent retries for every SQLite contention case.

The local session cookie is still intentionally switchable when demo mode is explicitly enabled. Server-derived identity prevents payload spoofing within that simulation, but it does not transform an unsigned demo cookie into production authentication.

## Source excerpt

From [src/app/actions.ts](../src/app/actions.ts).

```ts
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
```

## Course navigation

[README](README.md) / [01-CODEBASE-MAP](01-CODEBASE-MAP.md) / [02-CONCEPTS](02-CONCEPTS.md) / [03-WORKED-CHANGE](03-WORKED-CHANGE.md) / [04-TESTING-AND-DEBUGGING](04-TESTING-AND-DEBUGGING.md) / [05-PRACTICE](05-PRACTICE.md) / [06-SOLUTIONS-AND-REVIEW](06-SOLUTIONS-AND-REVIEW.md) / [07-TRACE-LAB](07-TRACE-LAB.md) / [VERIFICATION](VERIFICATION.md)
