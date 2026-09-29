# Drop once, promote an eligible learner and backfill work

A drop begins inside an authorized enrollment.manage transaction. The action reads the enrollment and returns immediately when it is already Dropped. Other unsupported terminal states reject the command. For an Enrolled or Waitlisted row, updateMany repeats the observed status before setting Dropped and its timestamp.

Only dropping an actually Enrolled student releases a seat and invokes the internal promotion helper. The helper recounts the roster after the drop within the same transaction. It loads waitlisted candidates in createdAt and ID order, applies the existing eligibility rule, and refuses promotion when the section's teacher is inactive.

The winning candidate is updated conditionally from Waitlisted to Enrolled. backfillStudentWork creates only missing submissions for Published and Closed assignments. Draft work remains unpublished, and students who are merely waitlisted receive no submission rows. Promotion audit and queued notification/grade jobs use the same transaction client as the enrollment change.

The real SQLite test drops the original student, checks the promoted learner's exact assignment IDs, then repeats the drop. The complete stored state must remain unchanged on that repeat. Another test places an inactive candidate first and verifies that the next eligible candidate receives the seat.

A real payment or email delivery would not be rolled back by this database transaction. Here queued records are local demo work; no external mail transport is called. That boundary is part of the implementation's contract.

## Source excerpt

From [src/packages/shared/enrollment-workflows.ts](../src/packages/shared/enrollment-workflows.ts).

```ts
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
```

## Course navigation

[README](README.md) / [01-CODEBASE-MAP](01-CODEBASE-MAP.md) / [02-CONCEPTS](02-CONCEPTS.md) / [03-WORKED-CHANGE](03-WORKED-CHANGE.md) / [04-TESTING-AND-DEBUGGING](04-TESTING-AND-DEBUGGING.md) / [05-PRACTICE](05-PRACTICE.md) / [06-SOLUTIONS-AND-REVIEW](06-SOLUTIONS-AND-REVIEW.md) / [07-TRACE-LAB](07-TRACE-LAB.md) / [VERIFICATION](VERIFICATION.md)
