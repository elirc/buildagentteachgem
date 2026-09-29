# Expected authority and rollback outcomes

Payload actor IDs have no authority. The Viewer fails the capability gate, and the database remains unchanged. A permitted teacher still needs exact section scope for grading, attendance and assignment management. A permitted advisor must satisfy the student scope before creating a support note or intervention. Unknown or disabled local sessions fail before school mutations.

A successful grade attributes both the record and audit to the session actor. The course's demo identity remains switchable only under explicit local configuration, so those assertions establish server-action wiring, not production login security. Callers now omit actor fields, and retained optional legacy positional arguments are ignored.

Dropping an enrolled student can promote one eligible FIFO candidate and create their missing Published or Closed work. Repeating that drop performs no further promotion or audit. Dropping a waitlisted student does not release a seat. Publication reports the actual inserted gap count rather than the entire roster size, keeping its response and audit aligned with persistence.

Attendance validates the complete roster and date before its first row write. A late audit failure rolls every attendance and queued-job mutation back through the transaction. Trigger-based tests prove this against SQLite rather than assuming a fixture's rollback behavior.

Agent success and its audit are a required pair. A failed audit leaves the run Failed without persisted success output. Once that pair commits, optional logger or notification errors are contained and cannot change Succeeded. Reviewers should inspect both transaction-client propagation and error boundaries, because correct pure rules alone cannot establish those outcomes.

## Source excerpt

From [src/packages/observability/audit.ts](../src/packages/observability/audit.ts).

```ts
export async function recordAuditEvent(input: AuditEventInput, client: import('@prisma/client').Prisma.TransactionClient = db): Promise<void> {
  const { actorId, action, entityType, entityId, before, after, metadata } = input;
  await client.auditEvent.create({ data: { actorId, action, entityType, entityId,
    beforeJSON: before ? JSON.stringify(before) : null,
    afterJSON: after ? JSON.stringify(after) : null,
    metadataJSON: metadata ? JSON.stringify(metadata) : null } });
  // The logger uses its own database connection. Never invoke it while holding a SQLite write transaction.
  if (client === db) {
    try { await logger.info({ service: 'AuditService', message: `Audit: ${action} on ${entityType}:${entityId}`, entityType, entityId, userId: actorId }); }
    catch { /* Optional log transport must not reverse a persisted audit. */ }
  }
}
```

## Source excerpt

From [src/packages/agents/core/orchestrator.ts](../src/packages/agents/core/orchestrator.ts).

```ts
    await db.$transaction(async (tx) => {
    // 3. Persist success state in the DB
    await tx.agentRun.update({
      where: { id: runRecord.id },
      data: {
        status: 'Succeeded',
        inputSnapshotJSON: JSON.stringify(inputSnapshot),
        outputJSON: JSON.stringify(runResult.output),
        confidenceScore: finalConfidence,
        traceJSON: JSON.stringify(runResult.trace),
        completedAt: new Date(),
      },
    });

    // 4. Record audit events and system logs
    await recordAuditEvent({
      actorId: createdById || 'system',
      action: 'agent.run',
      entityType: 'AgentRun',
      entityId: runRecord.id,
      after: {
        agentType,
        targetType,
        targetId,
        status: 'Succeeded',
        confidenceScore: finalConfidence,
      },
    }, tx);

    });

    await safeLogger.info({
      service: 'AgentEngine',
      message: `Agent Run [${runRecord.id}] of type [${agentType}] completed successfully with confidence score [${finalConfidence}]`,
      entityType: 'AgentRun',
      entityId: runRecord.id,
    });

    // Fan urgent recommendations out to whoever owns them.
    //
    // Inside its own try/catch on purpose: a notification is an aside. The run
    // has already succeeded and been persisted, and failing it now because an
    // alert could not be delivered would throw away the analysis over a
    // side effect.
    try {
      await notifyAgentRecommendations({
        runId: runRecord.id,
        agentType,
        targetType,
        targetId,
        recommendations: runResult.output.recommendations,
        subjectName: (inputSnapshot as any)?.student
          ? `${(inputSnapshot as any).student.firstName} ${(inputSnapshot as any).student.lastName}`
          : (inputSnapshot as any)?.teacher
            ? `${(inputSnapshot as any).teacher.firstName} ${(inputSnapshot as any).teacher.lastName}`
```

## Course navigation

[README](README.md) / [01-CODEBASE-MAP](01-CODEBASE-MAP.md) / [02-CONCEPTS](02-CONCEPTS.md) / [03-WORKED-CHANGE](03-WORKED-CHANGE.md) / [04-TESTING-AND-DEBUGGING](04-TESTING-AND-DEBUGGING.md) / [05-PRACTICE](05-PRACTICE.md) / [06-SOLUTIONS-AND-REVIEW](06-SOLUTIONS-AND-REVIEW.md) / [07-TRACE-LAB](07-TRACE-LAB.md) / [VERIFICATION](VERIFICATION.md)
