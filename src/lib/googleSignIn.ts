import type { SupabaseClient } from '@supabase/supabase-js';
import type { UserRole } from './types';

export const NO_ACCOUNT_MESSAGE = 'No account for this email. Sign up first.';
export const GOOGLE_ONBOARDING_KEY = 'db-oauth-signup';

type GoogleResult =
  | { state: 'signed-in' }
  | { state: 'onboarding'; email: string; name: string }
  | { state: 'no-account' };

/** Resolve a verified Google session for its requested role. The server finds
 * the existing role-specific profile or creates an incomplete customer/pending
 * rider, before the caller opens the existing onboarding form. It never creates
 * managers. Keep the Auth identity/session only on a successful resolution. */
export async function finishGoogleSignIn(
  client: SupabaseClient,
  role: UserRole,
  loginExisting: (email: string, role: UserRole, expectedProfileId?: string) => Promise<boolean>,
  clearAppSession: () => void,
): Promise<GoogleResult> {
  clearAppSession();
  let keepSession = false;
  try {
    const { data, error } = await client.auth.getUser();
    const user = data.user;
    if (error || !user?.email || !user.email_confirmed_at || user.app_metadata?.provider !== 'google') {
      throw new Error('Google sign-in did not complete. Please try again.');
    }

    if (role === 'manager') {
      // The manager path only opens an existing account; there is no manager
      // registration operation in this flow.
      if (!await loginExisting(user.email, role)) return { state: 'no-account' };
      keepSession = true;
      return { state: 'signed-in' };
    }

    const operation = role === 'rider' ? 'begin_google_rider_onboarding' : 'begin_google_customer_onboarding';
    const { data: result, error: rpcError } = await client.rpc(operation, {});
    if (rpcError) {
      if (rpcError.code === '42501') throw new Error('This Google account cannot be used for this role. Please contact support.');
      throw new Error('Google account setup is temporarily unavailable. Please try again.');
    }
    const profile = Array.isArray(result) && result.length === 1 ? result[0] : null;
    if (!profile || typeof profile.profile_id !== 'string' || !profile.profile_id || typeof profile.needs_onboarding !== 'boolean') {
      throw new Error('Google account setup could not be confirmed. Please contact support.');
    }
    if (profile.needs_onboarding) {
      const metadata = user.user_metadata ?? {};
      const name = typeof metadata.full_name === 'string' ? metadata.full_name
        : typeof metadata.name === 'string' ? metadata.name : '';
      keepSession = true;
      return { state: 'onboarding', email: user.email, name };
    }
    // Re-read the exact profile the server selected; never substitute another
    // duplicate, a cached row, or a profile for a different role.
    if (!await loginExisting(user.email, role, profile.profile_id)) {
      throw new Error('Your account profile could not be confirmed. Please try again.');
    }
    keepSession = true;
    return { state: 'signed-in' };
  } finally {
    if (!keepSession) {
      clearAppSession();
      try {
        const { error } = await client.auth.signOut({ scope: 'local' });
        if (error) throw error;
      } catch {
        throw new Error('Could not sign out of Google. Please try again.');
      }
    }
  }
}
