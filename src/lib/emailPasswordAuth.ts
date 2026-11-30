import type { SupabaseClient } from '@supabase/supabase-js';
import type { VehicleType } from './types';

const managerEmail = 'support.deliveryboysgh@gmail.com';
export type DeliveryRole = 'customer' | 'rider';
export type PasswordSetupIdentity = { email: string };

type SignupDetails = {
  role: DeliveryRole;
  phone?: string;
  vehicleType?: VehicleType;
  vehiclePlate?: string;
};

export function deliveryEmail(email: string): string {
  const value = email.trim().toLowerCase();
  if (value.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(value)) throw new Error('Enter a valid email address.');
  if (value === managerEmail) throw new Error('Use the verified manager sign-in page for this account.');
  return value;
}

export function validateNewPassword(password: string): void {
  if (password.length < 8) throw new Error('Choose a password with at least 8 characters.');
  if (password.length > 1024) throw new Error('Choose a password with no more than 1024 characters.');
}

const genericSignInError = 'Email or password sign-in failed. Check your credentials and try again.';
const googleOnlyError = 'This account uses Google. Sign in with Google.';
const rateLimitError = 'Too many sign-in attempts. Please wait 15 minutes and try again.';
const signInUnavailable = 'Sign-in is temporarily unavailable. Please try again.';

/** The server reserves email/device/IP limits and actually attempts the
 * password before it may disclose Google-only status. It never accepts a
 * provider-only lookup. The Auth session is installed only on success. */
export async function guardedPasswordSignIn(
  client: SupabaseClient, email: string, password: string, beforeSession?: () => void, afterSession?: (accessToken: string) => void,
) {
  let response: Response;
  try {
    response = await fetch('/api/password-signin', {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
  } catch { throw new Error(signInUnavailable); }
  let payload: { message?: string; access_token?: string; refresh_token?: string };
  try { payload = await response.json(); } catch { throw new Error(signInUnavailable); }
  if (!response.ok) {
    if (response.status === 429) throw new Error(rateLimitError);
    if (response.status === 401) throw new Error(payload?.message === googleOnlyError ? googleOnlyError : genericSignInError);
    throw new Error(signInUnavailable);
  }
  if (typeof payload?.access_token !== 'string' || !payload.access_token ||
      typeof payload.refresh_token !== 'string' || !payload.refresh_token) throw new Error(signInUnavailable);
  beforeSession?.();
  const { data, error } = await client.auth.setSession({ access_token: payload.access_token, refresh_token: payload.refresh_token });
  if (error) throw new Error(signInUnavailable);
  afterSession?.(data.session?.access_token || payload.access_token);
  return data;
}

export function createEmailPasswordAuth(client: SupabaseClient) {
  return {
    async signUp(email: string, password: string, redirectTo: string, name: string, details?: SignupDetails) {
      const address = deliveryEmail(email);
      validateNewPassword(password);
      // These fields are only an onboarding draft. The database validates the
      // role, email and profile data independently after password sign-in.
      const metadata = details ? {
        full_name: name.trim(), contact_phone: details.phone || null, signup_role: details.role,
        vehicle_type: details.vehicleType || null, vehicle_plate: details.vehiclePlate || null,
      } : { full_name: name.trim() };
      const { data, error } = await client.auth.signUp({
        email: address, password, options: { emailRedirectTo: redirectTo, data: metadata },
      });
      if (error) throw error;
      // Confirmation must be enabled in Supabase. Never treat autoconfirm as
      // verified ownership; the deployment must also enforce this server-side.
      if (data.session) {
        const { error: signOutError } = await client.auth.signOut({ scope: 'local' });
        if (signOutError) throw new Error('Could not end the unconfirmed session. Please contact support.');
        throw new Error('Email confirmation is not enabled. Please contact support.');
      }
      return data;
    },
    async signIn(email: string, password: string, beforeSession?: () => void, afterSession?: (accessToken: string) => void) {
      const address = deliveryEmail(email);
      if (!password) throw new Error('Enter your password.');
      return guardedPasswordSignIn(client, address, password, beforeSession, afterSession);
    },
  };
}

const linkError = 'This link could not be verified. Request a new link or contact support.';

/** Request the same public response for every valid email. Supabase Auth sends
 * recovery mail by account email, independently of any application profile. */
export async function requestPasswordSetup(email: string, role: DeliveryRole, fromManager = false): Promise<void> {
  const address = email.trim().toLowerCase();
  if (address.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(address)) throw new Error('Enter a valid email address.');
  try {
    const response = await fetch('/api/password-setup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'request', email: address, role, ...(fromManager ? { from: 'manager' } : {}) }),
    });
    const payload = await response.json();
    if (!response.ok || typeof payload?.message !== 'string') throw new Error('Unavailable');
  } catch { throw new Error('Password setup is temporarily unavailable. Please try again.'); }
}

/** The Auth-verified email link can be opened on another device. Its tokens
 * are installed only in the in-memory recovery client, not the app session. */
export async function openPasswordRecoveryLink(
  client: SupabaseClient, tokens: { type: string | null; accessToken: string | null; refreshToken: string | null } | null,
): Promise<void> {
  if (tokens?.type !== 'recovery' || !tokens.accessToken || tokens.accessToken.length > 16384 ||
      !tokens.refreshToken || tokens.refreshToken.length > 4096) throw new Error(linkError);
  try {
    const { error } = await client.auth.setSession({ access_token: tokens.accessToken, refresh_token: tokens.refreshToken });
    if (error) throw error;
  } catch { throw new Error(linkError); }
}

/** Auth verifies the recovery session and applies the password to that Auth
 * user. The isolated client never opens or changes an application binding;
 * profile, role, login and email changes are not recovery eligibility gates. */
export async function setPasswordFromEmailLink(client: SupabaseClient, password: string): Promise<void> {
  validateNewPassword(password);
  const endSession = async () => { try { await client.auth.signOut({ scope: 'local' }); } catch { /* best effort */ } };
  try {
    const { data, error } = await client.auth.getUser();
    if (error || !data.user?.id) throw new Error(linkError);
  } catch {
    await endSession();
    throw new Error(linkError);
  }
  let updateError;
  try { ({ error: updateError } = await client.auth.updateUser({ password })); }
  catch {
    await endSession();
    throw new Error('Could not confirm that your password was saved. Try signing in or request another recovery link.');
  }
  if (updateError) {
    await endSession();
    throw new Error('Could not set your password. Request another recovery link and try again.');
  }
  try {
    const { error } = await client.auth.signOut({ scope: 'local' });
    if (error) throw error;
  } catch {
    throw new Error('Your password was saved, but the setup session could not be closed. Sign out before continuing.');
  }
}
