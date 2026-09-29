import { cookies } from 'next/headers';
import { db } from '@/db';
import { UserRole } from './index';

export interface ActiveSession {
  id: string;
  username: string;
  name: string;
  email: string;
  role: UserRole;
  profileId?: string; // Student or Teacher profile ID if applicable
}

/**
 * Server-side helper to fetch the active logged-in user from the cookies.
 * Mock identity is available only when explicitly enabled in local development.
 */
export async function getActiveUser(): Promise<ActiveSession> {
  const cookieStore = cookies();
  if (!isLocalDemoEnabled()) throw new Error('Local demo sessions are disabled. Enable EDU_DEMO_MODE=true for local development.');
  let userId = cookieStore.get('mock_user_id')?.value;

  let dbUser = null;

  if (userId) {
    dbUser = await db.user.findUnique({
      where: { id: userId },
      include: { student: true, teacher: true },
    });
  }

  // Fallback if no user or deleted
  if (!dbUser) {
    dbUser = await db.user.findFirst({
      where: { username: 'admin' },
      include: { student: true, teacher: true },
    });
  }

  if (!dbUser) {
    throw new Error('❌ Critical Setup Error: No admin user found in database. Did you run the seed script?');
  }

  return {
    id: dbUser.id,
    username: dbUser.username,
    name: dbUser.name,
    email: dbUser.email,
    role: dbUser.role as UserRole,
    profileId: dbUser.student?.id || dbUser.teacher?.id || undefined,
  };
}

/**
 * Server action / helper to update the active user cookie.
 */
export async function setActiveUserCookie(userId: string): Promise<void> {
  const cookieStore = cookies();
  if (!isLocalDemoEnabled()) throw new Error('Local demo sessions are disabled. Enable EDU_DEMO_MODE=true for local development.');
  if (!userId.trim() || !await db.user.findUnique({ where: { id: userId } })) throw new Error('Unknown demo user.');
  cookieStore.set('mock_user_id', userId, { path: '/', httpOnly: true, sameSite: 'strict' });
}

export function isLocalDemoEnabled(): boolean {
  return process.env.EDU_DEMO_MODE === "true" && process.env.NODE_ENV !== "production";
}
