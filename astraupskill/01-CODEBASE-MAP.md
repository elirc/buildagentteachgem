# Find the session, capability, resource and transaction

Start at src/app/actions.ts. Every exported school mutation either calls schoolMutation with an existing permission name or explicitly calls requireAction before operating the job queue. Notification read markers retain their existing owner-scoped updateMany predicates. The switcher delegates to setActiveUserCookie, which checks that local demo mode is enabled and the selected user exists.

shared/action-permissions.ts separates role capability from resource scope. requireAction obtains the current session and uses canPerformAction. requireSectionWrite checks a teacher relation against the exact section, while requireStudentWrite applies the existing advisor scope or a teacher's current enrolled roster. Neither helper accepts the caller's claimed actor as authority.

shared/school-mutation.ts opens the transaction and supplies transaction-bound audit and enqueue functions. audit.ts requires the audit row to persist; optional logging is isolated and is skipped inside a transaction because its separate SQLite connection could contend with the current writer. enqueueJob similarly accepts a transaction client.

shared/enrollment-workflows.ts contains the internal promotion and backfill operations shared by enrollment and drop paths. Public promotion still enters through an authorized action. The agent orchestrator performs its own authorization as well, so direct internal invocation cannot bypass target checks.

Several list pages contain inline creation actions. They now use the same transaction context and capability map, and callers no longer send page-render-time actor IDs. This keeps a changed active session authoritative when a form is eventually submitted.

## Source excerpt

From [src/packages/shared/action-permissions.ts](../src/packages/shared/action-permissions.ts).

```ts
import type { Prisma } from '@prisma/client';
import { db } from '@/db';
import { getActiveUser, type ActiveSession } from './auth';
import { canPerformAction, type PermissionAction } from './index';
import { buildStudentScope } from './scope';
export async function requireAction(permission: PermissionAction): Promise<ActiveSession> {
  const actor = await getActiveUser();
  if (!canPerformAction(actor.role, permission)) throw new Error('You do not have permission for this action.');
  return actor;
}
export async function requireSectionWrite(actor: ActiveSession, sectionId: string, client: Prisma.TransactionClient = db) {
  const section = await client.classSection.findFirst({ where: { id: sectionId,
    ...(actor.role === 'Teacher' ? { teacher: { userId: actor.id } } : {}) }, include: { teacher: true } });
  if (!section || !['Admin', 'SchoolManager', 'Teacher'].includes(actor.role)) throw new Error('Section is outside your permitted scope.');
  return section;
}
export async function requireStudentWrite(actor: ActiveSession, studentId: string, client: Prisma.TransactionClient = db) {
  const scope = actor.role === 'Teacher'
    ? { enrollments: { some: { status: 'Enrolled', classSection: { teacher: { userId: actor.id } } } } }
    : buildStudentScope(actor);
  const student = await client.student.findFirst({ where: { AND: [{ id: studentId }, scope] } });
  if (!student || !['Admin', 'SchoolManager', 'Teacher', 'Advisor'].includes(actor.role)) throw new Error('Student is outside your permitted scope.');
  return student;
}
```

## Course navigation

[README](README.md) / [01-CODEBASE-MAP](01-CODEBASE-MAP.md) / [02-CONCEPTS](02-CONCEPTS.md) / [03-WORKED-CHANGE](03-WORKED-CHANGE.md) / [04-TESTING-AND-DEBUGGING](04-TESTING-AND-DEBUGGING.md) / [05-PRACTICE](05-PRACTICE.md) / [06-SOLUTIONS-AND-REVIEW](06-SOLUTIONS-AND-REVIEW.md) / [07-TRACE-LAB](07-TRACE-LAB.md) / [VERIFICATION](VERIFICATION.md)
