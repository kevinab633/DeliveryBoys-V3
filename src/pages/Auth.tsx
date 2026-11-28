import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams, Link } from 'react-router-dom';
import { motion } from 'framer-motion';
import { Mail, Phone, User, ArrowRight, Bike, Shield, Car, Truck } from 'lucide-react';
import { useAuthStore } from '../stores/authStore';
import { useThemeStore } from '../stores/themeStore';
import { cn } from '../lib/utils';
import { VehicleType } from '../lib/types';
import supabase from '../lib/supabase';
import { finishGoogleSignIn, GOOGLE_ONBOARDING_KEY, NO_ACCOUNT_MESSAGE } from '../lib/googleSignIn';

const googleLoginKey = 'db-oauth-login';
const googleSignupKey = GOOGLE_ONBOARDING_KEY;
const googleManagerKey = 'db-oauth-manager';

export function LoginPage() {
  const dk = useThemeStore(s => s.theme === 'dark');
  const { loginDirect, clearAppSession } = useAuthStore();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const roleParam = searchParams.get('role');
  const [role, setRole] = useState<'customer' | 'rider'>(roleParam === 'rider' ? 'rider' : 'customer');
  const [contact, setContact] = useState('');
  const [error, setError] = useState('');
  const [noAccount, setNoAccount] = useState(false);
  const [busy, setBusy] = useState(false);

  // Resolve the originally selected role after Google verifies the identity.
  // Missing profiles are created on the server, then completed in the existing
  // signup form; an incomplete profile is never opened as an app session.
  useEffect(() => {
    const intent = sessionStorage.getItem(googleLoginKey);
    if (!intent) return;
    sessionStorage.removeItem(googleLoginKey);
    const requestedRole = intent === 'rider' ? 'rider' : intent === 'customer' ? 'customer' : role;
    setRole(requestedRole);
    void (async () => {
      setBusy(true);
      try {
        const result = await finishGoogleSignIn(supabase, requestedRole, loginDirect, clearAppSession);
        if (result.state === 'onboarding') {
          sessionStorage.setItem(googleSignupKey, requestedRole);
          navigate(`/auth/signup?role=${requestedRole}`, { replace: true });
        } else if (result.state === 'signed-in') {
          sessionStorage.removeItem(googleSignupKey);
          navigate(requestedRole === 'rider' ? '/rider/dashboard' : '/');
        } else {
          setNoAccount(true);
          setError(NO_ACCOUNT_MESSAGE);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to check your account. Please try again.');
      } finally {
        setBusy(false);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const continueWithGoogle = async () => {
    setError('');
    setNoAccount(false);
    setBusy(true);
    sessionStorage.removeItem(googleSignupKey);
    sessionStorage.setItem(googleLoginKey, role);
    try {
      const { error: oauthError } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: `${window.location.origin}/auth/login?role=${role}` },
      });
      if (oauthError) throw oauthError;
    } catch (err) {
      sessionStorage.removeItem(googleLoginKey);
      setError(err instanceof Error ? `Google sign-in is unavailable: ${err.message}` : 'Google sign-in is unavailable. Please try again.');
      setBusy(false);
    }
  };

  // NOTE: OTP verification removed for now — will be re-added later.
  // Sign-in is direct: enter email/phone and continue.
  const handleSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!contact) {
      setError('Please enter your email or phone number.');
      return;
    }
    setError('');
    setNoAccount(false);
    setBusy(true);
    try {
      // A contact-only login must not accidentally reuse a different person's
      // verified Google session for server-side rider actions.
      const { error: signOutError } = await supabase.auth.signOut({ scope: 'local' });
      if (signOutError) throw signOutError;
      const found = await loginDirect(contact, role);
      if (!found) {
        setNoAccount(true);
        setError(NO_ACCOUNT_MESSAGE);
        return;
      }
      navigate(role === 'rider' ? '/rider/dashboard' : '/');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to check your account. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  const inp = cn('w-full pl-12 pr-4 py-3.5 rounded-xl text-sm border transition', dk ? 'bg-surface-dark-3 border-white/10 text-white placeholder:text-white/30' : 'bg-gray-50 border-gray-200 text-gray-900 placeholder:text-gray-400');

  return (
    <div className="relative isolate pt-20 min-h-screen flex items-center justify-center overflow-hidden px-4">
      <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }}
        className={cn('relative z-10 w-full max-w-md p-8 rounded-2xl border', dk ? 'bg-surface-dark-2 border-white/5' : 'bg-white border-gray-200 shadow-xl')}>
        <div className="text-center mb-8">
          <img src="/images/logo.jpeg" alt="Delivery Boys logo" className="w-16 h-16 rounded-full mx-auto mb-4 object-cover" />
          <h1 className={cn('text-2xl font-extrabold', dk ? 'text-white' : 'text-gray-900')}>Welcome Back</h1>
          <p className={cn('text-sm mt-1', dk ? 'text-white/50' : 'text-gray-500')}>Sign in to your account</p>
        </div>

        {/* Role Tabs */}
        <div className={cn('flex rounded-full p-1 mb-6', dk ? 'bg-surface-dark-3' : 'bg-gray-100')}>
          {(['customer', 'rider'] as const).map(r => (
            <button key={r} type="button" disabled={busy} onClick={() => { setRole(r); setError(''); setNoAccount(false); }}
              className={cn('flex-1 py-2.5 rounded-full text-sm font-semibold transition capitalize flex items-center justify-center gap-2',
                role === r ? 'bg-brand text-white shadow' : dk ? 'text-white/50 hover:text-white' : 'text-gray-500 hover:text-gray-700')}>
              {r === 'rider' ? <Bike size={16} /> : <User size={16} />} {r}
            </button>
          ))}
        </div>

        <form onSubmit={handleSignIn} className="space-y-4">
          <div className="relative">
            <div className={cn('absolute left-4 top-1/2 -translate-y-1/2', dk ? 'text-white/30' : 'text-gray-400')}>
              {contact.includes('@') ? <Mail size={18} /> : <Phone size={18} />}
            </div>
            <input type="text" aria-label="Email or phone number" autoComplete="username" value={contact} onChange={e => setContact(e.target.value)}
              placeholder="Email or phone number" className={inp} />
          </div>
          {error && <p role="alert" className="text-red-400 text-sm text-center">{error}</p>}
          {role === 'rider' && <p className={cn('text-center text-xs', dk ? 'text-white/40' : 'text-gray-500')}>To accept rides, sign in with Google using your rider account email.</p>}
          {noAccount && (
            <Link to={`/auth/signup?role=${role}`} className="block w-full text-center bg-brand text-white py-3 rounded-full font-bold hover:bg-brand-dark transition">
              Sign Up to create an account
            </Link>
          )}
          <button type="submit" disabled={busy} className="w-full bg-brand text-white py-3.5 rounded-full font-bold hover:bg-brand-dark transition flex items-center justify-center gap-2 disabled:opacity-60">
            {busy ? 'Checking…' : 'Sign In'} <ArrowRight size={18} />
          </button>
          <div className="flex items-center gap-3">
            <div className={cn('flex-1 h-px', dk ? 'bg-white/10' : 'bg-gray-200')} />
            <span className={cn('text-xs', dk ? 'text-white/40' : 'text-gray-400')}>or</span>
            <div className={cn('flex-1 h-px', dk ? 'bg-white/10' : 'bg-gray-200')} />
          </div>
          <button type="button" disabled={busy} onClick={continueWithGoogle}
            className={cn('w-full py-3.5 rounded-full font-bold border transition flex items-center justify-center gap-2 disabled:opacity-60',
              dk ? 'border-white/10 text-white hover:bg-white/5' : 'border-gray-200 text-gray-800 hover:bg-gray-50')}>
            <span className="text-base font-black">G</span> Continue with Google
          </button>
          <p className={cn('text-center text-sm', dk ? 'text-white/40' : 'text-gray-500')}>
            Don&apos;t have an account? <Link to={`/auth/signup?role=${role}`} className="text-brand font-semibold">Sign Up</Link>
          </p>
          <Link to="/rider/signup" className="block text-center text-sm font-bold text-brand hover:underline">
            <Bike size={16} className="inline mr-1" /> Sign up as a rider
          </Link>
        </form>
      </motion.div>
    </div>
  );
}

export function SignupPage() {
  const dk = useThemeStore(s => s.theme === 'dark');
  const { loginDirect, signupDirect, signupRiderDirect, signupGoogleCustomer, signupGoogleRider, clearAppSession } = useAuthStore();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const roleParam = searchParams.get('role');
  const [role, setRole] = useState<'customer' | 'rider'>(roleParam === 'rider' ? 'rider' : 'customer');
  const [step, setStep] = useState<'method' | 'details'>('method');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [googleSignup, setGoogleSignup] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [form, setForm] = useState({ name: '', email: '', phone: '', vehicleType: 'motorcycle' as VehicleType, vehiclePlate: '' });
  const googleSetup = useRef<ReturnType<typeof finishGoogleSignIn> | null>(null);

  useEffect(() => {
    // Keep the intent until submission so a refresh can resume onboarding.
    // Reuse the in-flight check across React StrictMode's effect replay.
    const intent = sessionStorage.getItem(googleSignupKey);
    if (intent !== 'customer' && intent !== 'rider') return;
    setRole(intent);
    setBusy(true);
    googleSetup.current ??= finishGoogleSignIn(supabase, intent, loginDirect, clearAppSession);
    let active = true;
    void googleSetup.current.then(result => {
      if (!active) return;
      if (result.state === 'signed-in') {
        sessionStorage.removeItem(googleSignupKey);
        navigate(intent === 'rider' ? '/rider/dashboard' : '/', { replace: true });
      } else if (result.state === 'onboarding') {
        setForm(current => ({ ...current, email: result.email, name: current.name || result.name }));
        setGoogleSignup(true);
        setStep('details');
      } else {
        setError(NO_ACCOUNT_MESSAGE);
      }
    }).catch(err => {
      if (!active) return;
      sessionStorage.removeItem(googleSignupKey);
      setError(err instanceof Error ? err.message : 'Google sign-up is unavailable. Please try again.');
    }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setForm({ ...form, [e.target.name]: e.target.value });

  const continueWithEmail = async () => {
    if (!form.email || !form.email.includes('@')) {
      setError('Enter a valid email address to continue.');
      return;
    }
    setError('');
    setBusy(true);
    try {
      const { error: signOutError } = await supabase.auth.signOut({ scope: 'local' });
      if (signOutError) throw signOutError;
      sessionStorage.removeItem(googleSignupKey);
      setGoogleSignup(false);
      setStep('details');
    } catch {
      setError('Could not end the previous Google session. Please try again.');
    } finally { setBusy(false); }
  };

  const continueWithGoogle = async () => {
    setError('');
    setBusy(true);
    clearAppSession();
    sessionStorage.setItem(googleSignupKey, role);
    try {
      const { error: oauthError } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: `${window.location.origin}/auth/signup?role=${role}` },
      });
      if (oauthError) throw oauthError;
    } catch {
      sessionStorage.removeItem(googleSignupKey);
      setError('Google sign up is unavailable right now. Please use email.');
      setBusy(false);
    }
  };

  const useDifferentMethod = async () => {
    setError('');
    setBusy(true);
    try {
      if (googleSignup) {
        const { error: signOutError } = await supabase.auth.signOut({ scope: 'local' });
        if (signOutError) throw signOutError;
      }
      sessionStorage.removeItem(googleSignupKey);
      setGoogleSignup(false);
      setStep('method');
    } catch {
      setError('Could not end the previous Google session. Please try again.');
    } finally { setBusy(false); }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.name) {
      setError('Please enter your full name.');
      return;
    }
    if (!agreed) {
      setError('Please accept the Terms & Conditions and Privacy Policy to continue.');
      return;
    }
    setError('');
    setBusy(true);
    try {
      if (googleSignup) {
        const { data, error: userError } = await supabase.auth.getUser();
        if (userError || !data.user?.email || !data.user.email_confirmed_at ||
            data.user.email.trim().toLowerCase() !== form.email.trim().toLowerCase()) {
          throw new Error('Your Google account changed. Please start sign-up again.');
        }
      }
      if (role === 'rider') {
        const riderDetails = { name: form.name, phone: form.phone || undefined, vehicleType: form.vehicleType, vehiclePlate: form.vehiclePlate, nationalIdUrl: '', photoUrl: '' };
        if (googleSignup) await signupGoogleRider(riderDetails);
        else await signupRiderDirect({ ...riderDetails, email: form.email });
        sessionStorage.removeItem(googleSignupKey);
        navigate('/rider/verification');
      } else {
        const customerDetails = { name: form.name, phone: form.phone || undefined };
        if (googleSignup) await signupGoogleCustomer(customerDetails);
        else await signupDirect({ ...customerDetails, email: form.email, role: 'customer' });
        sessionStorage.removeItem(googleSignupKey);
        navigate('/book');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-up is temporarily unavailable. Please try again later.');
    } finally {
      setBusy(false);
    }
  };

  const inp = cn('w-full px-4 py-3 rounded-xl text-sm border transition', dk ? 'bg-surface-dark-3 border-white/10 text-white placeholder:text-white/30' : 'bg-gray-50 border-gray-200 text-gray-900 placeholder:text-gray-400');

  return (
    <div className="relative isolate pt-20 min-h-screen flex items-center justify-center overflow-hidden px-4 py-12">
      <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }}
        className={cn('relative z-10 w-full max-w-md p-8 rounded-2xl border', dk ? 'bg-surface-dark-2 border-white/5' : 'bg-white border-gray-200 shadow-xl')}>
        <div className="text-center mb-8">
          <img src="/images/logo.jpeg" alt="Delivery Boys logo" className="w-16 h-16 rounded-full mx-auto mb-4 object-cover" />
          <h1 className={cn('text-2xl font-extrabold', dk ? 'text-white' : 'text-gray-900')}>Create Account</h1>
          <p className={cn('text-sm mt-1', dk ? 'text-white/50' : 'text-gray-500')}>{step === 'method' ? 'Start with your email or Google' : 'Tell us a little more about you'}</p>
        </div>

        <div className={cn('flex rounded-full p-1 mb-6', dk ? 'bg-surface-dark-3' : 'bg-gray-100')}>
          {(['customer', 'rider'] as const).map(r => (
            <button key={r} type="button" disabled={busy || googleSignup} onClick={() => { setRole(r); setStep('method'); setError(''); }}
              className={cn('flex-1 py-2.5 rounded-full text-sm font-semibold transition capitalize flex items-center justify-center gap-2',
                role === r ? 'bg-brand text-white shadow' : dk ? 'text-white/50 hover:text-white' : 'text-gray-500 hover:text-gray-700')}>
              {r === 'rider' ? <Bike size={16} /> : <User size={16} />} {r}
            </button>
          ))}
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          {step === 'method' ? (
            <>
              <input name="email" aria-label="Email address" autoComplete="email" type="email" required value={form.email} onChange={handleChange} placeholder="Email address" className={inp} />
              {error && <p className="text-red-400 text-sm text-center">{error}</p>}
              <button type="button" disabled={busy} onClick={continueWithEmail} className="w-full bg-brand text-white py-3.5 rounded-full font-bold hover:bg-brand-dark transition flex items-center justify-center gap-2 disabled:opacity-60">
                Continue with Email <ArrowRight size={18} />
              </button>
              <div className="flex items-center gap-3 text-xs text-gray-400"><span className="h-px flex-1 bg-current opacity-20" /> OR <span className="h-px flex-1 bg-current opacity-20" /></div>
              <button type="button" disabled={busy} onClick={continueWithGoogle} className={cn('w-full py-3.5 rounded-full font-bold border transition flex items-center justify-center gap-2 disabled:opacity-60', dk ? 'border-white/10 text-white hover:bg-white/5' : 'border-gray-200 text-gray-700 hover:bg-gray-50')}>
                <span className="text-base font-black">G</span> Continue with Google
              </button>
              <p className={cn('text-center text-sm', dk ? 'text-white/40' : 'text-gray-500')}>
                Already have an account? <Link to={`/auth/login?role=${role}`} className="text-brand font-semibold">Sign In</Link>
              </p>
            </>
          ) : (
            <>
              {googleSignup && <p className={cn('text-center text-xs', dk ? 'text-white/45' : 'text-gray-500')}>Completing your Google {role} profile. To change roles, use a different sign-up method.</p>}
              <input name="name" aria-label="Full name" autoComplete="name" required value={form.name} onChange={handleChange} placeholder="Full Name" className={inp} />
              <input name="email" aria-label="Email address" autoComplete="email" type="email" required value={form.email} readOnly className={cn(inp, 'opacity-70')} />
              <input name="phone" aria-label="Phone number" autoComplete="tel" value={form.phone} onChange={handleChange} placeholder="Phone number (optional)" className={inp} />
              {role === 'rider' && (
                <>
                  <select name="vehicleType" value={form.vehicleType} onChange={handleChange} className={inp}>
                    <option value="motorcycle">Motorcycle</option><option value="car">Car</option><option value="van">Van</option><option value="truck">Truck</option>
                  </select>
                  <input name="vehiclePlate" required value={form.vehiclePlate} onChange={handleChange} placeholder="Vehicle plate number" className={inp} />
                  <p className={cn('rounded-xl border px-4 py-3 text-sm', dk ? 'border-white/10 text-white/55' : 'border-gray-200 text-gray-500')}>Document and photo verification happens after signup. You’ll be guided through camera capture and image quality checks next.</p>
                </>
              )}
              <label className={cn('flex items-start gap-2 text-xs leading-relaxed', dk ? 'text-white/55' : 'text-gray-500')}>
                <input type="checkbox" checked={agreed} onChange={e => setAgreed(e.target.checked)} className="mt-0.5 accent-brand" />
                <span>I agree to the <Link to={role === 'rider' ? '/terms/rider' : '/terms'} className="font-semibold text-brand">{role === 'rider' ? 'Rider Terms & Conditions' : 'Terms & Conditions'}</Link> and <Link to="/privacy" className="font-semibold text-brand">Privacy Policy</Link>.</span>
              </label>
              {error && <p className="text-red-400 text-sm text-center">{error}</p>}
              <button type="submit" disabled={busy} className="w-full bg-brand text-white py-3.5 rounded-full font-bold hover:bg-brand-dark transition flex items-center justify-center gap-2 disabled:opacity-60">
                {busy ? 'Creating account…' : role === 'rider' ? 'Continue as Rider' : 'Create Account'} <ArrowRight size={18} />
              </button>
              <button type="button" disabled={busy} onClick={useDifferentMethod} className={cn('w-full text-sm font-semibold', dk ? 'text-white/50' : 'text-gray-500')}>Use a different sign-up method</button>
            </>
          )}
        </form>
      </motion.div>
    </div>
  );
}

export function ManagerLoginPage() {
  const dk = useThemeStore(s => s.theme === 'dark');
  const { loginDirect, clearAppSession } = useAuthStore();
  const navigate = useNavigate();
  const [contact, setContact] = useState('admin@deliveryboys.gh');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (sessionStorage.getItem(googleManagerKey) !== '1') return;
    sessionStorage.removeItem(googleManagerKey);
    void (async () => {
      setBusy(true);
      try {
        const result = await finishGoogleSignIn(supabase, 'manager', loginDirect, clearAppSession);
        if (result.state === 'signed-in') navigate('/manager');
        else setError(NO_ACCOUNT_MESSAGE);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to check your account. Please try again.');
      } finally { setBusy(false); }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const continueWithGoogle = async () => {
    setError('');
    setBusy(true);
    sessionStorage.setItem(googleManagerKey, '1');
    try {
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

  // NOTE: OTP verification removed for now — will be re-added later.
  const handleSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!contact) {
      setError('Please enter your manager email or phone.');
      return;
    }
    setError('');
    setBusy(true);
    try {
      const { error: signOutError } = await supabase.auth.signOut({ scope: 'local' });
      if (signOutError) throw signOutError;
      const found = await loginDirect(contact, 'manager');
      if (!found) {
        setError(NO_ACCOUNT_MESSAGE);
        return;
      }
      navigate('/manager');
    } catch {
      setError('Unable to check your account. Please try again.');
    } finally {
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
          <p className={cn('text-sm mt-1', dk ? 'text-white/50' : 'text-gray-500')}>Authorized personnel only</p>
        </div>
        <form onSubmit={handleSignIn} className="space-y-4">
          <input type="text" value={contact} onChange={e => setContact(e.target.value)} placeholder="Manager email or phone" className={inp} />
          {error && <p className="text-red-400 text-sm text-center">{error}</p>}
          <button type="submit" disabled={busy} className="w-full bg-brand text-white py-3.5 rounded-full font-bold hover:bg-brand-dark transition disabled:opacity-60">{busy ? 'Checking…' : 'Sign In'}</button>
          <button type="button" disabled={busy} onClick={continueWithGoogle}
            className={cn('w-full py-3.5 rounded-full font-bold border transition disabled:opacity-60', dk ? 'border-white/10 text-white' : 'border-gray-200 text-gray-800')}>
            Continue with Google
          </button>
          <p className={cn('text-center text-xs', dk ? 'text-white/40' : 'text-gray-500')}>Use the manager Google account to approve or review riders.</p>
        </form>
      </motion.div>
    </div>
  );
}
