import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { motion, AnimatePresence, MotionConfig } from 'framer-motion';
import { useEffect, useState } from 'react';
import { useThemeStore } from './stores/themeStore';
import { useOrderStore } from './stores/orderStore';
import { noteAuthSessionChange, useAuthStore } from './stores/authStore';
import { requestNotifyPermission } from './lib/browserNotify';
import { subscribeToPush } from './lib/pushClient';
import { syncService } from './lib/syncService';
import { useDiscountStore } from './stores/discountStore';
import { useFuelPriceStore } from './stores/fuelPriceStore';
import Navbar from './components/Navbar';
import Footer from './components/Footer';
import ToastContainer from './components/Toast';
import CookieConsent from './components/CookieConsent';
import { DebugErrorBoundary } from './components/DebugBanner';
import { PageSkeleton } from './components/Skeleton';
import ManagerOnly from './components/ManagerOnly';
import Home from './pages/Home';
import Services from './pages/Services';
import Book from './pages/Book';
import Track from './pages/Track';
import About from './pages/About';
import Contact from './pages/Contact';
import { LoginPage, SignupPage, ManagerLoginPage } from './pages/Auth';
import { VerifiedLoginPage, VerifiedSignupPage } from './pages/VerifiedAuth';
import { RequestPasswordPage, SetPasswordPage, ConfirmEmailPage } from './pages/PasswordSetup';
import supabase from './lib/supabase';

// The development preview uses the same verified sign-in screens.
const VERIFIED_AUTH_PREVIEW = import.meta.env.DEV && import.meta.env.VITE_VERIFIED_AUTH_PREVIEW === 'true';
import RiderDashboard from './pages/RiderDashboard';
import ManagerDashboard from './pages/ManagerDashboard';
import Profile from './pages/Profile';
import MyOrders from './pages/MyOrders';
import VerificationPage from './pages/Verification';
import LegalPage from './pages/Legal';

function ScrollToTop() {
  const { pathname } = useLocation();
  useEffect(() => { window.scrollTo(0, 0); }, [pathname]);
  return null;
}

// Routes where the map is full-screen — hide Footer & WhatsApp FAB
const FULL_SCREEN_ROUTES = ['/book', '/track', '/rider/dashboard'];
const MINIMAL_ROUTES = ['/auth/login', '/auth/signup', '/auth/password', '/auth/set-password', '/auth/confirm', '/manager/login', '/manager', '/rider/signup', '/rider/verification'];

function CustomerOnly({ children }: { children: React.ReactNode }) {
  const user = useAuthStore(s => s.user);
  return user?.role === 'customer' ? <>{children}</> : <Navigate to="/auth/login?role=customer" replace />;
}

export function AppContent() {
  const theme = useThemeStore(s => s.theme);
  const location = useLocation();
  const { pathname } = location;
  const isFullScreen = FULL_SCREEN_ROUTES.includes(pathname);
  const user = useAuthStore(s => s.user);
  const usersLoaded = useAuthStore(s => s.usersLoaded);
  const [sessionReady, setSessionReady] = useState(false);
  const [authChecking, setAuthChecking] = useState(false);
  const canRenderSession = sessionReady && !authChecking;

  // ── Browser Notification permission: requested once, the first time
  //    a user is logged in. Graceful no-op if denied/unsupported. ────
  useEffect(() => {
    if (canRenderSession && user) requestNotifyPermission();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canRenderSession, user?.id]);

  // ── Web Push subscription: so order alerts arrive even with the site
  //    fully closed, not just while a tab is open (which is all the
  //    effect above covers). Additive — doesn't replace anything. ────
  useEffect(() => {
    if (canRenderSession && user) void subscribeToPush(user.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canRenderSession, user?.id]);

  // Revalidate a persisted session before rendering role-specific views. A
  // cached/demo customer (including the support address) is not proof that a
  // customer row still exists. Other cached data remains available as before.
  useEffect(() => {
    let active = true;
    void (async () => {
      await useAuthStore.getState().loadUsers();
      const current = useAuthStore.getState().user;
      if (current) {
        try {
          await useAuthStore.getState().refreshCurrentUser();
        } catch (err) {
          console.warn('[App] Could not refresh the saved account:', err);
          if (useAuthStore.getState().user?.id === current.id) useAuthStore.getState().clearAppSession();
        }
      }
      if (active) setSessionReady(true);
    })();
    void useFuelPriceStore.getState().load();
    void useDiscountStore.getState().load();
    return () => { active = false; };
  }, []);

  // A cached app role must also be rechecked when the underlying Auth session
  // changes in this tab or another one. Hide role-specific views while that
  // check runs; never call Auth inside the SDK's locked event callback.
  useEffect(() => {
    let active = true;
    let revision = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const { data: { subscription } } = supabase.auth.onAuthStateChange(event => {
      if (!active || event === 'INITIAL_SESSION') return;
      if (timer) clearTimeout(timer);
      const check = ++revision;
      const current = useAuthStore.getState().user;
      if (event === 'SIGNED_OUT') {
        if (current) useAuthStore.getState().clearAppSession();
        setAuthChecking(false);
        return;
      }
      if (!current) { setAuthChecking(false); return; }
      setAuthChecking(true);
      timer = setTimeout(() => {
        void useAuthStore.getState().refreshCurrentUser().catch(() => {
          if (useAuthStore.getState().user === current) useAuthStore.getState().clearAppSession();
        }).finally(() => { if (active && revision === check) setAuthChecking(false); });
      }, 0);
    });
    return () => { active = false; ++revision; if (timer) clearTimeout(timer); subscription.unsubscribe(); };
  }, []);

  // ── Re-sync on resume: Android suspends/kills the Realtime WebSocket
  //    whenever the tab/PWA is backgrounded or the phone sleeps, so a
  //    broadcast sent while closed (e.g. a cancellation, or a rider going
  //    online) is simply missed — there's no queue or replay. Re-fetching
  //    from the DB every time the tab becomes visible again means the UI
  //    is always correct within a moment of reopening, regardless of what
  //    the socket missed while backgrounded. mergeRemoteOrders only moves
  //    a status forward (cancelled always wins), so this can't undo a
  //    newer local change. ─────────────────────────────────────────────
  useEffect(() => {
    function handleVisibility() {
      if (document.visibilityState !== 'visible') return;
      void useOrderStore.getState().fetchOrders();
      void useAuthStore.getState().loadUsers();
      void useFuelPriceStore.getState().load();
      void useDiscountStore.getState().load();
      syncService.reconnectIfNeeded();
    }
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, []);

  // ── Periodic sweep: auto-cancel expired instant orders, start dispatch
  //    for scheduled orders coming due (~30 min before), and auto-cancel
  //    scheduled orders that missed their window. Runs app-wide so it
  //    works no matter which page is open. ─────────────────────────
  useEffect(() => {
    useOrderStore.getState().sweepExpiredOrders();
    const iv = setInterval(() => useOrderStore.getState().sweepExpiredOrders(), 15000);
    return () => clearInterval(iv);
  }, []);

  // ── Periodic rider refresh: the RIDER_PRESENCE broadcast covers instant
  //    updates while both devices are actively connected, but the socket
  //    dies in the background (see resume-sync above). Polling every 20s
  //    on top of that closes the gap while a device is foregrounded but
  //    the broadcast happened to be missed, without waiting for a full
  //    background/foreground cycle. ────────────────────────────────
  useEffect(() => {
    const iv = setInterval(() => void useAuthStore.getState().loadUsers(), 20000);
    return () => clearInterval(iv);
  }, []);

  // ── Live sync ──────────────────────────────────────────────────────
  // Opens both channels (Supabase Realtime broadcast for cross-device and
  // BroadcastChannel for cross-tab), then pulls recent orders from
  // Supabase and merges them in. Merging is an upsert by id, so local
  // optimistic state is never wiped; if the network is down the local
  // copy simply stands until the next event.
  //
  // init() is idempotent and intentionally NOT torn down on user change —
  // repeatedly tearing the socket down was what made the old subscription
  // flap between SUBSCRIBED and CLOSED.
  useEffect(() => {
    if (canRenderSession) syncService.init();
  }, [canRenderSession]);

  // Re-announce presence / re-pull orders whenever the signed-in user
  // changes, so a rider who just logged in is visible to customers.
  useEffect(() => {
    if (!canRenderSession || !user?.id) return;
    void useOrderStore.getState().fetchOrders();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canRenderSession, user?.id]);

  if (!usersLoaded || !canRenderSession) {
    return (
      <div className={theme === 'dark' ? 'theme-dark' : 'theme-light'}>
        <PageSkeleton />
      </div>
    );
  }

  return (
    <div className={theme === 'dark' ? 'theme-dark' : 'theme-light'}>
      <ScrollToTop />
      {!isFullScreen && <Navbar />}
      <main className="min-h-screen">
        {/* Route-level page transition: a short fade + slight upward
            slide on every screen change instead of an instant snap.
            Only opacity/transform are animated (GPU-friendly), and the
            duration is kept brief so it feels responsive rather than
            slow, which matters on mid-range phones and in the native
            app conversion where navigation should feel native. */}
        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={pathname}
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
          >
        <Routes location={location}>
          <Route path="/" element={<Home />} />
          <Route path="/services" element={<Services />} />
          <Route path="/book" element={<CustomerOnly><Book /></CustomerOnly>} />
          <Route path="/track" element={<CustomerOnly><Track /></CustomerOnly>} />
          <Route path="/about" element={<About />} />
          <Route path="/contact" element={<Contact />} />
          <Route path="/auth/login" element={VERIFIED_AUTH_PREVIEW ? <VerifiedLoginPage /> : <LoginPage />} />
          <Route path="/auth/signup" element={VERIFIED_AUTH_PREVIEW ? <VerifiedSignupPage /> : <SignupPage />} />
          <Route path="/auth/confirm" element={<ConfirmEmailPage />} />
          <Route path="/rider/signup" element={<Navigate to="/auth/signup?role=rider" replace />} />
          <Route path="/manager/login" element={VERIFIED_AUTH_PREVIEW ? <VerifiedLoginPage manager /> : <ManagerLoginPage />} />
          <Route path="/rider/dashboard" element={<RiderDashboard />} />
          <Route path="/manager" element={<ManagerOnly><ManagerDashboard /></ManagerOnly>} />
          <Route path="/profile" element={<Profile />} />
          <Route path="/my-orders" element={<CustomerOnly><MyOrders /></CustomerOnly>} />
          <Route path="/rider/verification" element={<VerificationPage />} />
          <Route path="/privacy" element={<LegalPage kind="privacy" />} />
          <Route path="/terms" element={<LegalPage kind="terms" />} />
          <Route path="/terms/rider" element={<LegalPage kind="riderTerms" />} />
          <Route path="/refunds" element={<LegalPage kind="refund" />} />
          <Route path="/cookies" element={<LegalPage kind="cookies" />} />
        </Routes>
          </motion.div>
        </AnimatePresence>
      </main>
      {!isFullScreen && !MINIMAL_ROUTES.some(route => pathname.startsWith(route)) && <Footer />}
      <ToastContainer />
      <CookieConsent />
    </div>
  );
}

// Recovery must not depend on profile loading or the currently signed-in app
// user. Keep these two routes outside AppContent's startup/session effects; the
// ordinary app revalidates its saved session when the user returns to it.
export function AppRoutes() {
  const { pathname } = useLocation();
  const theme = useThemeStore(s => s.theme);
  // Keep the revision observer alive across route changes, without restoring or
  // modifying the shared session while a recovery screen is open.
  useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if (event !== 'INITIAL_SESSION') noteAuthSessionChange(event, session);
    });
    return () => subscription.unsubscribe();
  }, []);
  const path = pathname.replace(/\/+$/, '');
  if (path === '/auth/password' || path === '/auth/set-password') {
    return <div className={theme === 'dark' ? 'theme-dark' : 'theme-light'}>
      <Routes>
        <Route path="/auth/password" element={<RequestPasswordPage />} />
        <Route path="/auth/set-password" element={<SetPasswordPage />} />
      </Routes>
    </div>;
  }
  return <AppContent />;
}

export default function App() {
  return (
    // reducedMotion="user" makes every motion.* component and
    // AnimatePresence transition in the app automatically respect the
    // OS-level "reduce motion" accessibility setting — transforms and
    // opacity fades are kept (so content still appears/disappears
    // correctly), but the animated motion itself is skipped for anyone
    // who has that preference turned on. This covers every page-
    // transition, panel-swap, and nav-screen animation added this
    // session in one place, rather than needing a per-component check.
    <MotionConfig reducedMotion="user">
      <BrowserRouter>
        <DebugErrorBoundary>
          <AppRoutes />
        </DebugErrorBoundary>
      </BrowserRouter>
    </MotionConfig>
  );
}
