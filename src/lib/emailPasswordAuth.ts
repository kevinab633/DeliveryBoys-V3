import type { SupabaseClient } from '@supabase/supabase-js';
import type { VehicleType } from './types';

const managerEmail = 'support.deliveryboysgh@gmail.com';
export type DeliveryRole = 'customer' | 'rider';
export type PasswordSetupIdentity = { authUserId: string; profileId: string; email: string };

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
    async signIn(email: string, password: string) {
      const address = deliveryEmail(email);
      if (!password) throw new Error('Enter your password.');
      const { data, error } = await client.auth.signInWithPassword({ email: address, password });
      if (error) throw new Error('Email or password sign-in failed. Check your credentials and try again.');
      return data;
    },
    async resetPassword(email: string, redirectTo: string) {
      const { data, error } = await client.auth.resetPasswordForEmail(deliveryEmail(email), { redirectTo });
      if (error) throw error;
      return data;
    },
  };
}

const setupStoragePrefix = 'deliveryboys-password-setup:';
const setupTokenPattern = /^[A-Za-z0-9_-]{43}$/;
const flowPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const linkError = 'This link could not be verified or the account needs review. Request a new link or contact support.';

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Request the same public response for every valid email. The eligibility
 * lookup is server-only, and only already-linked profiles may receive a
 * recovery link. PKCE's verifier stays in the initiating browser. */
export async function requestPasswordSetup(email: string, role: DeliveryRole): Promise<void> {
  const address = email.trim().toLowerCase();
  if (address.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(address)) throw new Error('Enter a valid email address.');
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const flow = crypto.randomUUID();
  const key = setupStoragePrefix + flow;
  try {
    localStorage.setItem(key, JSON.stringify({ verifier, role, expires: Date.now() + 30 * 60 * 1000 }));
    const response = await fetch('/api/password-setup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'request', email: address, role, challenge, flow }),
    });
    const payload = await response.json();
    if (!response.ok || typeof payload?.message !== 'string') throw new Error('Unavailable');
  } catch {
    localStorage.removeItem(key);
    throw new Error('Password setup is temporarily unavailable. Please try again.');
  }
}

/** Redeem the recovery link with the original browser's PKCE verifier. This
 * temporary Auth session is not a delivery or manager session. */
export async function exchangePasswordSetupLink(
  client: SupabaseClient, role: DeliveryRole, flow: string | null, code: string | null,
): Promise<void> {
  if (!flow || !flowPattern.test(flow) || !code || code.length > 512) {
    throw new Error(linkError);
  }
  const key = setupStoragePrefix + flow;
  let stored: { verifier?: string; role?: string; expires?: number } | null = null;
  try {
    const raw = localStorage.getItem(key);
    localStorage.removeItem(key); // one attempt; a used or expired link is never replayed
    stored = raw ? JSON.parse(raw) : null;
  } catch { throw new Error(linkError); }
  if (!stored?.verifier || !setupTokenPattern.test(stored.verifier) || stored.role !== role ||
      typeof stored.expires !== 'number' || stored.expires <= Date.now()) throw new Error(linkError);
  try {
    const response = await fetch('/api/password-setup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'exchange', code, verifier: stored.verifier }),
    });
    if (!response.ok) throw new Error('Invalid link');
    const session = await response.json();
    if (typeof session.access_token !== 'string' || typeof session.refresh_token !== 'string') throw new Error('Invalid session');
    const { error } = await client.auth.setSession({ access_token: session.access_token, refresh_token: session.refresh_token });
    if (error) throw error;
  } catch { throw new Error(linkError); }
}

/** Recovery can update only the already-linked login selected by the server.
 * It never creates or changes a profile binding, including on a retry. */
export async function setPasswordFromEmailLink(
  client: SupabaseClient, role: DeliveryRole, password: string, expected: PasswordSetupIdentity,
): Promise<void> {
  validateNewPassword(password);
  const first = await client.auth.getUser();
  const current = first.data.user;
  if (first.error || !current?.id || !current.email || !current.email_confirmed_at) throw new Error(linkError);
  if (!expected?.profileId || current.id !== expected.authUserId ||
      current.email.trim().toLowerCase() !== expected.email.trim().toLowerCase()) {
    throw new Error('Your sign-in changed. Request a new link.');
  }
  const { data, error } = await client.rpc('password_setup_identity', { p_role: role });
  const identity = Array.isArray(data) && data.length === 1 ? data[0] : null;
  if (error || !identity || identity.auth_user_id !== expected.authUserId || identity.profile_id !== expected.profileId ||
      typeof identity.email !== 'string' || identity.email.trim().toLowerCase() !== expected.email.trim().toLowerCase()) {
    throw new Error(linkError);
  }
  const last = await client.auth.getUser();
  if (last.error || last.data.user?.id !== current.id || last.data.user.email?.trim().toLowerCase() !== current.email.trim().toLowerCase()) {
    throw new Error('Your sign-in changed. Request a new link.');
  }
  const { error: updateError } = await client.auth.updateUser({ password });
  if (updateError) {
    await client.auth.signOut({ scope: 'local' });
    throw new Error('Could not set your password. Request another recovery link and try again.');
  }
  const { error: signOutError } = await client.auth.signOut({ scope: 'local' });
  if (signOutError) throw new Error('Your password was saved, but the setup session could not be closed. Sign out before continuing.');
}
