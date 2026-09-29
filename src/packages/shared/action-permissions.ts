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
