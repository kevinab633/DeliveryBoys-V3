import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import supabase from '../lib/supabase';
import { createVerifiedAuth, type AccountRole, type LinkedIdentity } from '../lib/verifiedAuth';
import { finishGoogleSignIn, GOOGLE_ONBOARDING_KEY, NO_ACCOUNT_MESSAGE } from '../lib/googleSignIn';
import { type VehicleType } from '../lib/types';
import { usersApi } from '../lib/usersApi';
import { useAuthStore } from '../stores/authStore';

const auth = createVerifiedAuth(supabase);
const oauthKey = 'deliveryboys-google-preview';
const message = (error: unknown) => error instanceof Error ? error.message : 'Something went wrong. Please try again.';

async function previewManagerIdentities(): Promise<LinkedIdentity[]> {
  try { return await auth.getLinkedIdentities(); }
  catch (error) {
    // The older preview draft may not be installed. Only then use the step-1
    // compatibility RPC; it requires an existing manager link and verified
    // Google session, and never calls link_auth_user or creates a profile.
    const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
    if (code !== 'PGRST202' && code !== '42883') throw error;
    const { data, error: fallbackError } = await supabase.rpc('my_step1_manager_identity');
    if (fallbackError) throw fallbackError;
    if (!Array.isArray(data)) throw new Error('Manager identity unavailable.');
    return data.filter((row): row is LinkedIdentity => typeof row.app_user_id === 'string' && row.app_role === 'manager');
  }
}

/** Open an existing linked identity. The preview manager path still requires
 * its manager link; customer/rider onboarding uses the role-scoped server API. */
async function openAccount(identities: LinkedIdentity[], navigate: ReturnType<typeof useNavigate>, requestedRole?: AccountRole) {
  const identity = requestedRole ? identities.find(i => i.app_role === requestedRole)
    : identities.find(i => i.app_role === 'manager') || identities.find(i => i.app_role === 'rider') || identities.find(i => i.app_role === 'customer');
  if (!identity) return false;
  const profile = await usersApi.fetchById(identity.app_user_id);
  if (!profile || profile.role !== identity.app_role || profile.onboardingComplete === false) throw new Error('Your account profile is unavailable. Contact support.');
  useAuthStore.setState(state => ({ user: profile, allUsers: [...state.allUsers.filter(u => u.id !== profile.id), profile], otpPending: null }));
  navigate(identity.app_role === 'manager' ? '/manager' : identity.app_role === 'rider' ? '/rider/dashboard' : '/', { replace: true });
  return true;
}

export function VerifiedLoginPage({ manager = false }: { manager?: boolean }) {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const role: AccountRole = manager ? 'manager' : searchParams.get('role') === 'rider' ? 'rider' : 'customer';
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (sessionStorage.getItem(oauthKey) !== '1') return;
    sessionStorage.removeItem(oauthKey);
    void (async () => {
      setBusy(true);
      try {
        if (manager) {
          // Preserve the preview's existing linked-manager check. It never
          // creates a manager profile.
          useAuthStore.getState().clearAppSession();
          const identities = await previewManagerIdentities();
          if (!await openAccount(identities, navigate, 'manager')) throw new Error(NO_ACCOUNT_MESSAGE);
        } else {
          const store = useAuthStore.getState();
          const result = await finishGoogleSignIn(supabase, role, store.loginDirect, store.clearAppSession);
          if (result.state === 'onboarding') {
            sessionStorage.setItem(GOOGLE_ONBOARDING_KEY, role);
            navigate(`/auth/signup?role=${role}`, { replace: true });
          } else if (result.state === 'signed-in') {
            sessionStorage.removeItem(GOOGLE_ONBOARDING_KEY);
            navigate(role === 'rider' ? '/rider/dashboard' : '/', { replace: true });
          } else {
            setError(NO_ACCOUNT_MESSAGE);
          }
        }
      } catch (err) {
        if (manager) {
          try {
            const { error: signOutError } = await supabase.auth.signOut({ scope: 'local' });
            if (signOutError) throw signOutError;
          } catch { setError('Could not sign out of Google. Please try again.'); return; }
        }
        setError(message(err));
      } finally { setBusy(false); }
    })();
  }, [manager, role, navigate]);
  const google = async () => {
    setBusy(true); setError(''); sessionStorage.removeItem(GOOGLE_ONBOARDING_KEY); sessionStorage.setItem(oauthKey, '1');
    const path = manager ? '/manager/login' : `/auth/login?role=${role}`;
    try { await auth.signInWithGoogle(`${window.location.origin}${path}`); }
    catch (err) { sessionStorage.removeItem(oauthKey); setError(message(err)); setBusy(false); }
  };
  return <main className="mx-auto min-h-screen max-w-md px-4 py-28"><h1 className="mb-6 text-3xl font-bold">{manager ? 'Manager access' : 'Sign in'}</h1>
    <p className="mb-4">Use your Google account to continue.</p>{error && <p role="alert" className="mb-4 text-red-500">{error}</p>}
    <button type="button" onClick={google} disabled={busy} className="w-full rounded-full bg-brand px-4 py-3 font-bold text-white">{busy ? 'Connecting…' : 'Continue with Google'}</button>
    {!manager && <p className="mt-4">New here? <Link className="text-brand" to={`/auth/signup?role=${role}`}>Create an account</Link></p>}</main>;
}

export function VerifiedSignupPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [role] = useState<'customer' | 'rider'>(searchParams.get('role') === 'rider' ? 'rider' : 'customer');
  const [name, setName] = useState(''); const [phone, setPhone] = useState(''); const [email, setEmail] = useState('');
  const [vehicleType, setVehicleType] = useState<VehicleType>('motorcycle'); const [vehiclePlate, setVehiclePlate] = useState('');
  const [agreed, setAgreed] = useState(false); const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const setup = useRef<Promise<Awaited<ReturnType<typeof finishGoogleSignIn>> | { state: 'needs-login' }> | null>(null);

  useEffect(() => {
    setBusy(true);
    setup.current ??= (async () => {
      const { data, error: e } = await supabase.auth.getUser();
      if (e || !data.user?.email_confirmed_at) {
        useAuthStore.getState().clearAppSession();
        return { state: 'needs-login' } as const;
      }
      const store = useAuthStore.getState();
      return finishGoogleSignIn(supabase, role, store.loginDirect, store.clearAppSession);
    })();
    let active = true;
    void setup.current.then(result => {
      if (!active) return;
      if (result.state === 'needs-login') navigate(`/auth/login?role=${role}`, { replace: true });
      else if (result.state === 'signed-in') {
        sessionStorage.removeItem(GOOGLE_ONBOARDING_KEY);
        navigate(role === 'rider' ? '/rider/dashboard' : '/', { replace: true });
      } else if (result.state === 'onboarding') {
        sessionStorage.setItem(GOOGLE_ONBOARDING_KEY, role);
        setName(result.name); setEmail(result.email); setReady(true);
      } else setError(NO_ACCOUNT_MESSAGE);
    }).catch(err => { if (active) setError(message(err)); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [navigate, role]);

  const submit = async (e: React.FormEvent) => { e.preventDefault(); setBusy(true); setError('');
    try {
      if (!agreed) throw new Error('Please accept the terms and privacy policy.');
      const { data, error: e } = await supabase.auth.getUser();
      if (e || !data.user?.email_confirmed_at || data.user.email?.trim().toLowerCase() !== email.trim().toLowerCase()) {
        throw new Error('Your Google account changed. Please start sign-up again.');
      }
      const store = useAuthStore.getState();
      if (role === 'rider') {
        await store.signupGoogleRider({ name, phone, vehicleType, vehiclePlate, nationalIdUrl: '', photoUrl: '' });
      } else {
        await store.signupGoogleCustomer({ name, phone });
      }
      sessionStorage.removeItem(GOOGLE_ONBOARDING_KEY);
      navigate(role === 'rider' ? '/rider/verification' : '/', { replace: true });
    } catch (err) { setError(message(err)); } finally { setBusy(false); }
  };
  return <main className="mx-auto min-h-screen max-w-md px-4 py-28"><h1 className="mb-6 text-3xl font-bold">Complete your account</h1>
    {ready && <form onSubmit={submit} className="space-y-4"><input required className="w-full rounded-xl border p-3 text-gray-900" placeholder="Full name" value={name} onChange={e => setName(e.target.value)} />
      <input className="w-full rounded-xl border p-3 text-gray-900" placeholder="Phone number (optional)" value={phone} onChange={e => setPhone(e.target.value)} />
      {role === 'rider' && <><select aria-label="Vehicle type" className="w-full rounded-xl border p-3 text-gray-900" value={vehicleType} onChange={e => setVehicleType(e.target.value as VehicleType)}>
        <option value="motorcycle">Motorcycle</option><option value="car">Car</option><option value="van">Van</option><option value="truck">Truck</option>
      </select><input required className="w-full rounded-xl border p-3 text-gray-900" placeholder="Vehicle plate number" value={vehiclePlate} onChange={e => setVehiclePlate(e.target.value)} /></>}
      <label className="flex gap-2"><input type="checkbox" checked={agreed} onChange={e => setAgreed(e.target.checked)} /><span>I agree to the <Link to={role === 'rider' ? '/terms/rider' : '/terms'} className="text-brand">terms</Link> and <Link to="/privacy" className="text-brand">privacy policy</Link>.</span></label>
      <button disabled={busy} className="w-full rounded-full bg-brand p-3 font-bold text-white">{busy ? 'Please wait…' : 'Create account'}</button></form>}
    {error && <p role="alert" className="mt-4 text-red-500">{error}</p>}</main>;
}
