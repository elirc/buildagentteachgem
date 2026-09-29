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
