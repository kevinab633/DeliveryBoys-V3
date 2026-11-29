import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams, Link } from 'react-router-dom';
import { motion } from 'framer-motion';
import { Mail, LockKeyhole, User, ArrowRight, Bike } from 'lucide-react';
import { useAuthStore } from '../stores/authStore';
import { useThemeStore } from '../stores/themeStore';
import { cn } from '../lib/utils';
import { VehicleType } from '../lib/types';
import supabase from '../lib/supabase';
import { finishGoogleSignIn, GOOGLE_ONBOARDING_KEY, NO_ACCOUNT_MESSAGE } from '../lib/googleSignIn';
import { createEmailPasswordAuth, deliveryEmail, validateNewPassword } from '../lib/emailPasswordAuth';
import { resolvePasswordRegistrationUser } from '../lib/deliveryIdentity';

const googleLoginKey = 'db-oauth-login';
const googleSignupKey = GOOGLE_ONBOARDING_KEY;

export function LoginPage() {
  const dk = useThemeStore(s => s.theme === 'dark');
  const { loginWithPassword, openVerifiedProfile, clearAppSession } = useAuthStore();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const roleParam = searchParams.get('role');
  const [role, setRole] = useState<'customer' | 'rider'>(roleParam === 'rider' ? 'rider' : 'customer');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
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
        const result = await finishGoogleSignIn(supabase, requestedRole, openVerifiedProfile, clearAppSession);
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
    clearAppSession();
    try {
      const { error: signOutError } = await supabase.auth.signOut({ scope: 'local' });
      if (signOutError) throw signOutError;
      sessionStorage.setItem(googleLoginKey, role);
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

  const handleSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !password) {
      setError('Please enter your email and password.');
      return;
    }
    setError('');
    setNoAccount(false);
    setBusy(true);
    try {
      const found = await loginWithPassword(email, password, role);
      if (!found) {
        setNoAccount(true);
        setError('No profile for this role. Complete sign-up or contact support.');
        return;
      }
      navigate(role === 'rider' ? '/rider/dashboard' : '/');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sign in. Please try again.');
    } finally {
      setPassword('');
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
              <Mail size={18} />
            </div>
            <input type="email" aria-label="Email address" autoComplete="username" required value={email} onChange={e => setEmail(e.target.value)}
              placeholder="Email address" className={inp} />
          </div>
          <div className="relative">
            <div className={cn('absolute left-4 top-1/2 -translate-y-1/2', dk ? 'text-white/30' : 'text-gray-400')}><LockKeyhole size={18} /></div>
            <input type="password" aria-label="Password" autoComplete="current-password" required value={password} onChange={e => setPassword(e.target.value)}
              placeholder="Password" className={inp} />
          </div>
          {error && <p role="alert" className="text-red-400 text-sm text-center">{error}</p>}
          {noAccount && (
            <Link to={`/auth/signup?role=${role}&complete=1`} className="block w-full text-center bg-brand text-white py-3 rounded-full font-bold hover:bg-brand-dark transition">
              Complete sign-up
            </Link>
          )}
          <Link to={`/auth/password?role=${role}`} className="block text-center text-sm font-semibold text-brand">Set or reset password</Link>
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
          <p className={cn('text-center text-xs', dk ? 'text-white/40' : 'text-gray-500')}>Phone-only profiles need an email added by <Link className="text-brand" to="/contact">support</Link> before sign-in.</p>
        </form>
      </motion.div>
    </div>
  );
}

export function SignupPage() {
  const dk = useThemeStore(s => s.theme === 'dark');
  const { openVerifiedProfile, completeEmailCustomer, completeEmailRider, signupGoogleCustomer, signupGoogleRider, clearAppSession } = useAuthStore();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const roleParam = searchParams.get('role');
  const [role, setRole] = useState<'customer' | 'rider'>(roleParam === 'rider' ? 'rider' : 'customer');
  const [step, setStep] = useState<'method' | 'details' | 'sent'>('method');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [googleSignup, setGoogleSignup] = useState(false);
  const [emailCompletion, setEmailCompletion] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [form, setForm] = useState({ name: '', email: '', phone: '', password: '', confirmPassword: '', vehicleType: 'motorcycle' as VehicleType, vehiclePlate: '' });
  const googleSetup = useRef<ReturnType<typeof finishGoogleSignIn> | null>(null);
  const passwordSetup = useRef<ReturnType<typeof resolvePasswordRegistrationUser> | null>(null);

  useEffect(() => {
    // Keep the intent until submission so a refresh can resume onboarding.
    // Reuse the in-flight check across React StrictMode's effect replay.
    if (searchParams.get('complete') === '1') return;
    const intent = sessionStorage.getItem(googleSignupKey);
    if (intent !== 'customer' && intent !== 'rider') return;
    setRole(intent);
    setBusy(true);
    googleSetup.current ??= finishGoogleSignIn(supabase, intent, openVerifiedProfile, clearAppSession);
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

  useEffect(() => {
    if (searchParams.get('complete') !== '1') return;
    sessionStorage.removeItem(googleSignupKey);
    clearAppSession();
    let active = true;
    setBusy(true);
    passwordSetup.current ??= resolvePasswordRegistrationUser(supabase);
    void passwordSetup.current.then(account => {
      if (!active) return;
      const metadata = account.user_metadata ?? {};
      setForm(current => ({ ...current, email: account.email!,
        name: typeof metadata.full_name === 'string' ? metadata.full_name : '',
        phone: typeof metadata.contact_phone === 'string' ? metadata.contact_phone : '',
        vehicleType: ['motorcycle', 'car', 'van', 'truck'].includes(metadata.vehicle_type) ? metadata.vehicle_type as VehicleType : 'motorcycle',
        vehiclePlate: typeof metadata.vehicle_plate === 'string' ? metadata.vehicle_plate : '' }));
      setEmailCompletion(true);
      setStep('details');
    }).catch(err => { if (active) setError(err instanceof Error ? err.message : 'Your sign-in could not be checked. Please try again.'); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
    // A password-authenticated server RPC remains authoritative when submitted.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setForm({ ...form, [e.target.name]: e.target.value });

  const continueWithEmail = async () => {
    try { deliveryEmail(form.email); }
    catch (err) { setError(err instanceof Error ? err.message : 'Enter a valid email address.'); return; }
    setError('');
    setBusy(true);
    try {
      const { error: signOutError } = await supabase.auth.signOut({ scope: 'local' });
      if (signOutError) throw signOutError;
      sessionStorage.removeItem(googleSignupKey);
      clearAppSession();
      setGoogleSignup(false);
      setEmailCompletion(false);
      setStep('details');
    } catch {
      setError('Could not end the previous Google session. Please try again.');
    } finally { setBusy(false); }
  };

  const continueWithGoogle = async () => {
    setError('');
    setBusy(true);
    clearAppSession();
    try {
      const { error: signOutError } = await supabase.auth.signOut({ scope: 'local' });
      if (signOutError) throw signOutError;
      sessionStorage.setItem(googleSignupKey, role);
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
      setEmailCompletion(false);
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
      if (!googleSignup && !emailCompletion) {
        validateNewPassword(form.password);
        if (form.password !== form.confirmPassword) throw new Error('Passwords do not match.');
        await createEmailPasswordAuth(supabase).signUp(form.email, form.password,
          `${window.location.origin}/auth/confirm?role=${role}`, form.name,
          { role, phone: form.phone || undefined, vehicleType: form.vehicleType, vehiclePlate: form.vehiclePlate });
        setForm(current => ({ ...current, password: '', confirmPassword: '' }));
        setStep('sent');
      } else if (role === 'rider') {
        const riderDetails = { name: form.name, phone: form.phone || undefined, vehicleType: form.vehicleType, vehiclePlate: form.vehiclePlate, nationalIdUrl: '', photoUrl: '' };
        if (googleSignup) await signupGoogleRider(riderDetails);
        else await completeEmailRider({ ...riderDetails, email: form.email });
        sessionStorage.removeItem(googleSignupKey);
        navigate('/rider/verification');
      } else {
        const customerDetails = { name: form.name, phone: form.phone || undefined };
        if (googleSignup) await signupGoogleCustomer(customerDetails);
        else await completeEmailCustomer({ ...customerDetails, email: form.email });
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
          <p className={cn('text-sm mt-1', dk ? 'text-white/50' : 'text-gray-500')}>{step === 'method' ? 'Start with your email or Google' : step === 'sent' ? 'Check your email' : 'Tell us a little more about you'}</p>
        </div>

        <div className={cn('flex rounded-full p-1 mb-6', dk ? 'bg-surface-dark-3' : 'bg-gray-100')}>
          {(['customer', 'rider'] as const).map(r => (
            <button key={r} type="button" disabled={busy || googleSignup || emailCompletion || step === 'sent'} onClick={() => { setRole(r); setStep('method'); setError(''); }}
              className={cn('flex-1 py-2.5 rounded-full text-sm font-semibold transition capitalize flex items-center justify-center gap-2',
                role === r ? 'bg-brand text-white shadow' : dk ? 'text-white/50 hover:text-white' : 'text-gray-500 hover:text-gray-700')}>
              {r === 'rider' ? <Bike size={16} /> : <User size={16} />} {r}
            </button>
          ))}
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          {step === 'sent' ? (
            <>
              <p className={cn('text-center text-sm', dk ? 'text-white/70' : 'text-gray-700')}>If this is a new Auth account, open the confirmation link in this browser, then sign in with your email and password to complete your profile. If you already have an account, sign in or set a password instead.</p>
              <Link to={`/auth/login?role=${role}`} className="block text-center font-semibold text-brand">Go to sign in</Link>
            </>
          ) : step === 'method' ? (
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
              <input name="phone" aria-label="Phone number" autoComplete="tel" value={form.phone} onChange={handleChange} placeholder="Phone number (optional contact)" className={inp} />
              {!googleSignup && !emailCompletion && <>
                <input name="password" aria-label="New password" autoComplete="new-password" type="password" required minLength={8} value={form.password} onChange={handleChange} placeholder="Password (at least 8 characters)" className={inp} />
                <input name="confirmPassword" aria-label="Confirm password" autoComplete="new-password" type="password" required minLength={8} value={form.confirmPassword} onChange={handleChange} placeholder="Confirm password" className={inp} />
              </>}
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
                {busy ? 'Please wait…' : !googleSignup && !emailCompletion ? 'Send confirmation email' : role === 'rider' ? 'Continue as Rider' : 'Create Account'} <ArrowRight size={18} />
              </button>
              <button type="button" disabled={busy} onClick={useDifferentMethod} className={cn('w-full text-sm font-semibold', dk ? 'text-white/50' : 'text-gray-500')}>Use a different sign-up method</button>
            </>
          )}
        </form>
      </motion.div>
    </div>
  );
}

export { default as ManagerLoginPage } from './ManagerLogin';
