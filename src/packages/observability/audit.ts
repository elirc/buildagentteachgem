import { db } from '@/db';
import { logger } from './logging';

export interface AuditEventInput {
  actorId: string; // The user doing the action
  action: string;  // e.g., 'student.create', 'submission.grade'
  entityType: string; // e.g., 'Student', 'Submission'
  entityId: string;
  before?: Record<string, any> | null;
  after?: Record<string, any> | null;
  metadata?: Record<string, any>;
}

/** Required audit persistence participates in the caller's transaction; optional logging never masks it. */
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
