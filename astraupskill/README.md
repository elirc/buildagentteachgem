# School actions with session authority and atomic records

This education demo manages sections, enrollments, coursework, attendance, support notes and heuristic agent reports. Its existing pure rules and permission matrix were useful, but many server actions trusted an actor ID supplied by the caller and wrote related records in separate operations. The completed change connects those rules to the actual mutation boundary.

Main actions now derive the active session, check a named capability and, where required, authorize the exact section or student. A teacher may grade work in the section they teach; merely seeing a student in another shared class does not authorize grading another teacher's assignment. Advisors create support records only for students within their permitted scope. Viewer accounts cannot invoke school or operations mutations by supplying an administrator ID.

schoolMutation coordinates one SQLite transaction for domain writes, required audits and queued jobs. Enrollment, drop, promotion, assignment publication and attendance use that shared boundary. Cache invalidation is collected during the transaction and runs only after commit. A failed final audit therefore leaves no partial enrollment, submission, attendance or queued success work.

Heuristic agent runs authorize their target before creating a Pending row or loading a full snapshot. Success output and audit commit together. Optional logger or notification failures cannot overwrite a successfully persisted run with Failed. Teacher and advisor snapshots respect private support-note visibility.

Identity remains a local simulation, enabled only by EDU_DEMO_MODE=true outside production. The cookie switcher and explicit local admin fallback are not real authentication. Tests use a fresh temporary SQLite database, actual actions and repositories, mocked Next request helpers and SQL failure triggers. No original database, external model or mail service is used.

## Source excerpt

From [src/packages/shared/school-mutation.ts](../src/packages/shared/school-mutation.ts).

```ts
import type { Prisma } from '@prisma/client';
import { db } from '@/db';
import { revalidatePath } from 'next/cache';
import { recordAuditEvent, type AuditEventInput } from '@/observability/audit';
import { enqueueJob, type JobType } from '@/observability/jobs';
import { requireAction } from './action-permissions';
import type { ActiveSession } from './auth';
import type { PermissionAction } from './index';
type Context = {
  db: Prisma.TransactionClient; actor: ActiveSession;
  audit: (input: AuditEventInput) => Promise<void>;
  enqueue: (type: JobType, payload: Record<string, unknown>, relations?: { studentId?: string; teacherId?: string; classSectionId?: string; assignmentId?: string }) => ReturnType<typeof enqueueJob>;
  invalidate: (path: string) => void;
};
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
