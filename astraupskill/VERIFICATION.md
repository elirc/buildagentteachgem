# Accepted evidence and local-demo limits

The accepted records below identify the complete test run, generated Prisma client, TypeScript check and production build. Counts refer to actual Node test cases, including the original pure-rule files and new server-action regressions. Failed setup attempts are retained separately and excluded from passing evidence. A running process is never treated as a completed check.

The new tests use a disposable SQLite database with the real Prisma schema and actual exported actions. They establish role and resource checks, session actor attribution, last-seat capacity behavior, eligible FIFO promotion, work backfill, stable repeated drops, accurate publication counts, complete attendance preflight and rollback after real SQL audit failures. They also test agent permission ordering, transactional success/audit and optional logging failures.

Only Next cookie and cache helpers are mocked. Those replacements provide deterministic sessions and capture invalidation calls; they do not replace domain rules or persistence. The runner checks its database path and cleanup directory. No original database is reset, seeded or migrated. DATABASE_URL is now configurable, and the runtime retains its legacy local-file fallback when no override is supplied.

The application remains a local teaching demo. EDU_DEMO_MODE must be explicitly true outside production for mock sessions. The unsigned cookie switcher and local administrator fallback are not real authentication. Heuristic agents are deterministic functions, guardian digest approval is a recorded decision, and queued EmailNotification work is simulated. No external model or mail service was invoked.

Concurrent SQLite writes may produce a conflict that callers must refresh and retry. The delivery proves the selected last-seat case and rollback paths, not unlimited throughput, distributed workers or production identity. Exact original snapshots and course links accompany changed source for review and future extension.

## Source excerpt

From [src/packages/shared/auth.ts](../src/packages/shared/auth.ts).

```ts
export function isLocalDemoEnabled(): boolean {
  return process.env.EDU_DEMO_MODE === "true" && process.env.NODE_ENV !== "production";
}
```

## Source excerpt

From [src/packages/shared/school-mutation.ts](../src/packages/shared/school-mutation.ts).

```ts
export async function schoolMutation<T>(permission: PermissionAction, work: (context: Context) => Promise<T>): Promise<T> {
  const actor = await requireAction(permission);
  const paths = new Set<string>();
  const result = await db.$transaction(tx => work({ db: tx, actor,
    audit: input => recordAuditEvent(input, tx),
    enqueue: (type, payload, relations) => enqueueJob(type, payload, relations, tx),
    invalidate: path => { paths.add(path); } }), { maxWait: 10000, timeout: 20000 });
  for (const path of paths) revalidatePath(path);
  return result;
}
```

## Course navigation

[README](README.md) / [01-CODEBASE-MAP](01-CODEBASE-MAP.md) / [02-CONCEPTS](02-CONCEPTS.md) / [03-WORKED-CHANGE](03-WORKED-CHANGE.md) / [04-TESTING-AND-DEBUGGING](04-TESTING-AND-DEBUGGING.md) / [05-PRACTICE](05-PRACTICE.md) / [06-SOLUTIONS-AND-REVIEW](06-SOLUTIONS-AND-REVIEW.md) / [07-TRACE-LAB](07-TRACE-LAB.md) / [VERIFICATION](VERIFICATION.md)

## Recorded command evidence

The full suite passed **144 tests**. Counts refer to tests, not commands.

| Check | Exact command arguments | Exit | Evidence |
|---|---|---:|---|
| `resume14-tests-02` | `["npm.cmd", "test"]` | 0 | [record](evidence/resume14-tests-02.json), [log](evidence/resume14-tests-02.log) |
| `resume14-types-02` | `["npm.cmd", "run", "typecheck"]` | 0 | [record](evidence/resume14-types-02.json), [log](evidence/resume14-types-02.log) |
| `resume14-build-01` | `["npm.cmd", "run", "build"]` | 0 | [record](evidence/resume14-build-01.json), [log](evidence/resume14-build-01.log) |
| `resume14-generate-01` | `["node", "node_modules/prisma/build/index.js", "generate"]` | 0 | [record](evidence/resume14-generate-01.json), [log](evidence/resume14-generate-01.log) |
