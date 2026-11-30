import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { motion } from 'framer-motion';
import { Shield } from 'lucide-react';
import { useAuthStore } from '../stores/authStore';
import { useThemeStore } from '../stores/themeStore';
import { MANAGER_EMAIL } from '../lib/managerAuth';
import { cn } from '../lib/utils';
import supabase from '../lib/supabase';

const googleManagerKey = 'db-oauth-manager';

export default function ManagerLoginPage() {
  const dk = useThemeStore(s => s.theme === 'dark');
  const { openManagerSession, loginManagerWithPassword, clearAppSession } = useAuthStore();
  const navigate = useNavigate();
  const [email, setEmail] = useState(MANAGER_EMAIL);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const callback = useRef<Promise<void> | null>(null);

  useEffect(() => {
    // Keep one in-flight check through React StrictMode's effect replay.
    if (!callback.current) {
      if (sessionStorage.getItem(googleManagerKey) !== '1') return;
      sessionStorage.removeItem(googleManagerKey);
      callback.current = openManagerSession();
    }
    let active = true;
    setBusy(true);
    void callback.current.then(() => {
      if (active) navigate('/manager', { replace: true });
    }).catch(err => {
      if (active) setError(err instanceof Error ? err.message : 'Manager sign-in could not be confirmed.');
    }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [navigate, openManagerSession]);

  const continueWithGoogle = async () => {
    setError('');
    setBusy(true);
    clearAppSession();
    try {
      // Do not let an earlier Auth session be mistaken for the OAuth return.
      const { error: signOutError } = await supabase.auth.signOut({ scope: 'local' });
      if (signOutError) throw signOutError;
      sessionStorage.setItem(googleManagerKey, '1');
      const { error: oauthError } = await supabase.auth.signInWithOAuth({
        provider: 'google', options: { redirectTo: `${window.location.origin}/manager/login` },
      });
      if (oauthError) throw oauthError;
    } catch {
      sessionStorage.removeItem(googleManagerKey);
      setError('Google sign-in is unavailable. Please try again.');
      setBusy(false);
    }
  };

  const handleSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      await loginManagerWithPassword(email, password);
      navigate('/manager', { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Manager sign-in could not be confirmed.');
    } finally {
      setPassword('');
      setBusy(false);
    }
  };

  const inp = cn('w-full px-4 py-3.5 rounded-xl text-sm border transition', dk ? 'bg-surface-dark-3 border-white/10 text-white placeholder:text-white/30' : 'bg-gray-50 border-gray-200 text-gray-900 placeholder:text-gray-400');

  return (
    <div className="relative isolate pt-20 min-h-screen flex items-center justify-center overflow-hidden px-4">
      <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }}
        className={cn('relative z-10 w-full max-w-md p-8 rounded-2xl border', dk ? 'bg-surface-dark-2 border-white/5' : 'bg-white border-gray-200 shadow-xl')}>
        <div className="text-center mb-8">
          <div className="w-16 h-16 rounded-full bg-brand/10 flex items-center justify-center mx-auto mb-4"><Shield size={32} className="text-brand" /></div>
          <h1 className={cn('text-2xl font-extrabold', dk ? 'text-white' : 'text-gray-900')}>Manager Access</h1>
          <p className={cn('text-sm mt-1', dk ? 'text-white/50' : 'text-gray-500')}>Only {MANAGER_EMAIL} can access this dashboard.</p>
        </div>
        <form onSubmit={handleSignIn} className="space-y-4">
          <input type="email" aria-label="Manager email" autoComplete="username" required value={email} onChange={e => setEmail(e.target.value)} placeholder="Manager email" className={inp} />
          <input type="password" aria-label="Password" autoComplete="current-password" required value={password} onChange={e => setPassword(e.target.value)} placeholder="Password" className={inp} />
          {error && <p role="alert" className="text-red-400 text-sm text-center">{error}</p>}
          <Link to="/auth/password?role=customer&from=manager" className="block text-center text-sm font-semibold text-brand">Forgot your password?</Link>
          <button type="submit" disabled={busy} className="w-full bg-brand text-white py-3.5 rounded-full font-bold hover:bg-brand-dark transition disabled:opacity-60">{busy ? 'Checking…' : 'Sign In with Email'}</button>
          <button type="button" disabled={busy} onClick={continueWithGoogle}
            className={cn('w-full py-3.5 rounded-full font-bold border transition disabled:opacity-60', dk ? 'border-white/10 text-white' : 'border-gray-200 text-gray-800')}>
            Continue with Google
          </button>
          <p className={cn('text-center text-xs', dk ? 'text-white/40' : 'text-gray-500')}>Use the support account’s existing password or Google sign-in.</p>
        </form>
      </motion.div>
    </div>
  );
}
