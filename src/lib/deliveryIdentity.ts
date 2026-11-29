import type { SupabaseClient } from '@supabase/supabase-js';
import type { DeliveryRole } from './emailPasswordAuth';

export type DeliveryIdentity = { profileId: string; authUserId: string; email: string; needsOnboarding: boolean };

/** An Auth user alone is not enough to enter password-signup completion: a
 * link or Google session for that same user must not stand in for a password. */
export async function resolvePasswordRegistrationUser(client: SupabaseClient) {
  const first = await client.auth.getUser();
  const user = first.data.user;
  if (first.error || !user?.id || !user.email || !user.email_confirmed_at) {
    throw new Error('Sign in with your email and password before completing sign-up.');
  }
  const { data, error } = await client.rpc('password_registration_identity');
  const identity = Array.isArray(data) && data.length === 1 ? data[0] : null;
  if (error || !identity || identity.auth_user_id !== user.id || typeof identity.email !== 'string' ||
      identity.email.trim().toLowerCase() !== user.email.trim().toLowerCase()) {
    throw new Error('Sign in with your email and password before completing sign-up.');
  }
  const last = await client.auth.getUser();
  if (last.error || last.data.user?.id !== user.id || !last.data.user.email_confirmed_at ||
      last.data.user.email?.trim().toLowerCase() !== user.email.trim().toLowerCase()) {
    throw new Error('Your sign-in changed. Please try again.');
  }
  return user;
}

/** A local profile/contact is never proof of identity. The database validates
 * the signed session method, confirmed Auth email, role and private binding. */
export async function resolveDeliveryIdentity(client: SupabaseClient, role: DeliveryRole): Promise<DeliveryIdentity | null> {
  const first = await client.auth.getUser();
  const user = first.data.user;
  if (first.error || !user?.id || !user.email || !user.email_confirmed_at) {
    throw new Error('Verified email/password or Google sign-in is required.');
  }
  const email = user.email.trim().toLowerCase();
  const { data, error } = await client.rpc('resolve_delivery_identity', { p_role: role });
  if (error) {
    if (error.code === '42501') throw new Error('Your sign-in or account needs review. Please contact support.');
    throw new Error('Account verification is unavailable. Please try again.');
  }
  if (!Array.isArray(data) || data.length > 1) throw new Error('Your account profile could not be confirmed.');
  const row = data[0];
  if (row && (typeof row.profile_id !== 'string' || !row.profile_id || row.auth_user_id !== user.id ||
      typeof row.needs_onboarding !== 'boolean')) throw new Error('Your account profile could not be confirmed.');
  const last = await client.auth.getUser();
  if (last.error || last.data.user?.id !== user.id || !last.data.user.email_confirmed_at ||
      last.data.user.email?.trim().toLowerCase() !== email) throw new Error('Your sign-in changed. Please try again.');
  return row ? { profileId: row.profile_id, authUserId: user.id, email, needsOnboarding: row.needs_onboarding } : null;
}
