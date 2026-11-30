import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import supabase from '../lib/supabase';
import { resolveManagerIdentity } from '../lib/managerAuth';
import { useAuthStore } from '../stores/authStore';

function AccessDenied() {
  return <div className="pt-20 min-h-screen flex flex-col items-center justify-center gap-3">
    <p>Access denied. Verified manager sign-in is required.</p>
    <Link to="/manager/login" className="font-bold text-brand">Manager sign-in</Link>
  </div>;
}

function ManagerSession({ managerId, children }: { managerId: string; children: ReactNode }) {
  const [status, setStatus] = useState<'checking' | 'allowed' | 'denied'>('checking');

  useEffect(() => {
    let active = true;
    let revision = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const verify = () => {
      const current = ++revision;
      setStatus('checking');
      void resolveManagerIdentity(supabase).then(identity => {
        if (active && current === revision) setStatus(identity.appUserId === managerId ? 'allowed' : 'denied');
      }).catch(() => { if (active && current === revision) setStatus('denied'); });
    };
    const recheck = () => {
      ++revision; // invalidate any in-flight check immediately
      if (timer) clearTimeout(timer);
      setStatus('checking');
      // Supabase holds an Auth lock while notifying subscribers. Make Auth/RPC
      // calls in a later task rather than awaiting them inside the callback.
      timer = setTimeout(verify, 0);
    };
    const { data: { subscription } } = supabase.auth.onAuthStateChange(event => {
      if (!active || event === 'INITIAL_SESSION') return;
      if (event === 'SIGNED_OUT') {
        ++revision;
        if (timer) clearTimeout(timer);
        setStatus('denied');
        const current = useAuthStore.getState().user;
        if (current?.role === 'manager' && current.id === managerId) useAuthStore.getState().clearAppSession();
      } else recheck();
    });
    const onVisible = () => { if (document.visibilityState === 'visible') recheck(); };
    document.addEventListener('visibilitychange', onVisible);
    verify();
    return () => {
      active = false;
      ++revision;
      if (timer) clearTimeout(timer);
      subscription.unsubscribe();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [managerId]);

  if (status === 'denied') return <AccessDenied />;
  if (status === 'checking') {
    return <div role="status" className="pt-20 min-h-screen flex items-center justify-center">Checking manager session…</div>;
  }
  return <>{children}</>;
}

/** A persisted app role is not an Auth session. A separate keyed checker is
 * mounted for each manager session, so removing and reintroducing the same
 * profile cannot reuse an earlier 'allowed' render. The server is rechecked on
 * every visit and after Auth/visibility changes before mounting the dashboard. */
export default function ManagerOnly({ children }: { children: ReactNode }) {
  const user = useAuthStore(s => s.user);
  if (!user || user.role !== 'manager') return <AccessDenied />;
  const key = JSON.stringify([user.id, user.email ?? '']);
  return <ManagerSession key={key} managerId={user.id}>{children}</ManagerSession>;
}
