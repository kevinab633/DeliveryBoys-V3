import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import supabase, { createPasswordRecoveryClient } from '../lib/supabase';
import { openPasswordRecoveryLink, requestPasswordSetup, setPasswordFromEmailLink, type DeliveryRole, type PasswordSetupIdentity } from '../lib/emailPasswordAuth';
import { takePasswordRecoveryCallback } from '../lib/passwordRecoveryCallback';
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
  const [params] = useSearchParams();
  const fromManager = params.get('from') === 'manager';
  const signInPath = fromManager ? '/manager/login' : `/auth/login?role=${role}`;
  const [email, setEmail] = useState('');
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError('');
    try {
      await requestPasswordSetup(email, role, fromManager);
      setSent(true);
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };
  return <Panel title="Set or reset your password">
    {sent ? <p role="status" className="mb-4 text-sm">If an account exists for that email, check your inbox for a recovery link. Open it to choose a password.</p>
      : <form onSubmit={submit} className="space-y-4">
        <p className="text-sm">Enter your account’s current sign-in email. We’ll send a recovery link if an account exists.</p>
        <input className={input} type="email" aria-label="Email address" autoComplete="email" required value={email} onChange={e => setEmail(e.target.value)} placeholder="Email address" />
        {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
        <button disabled={busy} className={button}>{busy ? 'Sending…' : 'Send email link'}</button>
      </form>}
    <p className="mt-4 text-sm">Profiles without an existing login need account review. Contact <Link className="font-semibold text-brand" to="/contact">support</Link>.</p>
    <Link className="mt-4 block text-sm font-semibold text-brand" to={signInPath}>Back to sign in</Link>
  </Panel>;
}

export function SetPasswordPage() {
  const role = useRole();
  const [params] = useSearchParams();
  const fromManager = params.get('from') === 'manager';
  const retryPath = `/auth/password?role=${role}${fromManager ? '&from=manager' : ''}`;
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [identity, setIdentity] = useState<PasswordSetupIdentity | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const [saved, setSaved] = useState(false);
  const recovery = useRef<ReturnType<typeof createPasswordRecoveryClient> | null>(null);
  const check = useRef<Promise<PasswordSetupIdentity> | null>(null);
  const update = useRef<Promise<void> | null>(null);
  const mounted = useRef(false);
  const disposeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (disposeTimer.current) clearTimeout(disposeTimer.current);
    mounted.current = true;
    recovery.current ??= createPasswordRecoveryClient();
    const isolated = recovery.current;
    const client = isolated.client;
    check.current ??= (async () => {
      const tokens = takePasswordRecoveryCallback();
      try {
        await openPasswordRecoveryLink(client, tokens);
        const result = await client.auth.getUser();
        if (result.error || !result.data.user?.id) throw new Error('This recovery link could not be verified. Request a new link.');
        return { email: result.data.user.email || 'your account' };
      } catch (err) {
        try { await client.auth.signOut({ scope: 'local' }); } catch { /* best effort */ }
        throw err;
      }
    })();
    let active = true;
    setIdentity(null); setError(''); setBusy(true);
    void check.current.then(value => { if (active) setIdentity(value); })
      .catch(err => { if (active) setError(errorMessage(err)); })
      .finally(() => { if (active) setBusy(false); });
    // React StrictMode immediately replays this effect; defer cleanup so that
    // replay reuses the same in-flight operation rather than consuming twice.
    return () => {
      active = false; mounted.current = false;
      disposeTimer.current = setTimeout(() => {
        void isolated.close([check.current, update.current]).catch(() => { /* best effort */ });
      }, 0);
    };
  }, [role]);

  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError('');
    try {
      if (password !== confirm) throw new Error('Passwords do not match.');
      if (!recovery.current || !identity) throw new Error('Request a new recovery link.');
      const operation = setPasswordFromEmailLink(recovery.current.client, password);
      update.current = operation;
      await operation;
      if (mounted.current) { setPassword(''); setConfirm(''); setSaved(true); }
    } catch (err) { if (mounted.current) setError(errorMessage(err)); }
    finally { update.current = null; if (mounted.current) setBusy(false); }
  };
  return <Panel title="Choose a password">
    {saved ? <p role="status" className="mb-4 text-sm">Your password is saved. Sign in with your email and new password.</p>
      : identity ? <form onSubmit={submit} className="space-y-4">
        <p className="text-sm">Setting a password for {identity.email}.</p>
        <input className={input} type="password" aria-label="New password" autoComplete="new-password" required minLength={8} maxLength={1024} value={password} onChange={e => setPassword(e.target.value)} placeholder="Password (at least 8 characters)" />
        <input className={input} type="password" aria-label="Confirm password" autoComplete="new-password" required minLength={8} maxLength={1024} value={confirm} onChange={e => setConfirm(e.target.value)} placeholder="Confirm password" />
        {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
        <button disabled={busy} className={button}>{busy ? 'Saving…' : 'Save password'}</button>
      </form> : <p role={error ? 'alert' : 'status'} className={error ? 'text-sm text-red-500' : 'text-sm'}>{error || 'Checking your email link…'}</p>}
    {!saved && !busy && (!identity || error) && <Link className="mt-4 block text-sm font-semibold text-brand" to={retryPath}>Request another link</Link>}
    <Link className="mt-4 block text-sm font-semibold text-brand" to={fromManager || identity?.email.trim().toLowerCase() === 'support.deliveryboysgh@gmail.com' ? '/manager/login' : `/auth/login?role=${role}`}>Go to sign in</Link>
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
