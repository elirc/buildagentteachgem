# Review school authority and transactional workflows

Exercise one: use a Viewer session and submit enrollStudentAction with actorId set to an administrator. Predict whether a row or audit should appear. Repeat with job retry and a student agent run. The role decision must come from the current session, and denial must occur before a Pending agent record is created.

Exercise two: enroll one student in sections taught by different teachers. Use the first teacher's session to grade the second teacher's assignment. Explain why a student-wide visibility query is insufficient. Then grade the teacher's own assignment and verify both gradedById and audit actorId equal the current session despite a conflicting payload field.

Exercise three: fill a one-seat class, waitlist two students and drop the enrolled student. Inspect the chosen candidate, submitted-work backfill, audit and queued jobs. Repeat the drop and assert complete state equality. Move an inactive student to the front of the queue and explain which candidate becomes eligible next.

Exercise four: publish a Draft assignment with one preexisting submission and two enrolled students. Expect one inserted gap, and compare the returned count with audit metadata. Add a trigger that rejects assignment.publish audits and verify the Draft state, submissions and jobs all return to their prior values.

Exercise five: submit attendance whose final record is not enrolled, then test duplicate students and February 30. No earlier attendance write should survive. Finally make the agent logger throw after a successful heuristic result; explain why optional observability cannot redefine the persisted business outcome.

## Source excerpt

From [src/app/actions.ts](../src/app/actions.ts).

```ts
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
```

## Course navigation

[README](README.md) / [01-CODEBASE-MAP](01-CODEBASE-MAP.md) / [02-CONCEPTS](02-CONCEPTS.md) / [03-WORKED-CHANGE](03-WORKED-CHANGE.md) / [04-TESTING-AND-DEBUGGING](04-TESTING-AND-DEBUGGING.md) / [05-PRACTICE](05-PRACTICE.md) / [06-SOLUTIONS-AND-REVIEW](06-SOLUTIONS-AND-REVIEW.md) / [07-TRACE-LAB](07-TRACE-LAB.md) / [VERIFICATION](VERIFICATION.md)
