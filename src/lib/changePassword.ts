import type { SupabaseClient } from '@supabase/supabase-js';
import { validateNewPassword, type DeliveryRole } from './emailPasswordAuth.ts';

const sessionChanged = 'Your sign-in changed. Please sign in again and retry.';
const unavailable = 'Could not change your password. Check your account security settings or request a recovery link.';

/** Change the password for the selected signed-in profile's Auth user. The
 * update uses the exact verified access token, not a later shared session, so
 * another tab cannot redirect it to a different account. Auth still enforces
 * its configured password, current-password, reauthentication and MFA rules. */
export async function changeSignedInPassword(
  client: SupabaseClient,
  input: { role: DeliveryRole; profileId: string; password: string; currentPassword?: string },
  config: { authUrl: string; anonKey: string; fetchImpl?: typeof fetch },
): Promise<void> {
  validateNewPassword(input.password);
  if (!['customer', 'rider'].includes(input.role) || !input.profileId) throw new Error(sessionChanged);
  const firstSession = await client.auth.getSession();
  const token = firstSession.data.session?.access_token;
  if (firstSession.error || !token) throw new Error(sessionChanged);
  const verified = await client.auth.getUser(token);
  if (verified.error || !verified.data.user?.id) throw new Error(sessionChanged);
  const { data, error } = await client.rpc('resolve_delivery_identity', { p_role: input.role });
  const row = Array.isArray(data) && data.length === 1 ? data[0] : null;
  if (error || !row || row.profile_id !== input.profileId || row.auth_user_id !== verified.data.user.id || row.needs_onboarding !== false) {
    throw new Error(sessionChanged);
  }
  const latestSession = await client.auth.getSession();
  if (latestSession.error || latestSession.data.session?.access_token !== token) throw new Error(sessionChanged);

  let url: URL;
  try {
    const base = new URL(config.authUrl);
    if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) throw new Error();
    url = new URL('/auth/v1/user', base);
  } catch { throw new Error(unavailable); }
  let response: Response;
  try {
    response = await (config.fetchImpl || fetch)(url, {
      method: 'PUT', headers: { apikey: config.anonKey, Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json', 'X-Supabase-Api-Version': '2024-01-01' },
      body: JSON.stringify({ password: input.password, ...(input.currentPassword ? { current_password: input.currentPassword } : {}) }),
    });
  } catch { throw new Error(unavailable); }
  let payload: { id?: string; code?: string; error_code?: string } | null = null;
  try { payload = await response.json(); } catch { /* response may not be JSON */ }
  if (!response.ok) {
    const code = response.headers?.get('x-sb-error-code') || payload?.code || payload?.error_code;
    if (code === 'current_password_required' || code === 'current_password_mismatch') {
      throw new Error('Enter your current password and try again, or request a recovery link.');
    }
    if (code === 'reauthentication_needed' || code === 'insufficient_aal') {
      throw new Error('Your account requires a fresh sign-in or additional verification before changing its password.');
    }
    if (code === 'same_password') throw new Error('Choose a password different from your current password.');
    if (code === 'weak_password') throw new Error('Choose a stronger password that meets your account’s security settings.');
    throw new Error(unavailable);
  }
  if (payload?.id !== verified.data.user.id) {
    throw new Error('The password may have changed, but the response could not be confirmed. Please sign in again.');
  }
}
