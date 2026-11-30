import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { User, RiderProfile, VehicleType } from '../lib/types';
import { createEmailPasswordAuth, deliveryEmail, type DeliveryRole } from '../lib/emailPasswordAuth';
import { resolveDeliveryIdentity } from '../lib/deliveryIdentity';
import { usersApi } from '../lib/usersApi';
import { isApprovedRider } from '../lib/riderAccess';
import { MANAGER_EMAIL, resolveManagerIdentity, signInManagerWithPassword } from '../lib/managerAuth';
import type { VerificationFiles } from '../lib/riderVerification';
import supabase from '../lib/supabase';
import { useThemeStore } from './themeStore';

interface AuthStore {
  user: User | RiderProfile | null;
  allUsers: (User | RiderProfile)[];
  usersLoaded: boolean;
  /** Fetches every account from Supabase and merges it into allUsers —
   *  call this once on app startup, same pattern as orderStore's init(). */
  loadUsers: () => Promise<void>;
  /** Re-read the signed-in row; a missing or role-changed row ends that session. */
  refreshCurrentUser: () => Promise<User | RiderProfile | null>;
  /** Only a server-verified email/password or Google identity can open a profile. */
  openVerifiedProfile: (role: DeliveryRole, expectedProfileId?: string) => Promise<boolean>;
  loginWithPassword: (email: string, password: string, role: DeliveryRole) => Promise<boolean>;
  /** Open only the server-confirmed support manager, never a contact lookup. */
  openManagerSession: () => Promise<void>;
  loginManagerWithPassword: (email: string, password: string) => Promise<void>;
  completeEmailCustomer: (data: { name: string; email: string; phone?: string }) => Promise<void>;
  completeEmailRider: (data: { name: string; email: string; phone?: string; vehicleType: VehicleType; vehiclePlate: string; nationalIdUrl: string; photoUrl: string }) => Promise<void>;
  signupGoogleCustomer: (data: { name: string; phone?: string }) => Promise<void>;
  signupGoogleRider: (data: { name: string; phone?: string; vehicleType: VehicleType; vehiclePlate: string; nationalIdUrl: string; photoUrl: string }) => Promise<void>;
  /** Clear an app session without ending the OAuth session being checked. */
  clearAppSession: () => void;
  logout: () => void;
  updateProfile: (data: Partial<User>) => void;
  updateRiderVerification: (files: VerificationFiles) => Promise<void>;
  addContact: (type: 'email' | 'phone', value: string) => void;
  // Manager actions
  approveRider: (riderId: string, reviewed?: { photoUrl?: string }) => Promise<void>;
  rejectRider: (riderId: string, reviewed?: { photoUrl?: string }) => Promise<void>;
  suspendRider: (riderId: string, reviewed?: { photoUrl?: string }) => Promise<void>;
  getRiders: () => RiderProfile[];
  getCustomers: () => User[];
  updateRiderLocation: (lat: number, lng: number) => void;
  persistRiderLocation: (lat: number, lng: number) => void;
  setRiderAvailability: (status: 'online' | 'offline' | 'busy') => Promise<boolean>;
  recordDelivery: (riderId: string, earnedAmount: number) => void;
  /** Rider reports they have paid the commission shown. */
  requestCommissionPayment: (amount: number) => void;
  /** Manager confirms the payment was received; owed resets to zero. */
  confirmCommissionPayment: (riderId: string) => void;
  // ── Remote sync handlers (called by syncService on incoming events) ──
  /** A rider on another device announced they are online. */
  applyRemoteRiderPresence: (rider: RiderProfile) => void;
  /** A rider's live GPS position arrived from their device. */
  applyRemoteRiderLocation: (riderId: string, lat: number, lng: number) => void;
}

const DEFAULT_MANAGER: User = {
  id: 'manager-001',
  name: 'Admin Manager',
  email: 'admin@deliveryboys.gh',
  phone: '+233544188778',
  role: 'manager',
  createdAt: Date.now(),
  verified: true,
};

const DEMO_RIDERS: RiderProfile[] = [
  { id: 'rider-001', name: 'Kwame Mensah', email: 'kwame@test.com', phone: '+233201234567', role: 'rider', vehicleType: 'motorcycle', vehiclePlate: 'GR-2345-21', status: 'approved', availability: 'online', location: { lat: 5.6037, lng: -0.1870 }, totalDeliveries: 234, rating: 4.8, earnings: 4520, createdAt: Date.now() - 86400000 * 30, verified: true, nationalIdUrl: '/images/logo.jpeg', photoUrl: '/images/logo.jpeg' },
  { id: 'rider-002', name: 'Ama Serwaa', email: 'ama@test.com', phone: '+233209876543', role: 'rider', vehicleType: 'motorcycle', vehiclePlate: 'GR-8901-22', status: 'approved', availability: 'online', location: { lat: 5.5560, lng: -0.1824 }, totalDeliveries: 178, rating: 4.9, earnings: 3890, createdAt: Date.now() - 86400000 * 20, verified: true, nationalIdUrl: '/images/logo.jpeg', photoUrl: '/images/logo.jpeg' },
  { id: 'rider-003', name: 'Kofi Asante', phone: '+233207654321', role: 'rider', vehicleType: 'car', vehiclePlate: 'GW-1234-23', status: 'approved', availability: 'offline', location: { lat: 5.6245, lng: -0.1674 }, totalDeliveries: 89, rating: 4.6, earnings: 2100, createdAt: Date.now() - 86400000 * 15, verified: true, nationalIdUrl: '/images/logo.jpeg', photoUrl: '/images/logo.jpeg' },
  { id: 'rider-004', name: 'Yaa Asantewaa', email: 'yaa@test.com', role: 'rider', vehicleType: 'van', vehiclePlate: 'GT-5678-23', status: 'pending', availability: 'offline', totalDeliveries: 0, rating: 0, earnings: 0, createdAt: Date.now() - 86400000, verified: true, nationalIdUrl: '/images/logo.jpeg', photoUrl: '/images/logo.jpeg' },
];

// Prevent an older async sign-in/refresh from reviving a replaced session.
let authGeneration = 0;
// Different Auth sessions can have the same user id and email (for example a
// password session replaced by a recovery link). Track Auth events separately
// from app-session generations, even while no app profile is installed.
let authSessionRevision = 0;
let lastAuthEvent: { event: string; accessToken: string | null } | null = null;
export function noteAuthSessionChange(event = '', session?: { access_token: string } | null) {
  authSessionRevision++;
  lastAuthEvent = { event, accessToken: session?.access_token || null };
}

// setSession may make a network request before saving. Permit its own single
// Auth event, but do not open a profile if another session event occurred
// while the installation was in flight.
function confirmPasswordInstall(generation: number, revision: number, accessToken: string) {
  const ownEvent = authSessionRevision === revision + 1 && lastAuthEvent?.accessToken === accessToken &&
    (lastAuthEvent.event === 'SIGNED_IN' || lastAuthEvent.event === 'TOKEN_REFRESHED');
  if (generation !== authGeneration || (authSessionRevision !== revision && !ownEvent)) {
    throw new Error('Your session changed. Please sign in again.');
  }
}

async function readDeliveryProfile(role: DeliveryRole, generation: number, sessionRevision: number, expectedProfileId?: string): Promise<User | RiderProfile | null> {
  const identity = await resolveDeliveryIdentity(supabase, role);
  if (generation !== authGeneration || sessionRevision !== authSessionRevision) throw new Error('Your session changed. Please sign in again.');
  if (!identity || (expectedProfileId && identity.profileId !== expectedProfileId)) return null;
  if (identity.needsOnboarding) throw new Error('Finish Google onboarding before signing in to this account.');
  const profile = await usersApi.fetchById(identity.profileId);
  const last = await supabase.auth.getUser();
  if (last.error || last.data.user?.id !== identity.authUserId || !last.data.user.email_confirmed_at ||
      last.data.user.email?.trim().toLowerCase() !== identity.email) throw new Error('Your sign-in changed. Please try again.');
  if (generation !== authGeneration || sessionRevision !== authSessionRevision) throw new Error('Your session changed. Please sign in again.');
  if (!profile || profile.id !== identity.profileId || profile.role !== role || profile.onboardingComplete === false ||
      profile.email?.trim().toLowerCase() !== identity.email) return null;
  return profile;
}

function saveDeliveryProfile(profile: User | RiderProfile, generation: number, sessionRevision: number) {
  if (generation !== authGeneration || sessionRevision !== authSessionRevision) throw new Error('Your session changed. Please sign in again.');
  useAuthStore.setState(s => ({ user: profile, allUsers: [...s.allUsers.filter(u => u.id !== profile.id), profile] }));
}

async function openManagerProfile(generation: number, sessionRevision: number) {
  const identity = await resolveManagerIdentity(supabase);
  const profile = await usersApi.fetchById(identity.appUserId);
  const last = await supabase.auth.getUser();
  if (last.error || last.data.user?.id !== identity.authUserId || !last.data.user.email_confirmed_at ||
      last.data.user.email?.trim().toLowerCase() !== MANAGER_EMAIL) throw new Error('Your sign-in changed. Please try again.');
  if (!profile || profile.role !== 'manager' || profile.onboardingComplete === false ||
      profile.email?.trim().toLowerCase() !== MANAGER_EMAIL) {
    throw new Error('Manager profile could not be confirmed. Ask an administrator to review it.');
  }
  if (authGeneration !== generation || sessionRevision !== authSessionRevision) throw new Error('Your session changed. Please sign in again.');
  useAuthStore.setState(s => ({
    user: profile, allUsers: [...s.allUsers.filter(u => u.id !== profile.id), profile],
  }));
}

async function managerSignInAttempt(passwordCredentials?: { email: string; password: string }) {
  // Reject the wrong address before ending an existing app/Auth session.
  if (passwordCredentials && passwordCredentials.email.trim().toLowerCase() !== MANAGER_EMAIL) {
    throw new Error(`Manager access requires a verified sign-in for ${MANAGER_EMAIL}.`);
  }
  if (passwordCredentials && !passwordCredentials.password) throw new Error('Enter your manager account password.');
  const generation = ++authGeneration;
  let attemptRevision = authSessionRevision;
  useAuthStore.setState({ user: null });
  try {
    if (passwordCredentials) {
      const { error } = await supabase.auth.signOut({ scope: 'local' });
      if (error) throw error;
      attemptRevision = authSessionRevision;
      if (authGeneration !== generation) throw new Error('Your session changed. Please sign in again.');
      await signInManagerWithPassword(supabase, passwordCredentials.email, passwordCredentials.password, () => {
        if (authGeneration !== generation || authSessionRevision !== attemptRevision) throw new Error('Your session changed. Please sign in again.');
      }, token => confirmPasswordInstall(generation, attemptRevision, token));
      attemptRevision = authSessionRevision;
    }
    if (authGeneration !== generation) throw new Error('Your session changed. Please sign in again.');
    await openManagerProfile(generation, attemptRevision);
  } catch (err) {
    // A failed or unauthorized manager attempt must not leave its Auth session
    // available for a later manager action. Do not clear a newer app session.
    if (authGeneration === generation) {
      useAuthStore.setState({ user: null });
      // A newer Auth session belongs to a different attempt; don't sign it out.
      if (attemptRevision === authSessionRevision) {
        try {
          const { error } = await supabase.auth.signOut({ scope: 'local' });
          if (error) throw error;
        } catch {
          throw new Error('Could not end the unsuccessful manager session. Please try again.');
        }
      }
    }
    throw err;
  }
}

async function saveRiderReview(riderId: string, decision: 'approved' | 'rejected' | 'suspended', snapshot?: { photoUrl?: string }) {
  const state = useAuthStore.getState();
  const manager = state.user;
  const generation = authGeneration;
  if (!manager || manager.role !== 'manager') throw new Error('Manager sign-in is required.');
  const reviewed = state.allUsers.find((user): user is RiderProfile => user.id === riderId && user.role === 'rider');
  if (!reviewed) throw new Error('Refresh the rider before saving a review.');
  // Use the revision captured by the rendered view, not a newer store value
  // that may have arrived between the click and this call.
  const saved = await usersApi.reviewRider(riderId, decision, snapshot ? snapshot.photoUrl : reviewed.photoUrl);
  if (authGeneration !== generation || useAuthStore.getState().user?.id !== manager.id) {
    throw new Error('The review was saved, but your session changed. Sign in and refresh the rider.');
  }
  useAuthStore.setState(s => ({ allUsers: [...s.allUsers.filter(u => u.id !== saved.id), saved] }));
}

export const useAuthStore = create<AuthStore>()(persist((set, get) => ({
  user: null,
  allUsers: [DEFAULT_MANAGER, ...DEMO_RIDERS],
  usersLoaded: false,

  // Merges real Supabase accounts into local state on startup. The demo
  // riders/manager seeded above stay as an offline fallback — merged, not
  // replaced, so the app still has riders to show if the DB is briefly
  // unreachable. Real DB rows win over demo data for the same id.
  loadUsers: async () => {
    const remoteUsers = await usersApi.fetchAll();
    if (remoteUsers.length === 0) {
      set({ usersLoaded: true });
      return;
    }
    set(s => {
      const remoteIds = new Set(remoteUsers.map(u => u.id));
      const keptLocal = s.allUsers.filter(u => !remoteIds.has(u.id));
      const mergedUsers = [...keptLocal, ...remoteUsers];
      // If the logged-in user's own record came back from the DB, refresh
      // it too, so a rider's stats/status reflect what's actually stored.
      const refreshedSelf = s.user ? remoteUsers.find(u => u.id === s.user!.id) : undefined;
      return {
        allUsers: mergedUsers,
        user: refreshedSelf ? (refreshedSelf.role === s.user?.role && refreshedSelf.onboardingComplete !== false ? refreshedSelf : null) : s.user,
        usersLoaded: true,
      };
    });
  },

  refreshCurrentUser: async () => {
    const current = get().user;
    const generation = authGeneration;
    const sessionRevision = authSessionRevision;
    if (!current) return null;
    let profile: User | RiderProfile | null;
    try {
      if (current.role === 'manager') {
        const identity = await resolveManagerIdentity(supabase);
        profile = identity.appUserId === current.id ? await usersApi.fetchById(current.id) : null;
        const last = await supabase.auth.getUser();
        if (last.error || last.data.user?.id !== identity.authUserId || !last.data.user.email_confirmed_at ||
            last.data.user.email?.trim().toLowerCase() !== MANAGER_EMAIL) throw new Error('Your sign-in changed.');
        if (profile && (profile.role !== 'manager' || profile.onboardingComplete === false ||
            profile.email?.trim().toLowerCase() !== MANAGER_EMAIL)) profile = null;
      } else {
        profile = await readDeliveryProfile(current.role, generation, sessionRevision, current.id);
      }
    } catch (err) {
      if (authGeneration === generation && get().user?.id === current.id && get().user?.role === current.role) set({ user: null });
      throw err;
    }
    // Do not resurrect a logged-out/replaced session after an async request.
    if (authGeneration !== generation || sessionRevision !== authSessionRevision || get().user?.id !== current.id) return null;
    if (!profile) {
      set({ user: null });
      return null;
    }
    set(s => ({ user: profile, allUsers: [...s.allUsers.filter(u => u.id !== profile!.id), profile!] }));
    return profile;
  },

  openVerifiedProfile: async (role, expectedProfileId) => {
    const generation = ++authGeneration;
    const sessionRevision = authSessionRevision;
    set({ user: null });
    const profile = await readDeliveryProfile(role, generation, sessionRevision, expectedProfileId);
    if (!profile) return false;
    saveDeliveryProfile(profile, generation, sessionRevision);
    return true;
  },

  loginWithPassword: async (email, password, role) => {
    const address = deliveryEmail(email);
    if (!password) throw new Error('Enter your password.');
    const generation = ++authGeneration;
    let attemptRevision = authSessionRevision;
    set({ user: null });
    try {
      const { error } = await supabase.auth.signOut({ scope: 'local' });
      if (error) throw error;
      attemptRevision = authSessionRevision;
      if (generation !== authGeneration) throw new Error('Your session changed. Please try again.');
      await createEmailPasswordAuth(supabase).signIn(address, password, () => {
        if (generation !== authGeneration || attemptRevision !== authSessionRevision) throw new Error('Your session changed. Please try again.');
      }, token => confirmPasswordInstall(generation, attemptRevision, token));
      attemptRevision = authSessionRevision;
      if (generation !== authGeneration) throw new Error('Your session changed. Please try again.');
      const profile = await readDeliveryProfile(role, generation, attemptRevision);
      // An authenticated account without this role may explicitly complete
      // sign-up; it does not have an application session in the meantime.
      if (!profile) return false;
      saveDeliveryProfile(profile, generation, attemptRevision);
      return true;
    } catch (err) {
      if (generation === authGeneration) {
        set({ user: null });
        if (attemptRevision === authSessionRevision) {
          const { error } = await supabase.auth.signOut({ scope: 'local' });
          if (error) throw new Error('Could not end the unsuccessful sign-in. Please try again.');
        }
      }
      throw err;
    }
  },

  openManagerSession: () => managerSignInAttempt(),
  loginManagerWithPassword: (email, password) => managerSignInAttempt({ email, password }),

  completeEmailCustomer: async (data) => {
    const generation = ++authGeneration;
    const sessionRevision = authSessionRevision;
    set({ user: null });
    const created = await usersApi.registerCustomer(data);
    if (generation !== authGeneration || sessionRevision !== authSessionRevision) throw new Error('Your session changed. Please sign in to your new account.');
    const profile = await readDeliveryProfile('customer', generation, sessionRevision, created.id);
    if (!profile) throw new Error('Your account profile could not be confirmed. Please sign in again.');
    saveDeliveryProfile(profile, generation, sessionRevision);
  },

  completeEmailRider: async (data) => {
    const generation = ++authGeneration;
    const sessionRevision = authSessionRevision;
    set({ user: null });
    const created = await usersApi.registerRider(data);
    if (generation !== authGeneration || sessionRevision !== authSessionRevision) throw new Error('Your session changed. Please sign in to your new account.');
    const profile = await readDeliveryProfile('rider', generation, sessionRevision, created.id);
    if (!profile) throw new Error('Your account profile could not be confirmed. Please sign in again.');
    saveDeliveryProfile(profile, generation, sessionRevision);
    useThemeStore.getState().setTheme('light');
  },

  signupGoogleCustomer: async (data) => {
    const generation = ++authGeneration;
    const sessionRevision = authSessionRevision;
    set({ user: null });
    const created = await usersApi.registerGoogleCustomer(data);
    if (generation !== authGeneration || sessionRevision !== authSessionRevision) throw new Error('Your session changed. Please sign in to your new account.');
    const profile = await readDeliveryProfile('customer', generation, sessionRevision, created.id);
    if (!profile) throw new Error('Your account profile could not be confirmed. Please sign in again.');
    saveDeliveryProfile(profile, generation, sessionRevision);
  },

  signupGoogleRider: async (data) => {
    const generation = ++authGeneration;
    const sessionRevision = authSessionRevision;
    set({ user: null });
    const created = await usersApi.registerGoogleRider(data);
    if (generation !== authGeneration || sessionRevision !== authSessionRevision) throw new Error('Your session changed. Please sign in to your new account.');
    const profile = await readDeliveryProfile('rider', generation, sessionRevision, created.id);
    if (!profile) throw new Error('Your account profile could not be confirmed. Please sign in again.');
    saveDeliveryProfile(profile, generation, sessionRevision);
    useThemeStore.getState().setTheme('light');
  },

  clearAppSession: () => {
    authGeneration++;
    set({ user: null });
  },

  logout: () => {
    get().clearAppSession();
    // End the verified Auth session too, so the next visit must sign in again.
    void supabase.auth.signOut();
  },

  updateProfile: (data) => set(s => {
    if (!s.user) return s;
    // Profile editing must not change identity, role, verification or rider
    // approval. The server draft must enforce this independently of the UI.
    const editable: Partial<User> = {};
    const patch: Record<string, unknown> = {};
    if ('name' in data) { editable.name = data.name; patch.name = data.name; }
    if ('email' in data) { editable.email = data.email; patch.email = data.email || null; }
    if ('phone' in data) { editable.phone = data.phone; patch.phone = data.phone || null; }
    if ('avatar' in data) editable.avatar = data.avatar;
    const updated = { ...s.user, ...editable };
    if (Object.keys(patch).length) void usersApi.update(updated.id, patch);
    return {
      user: updated,
      allUsers: s.allUsers.map(u => u.id === updated.id ? updated : u),
    };
  }),

  updateRiderVerification: async (files) => {
    const current = get().user;
    const generation = authGeneration;
    if (!current || current.role !== 'rider') throw new Error('Rider sign-in is required.');
    // Only the validated server submission may reset status to pending/offline;
    // never cache a document path or report success from an optimistic write.
    const saved = await usersApi.updateRiderVerification(current.id, files);
    if (authGeneration !== generation || get().user?.id !== current.id) {
      throw new Error('Your submission was saved, but your session changed. Sign in and refresh your rider status.');
    }
    set(s => ({ user: saved, allUsers: [...s.allUsers.filter(u => u.id !== saved.id), saved] }));
  },

  addContact: (type, value) => set(s => {
    if (!s.user) return s;
    const updated = { ...s.user, [type]: value };
    void usersApi.update(updated.id, { [type]: value });
    return {
      user: updated,
      allUsers: s.allUsers.map(u => u.id === updated.id ? updated : u),
    };
  }),

  approveRider: (riderId, reviewed) => saveRiderReview(riderId, 'approved', reviewed),
  rejectRider: (riderId, reviewed) => saveRiderReview(riderId, 'rejected', reviewed),
  suspendRider: (riderId, reviewed) => saveRiderReview(riderId, 'suspended', reviewed),

  // ── Remote sync handlers (invoked by syncService) ──────────────────
  applyRemoteRiderPresence: (remoteRider) => {
    if (!remoteRider || !remoteRider.id) return;
    set(s => {
      const exists = s.allUsers.some(u => u.id === remoteRider.id);
      return {
        allUsers: exists
          ? s.allUsers.map(u => (u.id === remoteRider.id ? { ...u, ...remoteRider } : u))
          : [...s.allUsers, remoteRider],
      };
    });
  },

  applyRemoteRiderLocation: (riderId, lat, lng) => {
    set(s => ({
      allUsers: s.allUsers.map(u =>
        u.id === riderId && u.role === 'rider'
          ? ({ ...u, location: { lat, lng } } as RiderProfile)
          : u,
      ),
    }));
  },

  getRiders: () => get().allUsers.filter((u): u is RiderProfile => u.role === 'rider'),

  getCustomers: () => get().allUsers.filter(u => u.role === 'customer'),

  // Local-only — updates the in-memory position immediately, with no
  // network write. This is what should drive the map/camera/arrow, since
  // it needs every real GPS tick, not throttled. Call persistLocation
  // (below) separately, on its own throttle, for the Supabase write.
  updateRiderLocation: (lat, lng) => {
    const s = get();
    if (!s.user || s.user.role !== 'rider') return;
    set(s2 => {
      if (!s2.user || s2.user.role !== 'rider') return s2;
      const updated = { ...s2.user, location: { lat, lng } } as RiderProfile;
      // Only rebuild allUsers when this rider's entry actually needs to
      // change within it — on the live nav screen this fires frequently
      // (even at the capped ~10/sec rate above), and remapping the
      // whole array every time is needless extra work on top of an
      // already-frequent update.
      const idx = s2.allUsers.findIndex(u => u.id === updated.id);
      const allUsers = idx === -1 ? s2.allUsers : [
        ...s2.allUsers.slice(0, idx),
        updated,
        ...s2.allUsers.slice(idx + 1),
      ];
      return { user: updated, allUsers };
    });
  },

  // Network write — call this on its own throttle (not every GPS tick),
  // since every call is a real Supabase write.
  persistRiderLocation: (lat, lng) => {
    const s = get();
    if (!s.user || s.user.role !== 'rider') return;
    void usersApi.update(s.user.id, { location: { lat, lng } });
  },

  setRiderAvailability: async (status) => {
    const current = get().user;
    if (!current || current.role !== 'rider') return false;

    // Going offline is always allowed locally, even during an outage.
    if (status === 'offline') {
      set(s => {
        if (s.user?.id !== current.id || s.user.role !== 'rider') return s;
        const updated = { ...s.user, availability: 'offline' as const } as RiderProfile;
        return { user: updated, allUsers: s.allUsers.map(u => u.id === updated.id ? updated : u) };
      });
    }
    try {
      if (status !== 'offline') {
        const fresh = await get().refreshCurrentUser();
        if (!fresh || fresh.id !== current.id || !isApprovedRider(fresh) || get().user?.id !== current.id) return false;
      }
      const saved = await usersApi.setRiderAvailability(current.id, status);
      if (!saved || (status !== 'offline' && !isApprovedRider(saved))) {
        if (get().user?.id === current.id) await get().refreshCurrentUser();
        return false;
      }
      set(s => s.user?.id === current.id && s.user.role === 'rider'
        ? { user: saved, allUsers: [...s.allUsers.filter(u => u.id !== saved.id), saved] }
        : s);
      return get().user?.id === current.id;
    } catch (err) {
      console.warn('[authStore] Could not save rider availability:', err);
      return false;
    }
  },

  // Records a completed delivery against a rider BY ID rather than the
  // currently logged-in user — the status change that completes an order
  // can be triggered from the rider's own session, but should still work
  // correctly if triggered elsewhere (e.g. a manager action) later on.
  // Now writes through to Supabase so the count/earnings persist across
  // devices, not just the browser that completed the delivery.
  requestCommissionPayment: (amount) => {
    const me = get().user;
    if (!me || me.role !== 'rider' || !(amount > 0)) return;
    const request = { amount, requestedAt: Date.now() };
    void usersApi.update(me.id, { commission_payment_request: request });
    set(st => ({
      user: { ...(st.user as RiderProfile), commissionPaymentRequest: request },
      allUsers: st.allUsers.map(u => u.id === me.id ? { ...u, commissionPaymentRequest: request } : u),
    }));
  },

  confirmCommissionPayment: (riderId) => {
    const rider = get().allUsers.find((u): u is RiderProfile => u.id === riderId && u.role === 'rider');
    const request = rider?.commissionPaymentRequest;
    if (!rider || !request) return;
    // Settle up to the moment the rider reported paying; later deliveries stay owed.
    const settledAt = request.requestedAt;
    void usersApi.update(riderId, {
      commission_settled_at: new Date(settledAt).toISOString(),
      commission_payment_request: null,
    });
    set(st => ({
      allUsers: st.allUsers.map(u => u.id === riderId && u.role === 'rider'
        ? { ...u, commissionSettledAt: settledAt, commissionPaymentRequest: undefined } : u),
      user: st.user?.id === riderId && st.user.role === 'rider'
        ? { ...st.user, commissionSettledAt: settledAt, commissionPaymentRequest: undefined } : st.user,
    }));
  },

  recordDelivery: (riderId, earnedAmount) => {
    const rider = get().allUsers.find(u => u.id === riderId && u.role === 'rider') as RiderProfile | undefined;
    if (!rider) return;
    const newTotalDeliveries = (rider.totalDeliveries || 0) + 1;
    const newEarnings = (rider.earnings || 0) + earnedAmount;
    void usersApi.update(riderId, { total_deliveries: newTotalDeliveries, earnings: newEarnings });
    set(s => {
      const current = s.allUsers.find(u => u.id === riderId && u.role === 'rider') as RiderProfile | undefined;
      if (!current) return s;
      const updated: RiderProfile = { ...current, totalDeliveries: newTotalDeliveries, earnings: newEarnings };
      return {
        allUsers: s.allUsers.map(u => u.id === riderId ? updated : u),
        user: s.user && s.user.id === riderId ? updated : s.user,
      };
    });
  },
}), { name: 'db-auth' }));
