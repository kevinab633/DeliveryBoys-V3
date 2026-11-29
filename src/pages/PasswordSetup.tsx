import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import supabase from '../lib/supabase';
import { requestPasswordSetup, setPasswordFromEmailLink, type DeliveryRole } from '../lib/emailPasswordAuth';
import { useAuthStore } from '../stores/authStore';
import { useThemeStore } from '../stores/themeStore';
import { cn } from '../lib/utils';

function useRole(): DeliveryRole {
  const [params] = useSearchParams();
  return params.get('role') === 'rider' ? 'rider' : 'customer';
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  const dk = useThemeStore(s => s.theme === 'dark');
  return <main className="min-h-screen px-4 py-28"><section className={cn('mx-auto max-w-md rounded-2xl border p-8', dk ? 'border-white/10 bg-surface-dark-2 text-white' : 'border-gray-200 bg-white text-gray-900 shadow-xl')}>
    <h1 className="mb-4 text-2xl font-extrabold">{title}</h1>{children}
  </section></main>;
}
const input = 'w-full rounded-xl border border-gray-300 bg-white px-4 py-3 text-sm text-gray-900';
const button = 'w-full rounded-full bg-brand px-4 py-3 font-bold text-white disabled:opacity-60';
const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'Something went wrong. Please try again.';

export function RequestPasswordPage() {
  const role = useRole();
  const [email, setEmail] = useState('');
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError('');
    try {
      useAuthStore.getState().clearAppSession();
      const { error: signOutError } = await supabase.auth.signOut({ scope: 'local' });
      if (signOutError) throw signOutError;
      await requestPasswordSetup(supabase, email, role, `${window.location.origin}/auth/set-password?role=${role}`);
      setSent(true);
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };
  return <Panel title="Set or reset your password">
    {sent ? <p role="status" className="mb-4 text-sm">If an eligible {role} profile exists for that email, check your inbox for a confirmation or recovery link. Open it in this same browser to choose a password.</p>
      : <form onSubmit={submit} className="space-y-4">
        <p className="text-sm">Enter the email on your existing {role} profile. We’ll send a link to verify it before you choose a password.</p>
        <input className={input} type="email" aria-label="Email address" autoComplete="email" required value={email} onChange={e => setEmail(e.target.value)} placeholder="Email address" />
        {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
        <button disabled={busy} className={button}>{busy ? 'Sending…' : 'Send email link'}</button>
      </form>}
    <p className="mt-4 text-sm">Phone-only profiles need an email added by <Link className="font-semibold text-brand" to="/contact">support</Link> first.</p>
    <Link className="mt-4 block text-sm font-semibold text-brand" to={`/auth/login?role=${role}`}>Back to sign in</Link>
  </Panel>;
}

export function SetPasswordPage() {
  const role = useRole();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [email, setEmail] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const [saved, setSaved] = useState(false);
  const check = useRef<{ role: DeliveryRole; promise: Promise<string> } | null>(null);

  useEffect(() => {
    useAuthStore.getState().clearAppSession();
    if (check.current?.role !== role) check.current = { role, promise: (async () => {
      const first = await supabase.auth.getUser();
      const user = first.data.user;
      if (first.error || !user?.id || !user.email || !user.email_confirmed_at) throw new Error('Open your email link in the same browser where you requested it.');
      const { data, error: rpcError } = await supabase.rpc('password_setup_identity', { p_role: role });
      const identity = Array.isArray(data) && data.length === 1 ? data[0] : null;
      if (rpcError || !identity || identity.auth_user_id !== user.id ||
          typeof identity.email !== 'string' || identity.email.trim().toLowerCase() !== user.email.trim().toLowerCase()) {
        throw new Error('This link or profile could not be verified. Request a new link or contact support.');
      }
      return user.email;
    })() };
    let active = true;
    setEmail(''); setError(''); setBusy(true);
    void check.current.promise.then(value => { if (active) setEmail(value); })
      .catch(err => { if (active) setError(errorMessage(err)); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [role]);

  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError('');
    try {
      if (password !== confirm) throw new Error('Passwords do not match.');
      await setPasswordFromEmailLink(supabase, role, password);
      setPassword(''); setConfirm(''); setSaved(true);
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };
  return <Panel title="Choose a password">
    {saved ? <p role="status" className="mb-4 text-sm">Your password is saved. Sign in with your email and new password.</p>
      : email ? <form onSubmit={submit} className="space-y-4">
        <p className="text-sm">Setting a password for {email}.</p>
        <input className={input} type="password" aria-label="New password" autoComplete="new-password" required minLength={8} value={password} onChange={e => setPassword(e.target.value)} placeholder="Password (at least 8 characters)" />
        <input className={input} type="password" aria-label="Confirm password" autoComplete="new-password" required minLength={8} value={confirm} onChange={e => setConfirm(e.target.value)} placeholder="Confirm password" />
        {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
        <button disabled={busy} className={button}>{busy ? 'Saving…' : 'Save password'}</button>
      </form> : <p role={error ? 'alert' : 'status'} className={error ? 'text-sm text-red-500' : 'text-sm'}>{error || 'Checking your email link…'}</p>}
    {!saved && !email && !busy && <Link className="mt-4 block text-sm font-semibold text-brand" to={`/auth/password?role=${role}`}>Request another link</Link>}
    <Link className="mt-4 block text-sm font-semibold text-brand" to={`/auth/login?role=${role}`}>Go to sign in</Link>
  </Panel>;
}

/** A normal signup confirmation is not a password sign-in. End that temporary
 * session and let the user sign in before the profile can be created. */
export function ConfirmEmailPage() {
  const role = useRole();
  const [status, setStatus] = useState('Checking your confirmation link…');
  const check = useRef<Promise<void> | null>(null);
  useEffect(() => {
    useAuthStore.getState().clearAppSession();
    check.current ??= (async () => {
      const first = await supabase.auth.getUser();
      const user = first.data.user;
      const { data, error } = await supabase.rpc('signup_confirmation_identity');
      const identity = Array.isArray(data) && data.length === 1 ? data[0] : null;
      if (first.error || !user?.id || !user.email_confirmed_at || error || identity?.auth_user_id !== user.id) {
        throw new Error('This confirmation link could not be verified. Start sign-up again in this browser.');
      }
      const { error: signOutError } = await supabase.auth.signOut({ scope: 'local' });
      if (signOutError) throw new Error('Your email was confirmed, but the temporary session could not be closed. Sign out before continuing.');
    })();
    let active = true;
    void check.current.then(() => { if (active) setStatus('Email confirmed. Sign in with your email and password to finish creating your profile.'); })
      .catch(err => { if (active) setStatus(errorMessage(err)); });
    return () => { active = false; };
  }, []);
  return <Panel title="Email confirmation"><p role="status" className="text-sm">{status}</p>
    <Link className="mt-4 block text-sm font-semibold text-brand" to={`/auth/login?role=${role}`}>Go to sign in</Link>
  </Panel>;
}
