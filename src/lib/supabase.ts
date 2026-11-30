import { createClient } from '@supabase/supabase-js';

const supabaseUrl =
  import.meta.env.VITE_SUPABASE_URL ||
  import.meta.env.NEXT_PUBLIC_SUPABASE_URL ||
  'https://ratrzbrsyaxfobjbfipl.supabase.co';

const supabaseAnonKey =
  import.meta.env.VITE_SUPABASE_ANON_KEY ||
  import.meta.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InJhdHJ6YnJzeWF4Zm9iamJmaXBsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODgwODM5MjMsImV4cCI6MjEwMzY1OTkyM30.u4jlQMsTzFb3Oy41cs0njMTmKIAUo16FfNwaBWEonWM';

// Signup/Google use the SDK's normal PKCE callback. Password recovery uses
// its own same-browser verifier and server exchange, so the SDK must not
// automatically consume that callback's code.
const isPasswordSetupCallback = typeof window !== 'undefined' && window.location.pathname.replace(/\/+$/, '') === '/auth/set-password';
const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: { flowType: 'pkce', detectSessionInUrl: !isPasswordSetupCallback, experimental: { appendPkceFlowIdToRedirects: true } },
});

/** Keep recovery credentials in this page's memory, not the shared app session.
 * Another tab signing in must not redirect a password update to another login. */
export function createPasswordRecoveryClient() {
  return createClient(supabaseUrl, supabaseAnonKey, {
    auth: { flowType: 'pkce', detectSessionInUrl: false, persistSession: false, autoRefreshToken: false,
      storageKey: `deliveryboys-recovery-${crypto.randomUUID()}` },
  });
}

export default supabase;
