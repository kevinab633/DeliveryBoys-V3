import type { SupabaseClient } from '@supabase/supabase-js';
import type { VehicleType } from './types';

const managerEmail = 'support.deliveryboysgh@gmail.com';
export type DeliveryRole = 'customer' | 'rider';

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

/** Initiate setup only for an existing email profile. A legacy profile without
 * an Auth user receives a signup-confirmation link; an existing Auth user gets
 * a recovery link. Neither link opens an application session. */
export async function requestPasswordSetup(client: SupabaseClient, email: string, role: DeliveryRole, redirectTo: string): Promise<void> {
  const address = deliveryEmail(email);
  const { data: action, error } = await client.rpc('password_setup_action', { p_role: role, p_email: address });
  if (error) throw new Error('Password setup is temporarily unavailable. Please try again.');
  if (action === 'unavailable') return; // same message whether or not a profile exists
  const auth = createEmailPasswordAuth(client);
  if (action === 'recovery') {
    await auth.resetPassword(address, redirectTo);
    return;
  }
  if (action !== 'signup') throw new Error('Password setup could not be started. Please contact support.');

  // Supabase creates any missing Auth account with a server-generated secret
  // and emails a confirmation link. Never choose an initial password in the
  // requesting browser: someone other than the email owner could know it. The
  // resulting link session is for password setup only, never app sign-in.
  // This SDK method sends an email link; there is no OTP-code input or login.
  const { error: linkError } = await client.auth.signInWithOtp({
    email: address, options: { shouldCreateUser: true, emailRedirectTo: redirectTo },
  });
  if (linkError) throw linkError;
}

/** The server checks a PKCE signup/recovery session and the existing profile;
 * a password/Google/phone session alone is not an activation link. */
export async function setPasswordFromEmailLink(client: SupabaseClient, role: DeliveryRole, password: string): Promise<void> {
  validateNewPassword(password);
  const first = await client.auth.getUser();
  const current = first.data.user;
  if (first.error || !current?.id || !current.email || !current.email_confirmed_at) {
    throw new Error('Open your confirmation or recovery link in the same browser to set a password.');
  }
  const { data, error } = await client.rpc('password_setup_identity', { p_role: role });
  const identity = Array.isArray(data) && data.length === 1 ? data[0] : null;
  if (error || !identity || identity.auth_user_id !== current.id ||
      typeof identity.email !== 'string' || identity.email.trim().toLowerCase() !== current.email.trim().toLowerCase()) {
    throw new Error('The link or profile could not be verified. Request a new link or contact support.');
  }
  const last = await client.auth.getUser();
  if (last.error || last.data.user?.id !== current.id || last.data.user.email?.trim().toLowerCase() !== current.email.trim().toLowerCase()) {
    throw new Error('Your sign-in changed. Request a new link.');
  }
  const { error: updateError } = await client.auth.updateUser({ password });
  if (updateError) throw new Error(updateError.message || 'Could not set your password. Try again.');
  const { error: signOutError } = await client.auth.signOut({ scope: 'local' });
  if (signOutError) throw new Error('Your password was saved, but the setup session could not be closed. Sign out before continuing.');
}
