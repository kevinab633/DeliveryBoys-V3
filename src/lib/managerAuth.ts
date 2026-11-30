import type { SupabaseClient } from '@supabase/supabase-js';
import { guardedPasswordSignIn } from './emailPasswordAuth.ts';

export const MANAGER_EMAIL = 'support.deliveryboysgh@gmail.com';
const MANAGER_REQUIRED = `Manager access requires a verified sign-in for ${MANAGER_EMAIL}.`;

function isSupportUser(user: { id?: string; email?: string; email_confirmed_at?: string } | null | undefined): user is { id: string; email: string; email_confirmed_at: string } {
  return Boolean(user?.id && user.email_confirmed_at && user.email?.trim().toLowerCase() === MANAGER_EMAIL);
}

/** Verify the Auth user remotely and let the database validate the session's
 * authentication method and select the existing manager profile. A stored app
 * role, entered email, account provider metadata, or an old JWT alone is not
 * enough to open the dashboard. Never create or link a profile here. */
export async function resolveManagerIdentity(client: SupabaseClient): Promise<{ appUserId: string; authUserId: string }> {
  const first = await client.auth.getUser();
  if (first.error || !isSupportUser(first.data.user)) throw new Error(MANAGER_REQUIRED);
  const authUserId = first.data.user.id;

  const { data, error } = await client.rpc('my_manager_identity');
  if (error) throw new Error('Manager verification is unavailable. Please try again.');
  const identity = Array.isArray(data) && data.length === 1 ? data[0] : null;
  if (!identity || typeof identity.app_user_id !== 'string' || !identity.app_user_id || identity.auth_user_id !== authUserId) {
    throw new Error('Account needs review. Manager access could not be confirmed. Ask an administrator to review the manager profile and sign-in method.');
  }

  // Do not combine a response from one session with a later Auth session.
  const last = await client.auth.getUser();
  if (last.error || !isSupportUser(last.data.user) || last.data.user.id !== authUserId) {
    throw new Error('Your sign-in changed. Please try again.');
  }
  return { appUserId: identity.app_user_id, authUserId };
}

/** The manager form offers password login only for the fixed support account.
 * The server-side manager check remains authoritative after this succeeds. */
export async function signInManagerWithPassword(
  client: SupabaseClient, email: string, password: string, beforeSession?: () => void, afterSession?: (accessToken: string) => void,
): Promise<void> {
  if (email.trim().toLowerCase() !== MANAGER_EMAIL) throw new Error(MANAGER_REQUIRED);
  if (!password) throw new Error('Enter your manager account password.');
  await guardedPasswordSignIn(client, MANAGER_EMAIL, password, beforeSession, afterSession);
}
