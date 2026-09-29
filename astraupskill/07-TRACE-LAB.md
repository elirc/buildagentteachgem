# Follow a denied feedback run and a successful one

Start with a teacher requesting AssignmentFeedback for a submission belonging to another teacher's section. The orchestrator parses the known agent and target enums, verifies the capability and loads only the assignment's section identifier for authorization. requireSectionWrite rejects the foreign section. No Pending AgentRun, full input snapshot or heuristic result is produced.

Now choose a submission from the teacher's own section. Authorization succeeds and the orchestrator creates Pending with createdById taken from the session. It loads the assignment and submission facts, constructs the heuristic input and runs the existing deterministic feedback function. No external model request occurs.

The result is persisted as Succeeded with input, output, confidence and trace inside a transaction that also writes agent.run audit. If that audit insert fails, the success update rolls back. The outer failure path records Failed and the error, leaving success output absent rather than retaining a contradictory completed result.

After successful commit, optional informational logging and recommendation notifications run behind failure boundaries. Even if their logger throws, the persisted success remains Succeeded. This is the distinction between required historical evidence and an optional delivery channel for observability.

For student summary and risk agents, inspect noteScope. Teacher snapshots include TeacherOnly and Shared notes; Advisor snapshots include AdvisorOnly and Shared notes. The target student's scope is checked before snapshot collection, and private notes do not leak indirectly through counts or generated prose.

## Source excerpt

From [src/packages/agents/core/orchestrator.ts](../src/packages/agents/core/orchestrator.ts).

```ts
  const { agentType, targetType, targetId } = parseInput(runAgentInput, { ...params, createdById: 'server-derived' });
  const permissions: Record<AgentType, PermissionAction> = {
    StudentProgressSummary: 'agent.run.student', AtRiskStudentDetection: 'agent.run.student',
    AssignmentFeedback: 'agent.run.feedback', AttendanceAnomaly: 'agent.run.attendance', TeacherWorkloadInsight: 'agent.run.teacher',
  };
  const targets: Record<AgentType, AgentTargetType[]> = {
    StudentProgressSummary: ['Student'], AtRiskStudentDetection: ['Student'], AssignmentFeedback: ['Submission'],
    AttendanceAnomaly: ['Student', 'ClassSection'], TeacherWorkloadInsight: ['Teacher'],
  };
  if (!targets[agentType].includes(targetType)) throw new Error('Agent target type is invalid.');
  const actor = await requireAction(permissions[agentType]);
  const createdById = actor.id;
  // Authorize before creating a Pending run or loading a sensitive snapshot.
  if (targetType === 'Student') await requireStudentWrite(actor, targetId);
  else if (targetType === 'ClassSection') await requireSectionWrite(actor, targetId);
  else if (targetType === 'Submission') {
    const target = await db.submission.findUniqueOrThrow({ where: { id: targetId }, select: { assignment: { select: { classSectionId: true } } } });
    await requireSectionWrite(actor, target.assignment.classSectionId);
  } else if (targetType === 'Teacher') await db.teacher.findUniqueOrThrow({ where: { id: targetId } });

  const noteScope = actor.role === 'Teacher' ? { visibility: { in: ['TeacherOnly', 'Shared'] } }
    : actor.role === 'Advisor' ? { visibility: { in: ['AdvisorOnly', 'Shared'] } } : {};

  // 1. Create a Pending Agent Run record in the database
  const runRecord = await db.agentRun.create({
    data: {
      agentType,
      targetType,
      targetId,
      status: 'Pending',
      inputSnapshotJSON: '{}',
      createdById: createdById || null,
    },
  });

  await safeLogger.info({
    service: 'AgentEngine',
    message: `Initiated Agent Run [${runRecord.id}] of type [${agentType}] on target [${targetType}:${targetId}]`,
    entityType: 'AgentRun',
    entityId: runRecord.id,
    userId: createdById,
  });

  try {
    let inputSnapshot: Record<string, any> = {};
    let runResult: { output: AgentOutput; trace: string[] };

    // 2. Load context data according to Agent Target Type
    switch (agentType) {
      case 'StudentProgressSummary': {
        if (targetType !== 'Student') throw new Error(`Agent [${agentType}] expects target Student, got [${targetType}]`);

        // Fetch complete student facts
        const student = await db.student.findUniqueOrThrow({ where: { id: targetId } });
        const enrollments = await db.enrollment.findMany({
          where: { studentId: targetId },
          include: { classSection: { include: { course: true } } },
        });
        const submissions = await db.submission.findMany({
          where: { studentId: targetId },
          include: { assignment: { include: { classSection: { include: { course: true } } } } },
        });
        const attendance = await db.attendance.findMany({
          where: { studentId: targetId },
          include: { classSection: { include: { course: true } } },
```

## Course navigation

[README](README.md) / [01-CODEBASE-MAP](01-CODEBASE-MAP.md) / [02-CONCEPTS](02-CONCEPTS.md) / [03-WORKED-CHANGE](03-WORKED-CHANGE.md) / [04-TESTING-AND-DEBUGGING](04-TESTING-AND-DEBUGGING.md) / [05-PRACTICE](05-PRACTICE.md) / [06-SOLUTIONS-AND-REVIEW](06-SOLUTIONS-AND-REVIEW.md) / [07-TRACE-LAB](07-TRACE-LAB.md) / [VERIFICATION](VERIFICATION.md)
