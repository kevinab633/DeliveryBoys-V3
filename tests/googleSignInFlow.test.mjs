import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { requestGoogleCustomerSignup, requestGoogleRiderSignup } from '../src/lib/directSignup.ts';

const memory = new Map();
globalThis.localStorage = { getItem: key => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value), removeItem: key => memory.delete(key) };
globalThis.window = { localStorage: globalThis.localStorage };
const calls = [];
let profiles = [];
let session = null;
let lookupError = null;
let rpcFailure = null;
const tracked = new Map();
const api = {
  async fetchById(id) {
    calls.push(['fetch', id]);
    if (lookupError) throw lookupError;
    return profiles.find(p => p.id === id) ?? null;
  },
  async update(...args) { calls.push(['update', ...args]); },
  async registerGoogleCustomer(data) {
    const row = await requestGoogleCustomerSignup(supabase, data);
    return profiles.find(p => p.id === row.id);
  },
  async registerGoogleRider(data) {
    const row = await requestGoogleRiderSignup(supabase, data);
    return profiles.find(p => p.id === row.id);
  },
};
const supabase = {
  auth: {
    async getUser() { calls.push(['getUser']); return { data: { user: session }, error: null }; },
    async signOut(options) { calls.push(['signOut', options]); session = null; return { error: null }; },
  },
  async rpc(name, parameters) {
    calls.push(['rpc', name, parameters]);
    if (rpcFailure) return { data: null, error: rpcFailure };
    if (!session?.email_confirmed_at || session.app_metadata?.provider !== 'google') return { data: null, error: { code: '42501' } };
    const role = name === 'resolve_delivery_identity' ? parameters.p_role : name.includes('rider') ? 'rider' : 'customer';
    let profile = profiles.find(p => p.role === role && p.email?.toLowerCase() === session.email.toLowerCase());
    if (name === 'resolve_delivery_identity') return { data: profile ? [{ profile_id: profile.id, auth_user_id: session.id, needs_onboarding: profile.onboardingComplete === false }] : [], error: null };
    if (name.startsWith('begin_google_')) {
      if (!profile && session.email.toLowerCase() === 'support.deliveryboysgh@gmail.com') return { data: null, error: { code: '42501' } };
      if (!profile) {
        profile = role === 'rider' ? pendingRider(session.email) : customer(session.email);
        profile = { ...profile, id: `new-${role}`, onboardingComplete: false };
        profiles.push(profile);
        tracked.set(role, session.id);
      }
      if (profile.onboardingComplete === false && tracked.get(role) !== session.id) return { data: null, error: { code: '42501' } };
      return { data: [{ profile_id: profile.id, needs_onboarding: profile.onboardingComplete === false }], error: null };
    }
    if (name.startsWith('complete_google_')) {
      if (!profile || tracked.get(role) !== session.id) return { data: null, error: { code: '42501' } };
      profile.name = parameters.p_name.trim();
      profile.phone = parameters.p_phone || undefined;
      if (role === 'rider') { profile.vehicleType = parameters.p_vehicle_type; profile.vehiclePlate = parameters.p_vehicle_plate; }
      profile.onboardingComplete = true;
      return { data: [{ id: profile.id, role, status: profile.status, availability: profile.availability, onboarding_completed: true }], error: null };
    }
    return { data: null, error: { code: 'PGRST202' } };
  },
};
const theme = selector => selector ? selector({ theme: 'light' }) : { theme: 'light' };
theme.getState = () => ({ setTheme: () => {} });
const orders = () => ({ orders: [], getPendingOrders: () => [], getOrdersByRider: () => [], fetchOrders: async () => {} });
orders.getState = () => orders();
globalThis.__googleFlow = { api, supabase, theme, orders };
const bundle = await build({
  stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import React from 'react';
    import { renderToStaticMarkup } from 'react-dom/server';
    import { MemoryRouter } from 'react-router-dom';
    import { finishGoogleSignIn } from './src/lib/googleSignIn';
    import { useAuthStore } from './src/stores/authStore';
    import RiderDashboard from './src/pages/RiderDashboard';
    export { useAuthStore };
    export const callback = role => finishGoogleSignIn(globalThis.__googleFlow.supabase, role,
      (requested, expected) => useAuthStore.getState().openVerifiedProfile(requested, expected),
      () => useAuthStore.getState().clearAppSession());
    export const renderRider = () => renderToStaticMarkup(React.createElement(MemoryRouter,
      {initialEntries: ['/rider/dashboard']}, React.createElement(RiderDashboard)));
  ` },
  bundle: true, platform: 'node', format: 'esm', write: false,
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(process.cwd() + '/package.json');" },
  plugins: [{ name: 'google-flow-mocks', setup(builder) {
    // SSR's Zustand snapshot is the initial state; read the real store's
    // current state when rendering the dashboard after the callback.
    builder.onResolve({ filter: /^\.\.\/stores\/authStore$/ }, args => args.importer.endsWith('RiderDashboard.tsx')
      ? { path: 'dashboard-auth', namespace: 'test-mock' } : undefined);
    builder.onResolve({ filter: /^(\.\.\/lib\/(usersApi|supabase|syncService)|\.\/themeStore|\.\.\/stores\/(themeStore|orderStore)|\.\.\/components\/(MapView|CommissionCard|Toast))$/ }, args => ({ path: args.path, namespace: 'test-mock' }));
    builder.onLoad({ filter: /.*/, namespace: 'test-mock' }, args => {
      const contents = args.path === 'dashboard-auth' ? 'export const useAuthStore = selector => selector ? selector(globalThis.__googleFlow.store.getState()) : globalThis.__googleFlow.store.getState(); useAuthStore.getState = () => globalThis.__googleFlow.store.getState();'
        : args.path.endsWith('usersApi') ? 'export const usersApi = globalThis.__googleFlow.api;'
        : args.path.endsWith('supabase') ? 'export default globalThis.__googleFlow.supabase;'
        : args.path.endsWith('themeStore') ? 'export const useThemeStore = globalThis.__googleFlow.theme;'
        : args.path.endsWith('orderStore') ? 'export const useOrderStore = globalThis.__googleFlow.orders;'
        : args.path.endsWith('syncService') ? 'export const syncService = {};'
        : args.path.endsWith('MapView') ? 'export default function MapView(){return null}; export const fetchTurnByTurnRoute = async () => null;'
        : args.path.endsWith('CommissionCard') ? 'export default function CommissionCard(){return null};'
        : 'export const showToast = () => {};';
      return { contents, loader: 'js' };
    });
  } }],
});
const { useAuthStore, callback, renderRider } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString('base64')}`);
globalThis.__googleFlow.store = useAuthStore;
const customer = (email, extra = {}) => ({ id: 'customer', role: 'customer', name: 'Customer Name', email, createdAt: 1, verified: true, ...extra });
const pendingRider = email => ({ id: 'rider', role: 'rider', name: 'Rider Name', email, createdAt: 1, verified: true, status: 'pending', availability: 'offline', vehicleType: 'car', vehiclePlate: 'GH-1', totalDeliveries: 0, rating: 0, earnings: 0 });
const google = email => ({ id: 'auth-user', email, email_confirmed_at: '2026-01-01T00:00:00Z', app_metadata: { provider: 'google' }, user_metadata: { full_name: 'Google Name' } });

beforeEach(() => {
  calls.length = 0; profiles = []; session = null; lookupError = null; rpcFailure = null; tracked.clear();
  useAuthStore.setState({ user: null, allUsers: [], usersLoaded: true, otpPending: null });
});

test('Google creates one incomplete customer on the server before onboarding and resumes it after a retry', async () => {
  session = google('new@example.test');
  useAuthStore.setState({ user: customer('stale@example.test') });
  const result = await callback('customer');
  assert.deepEqual(result, { state: 'onboarding', email: 'new@example.test', name: 'Google Name' });
  assert.equal(session.email, 'new@example.test'); assert.equal(useAuthStore.getState().user, null);
  assert.equal(profiles.length, 1); assert.equal(profiles[0].role, 'customer'); assert.equal(profiles[0].onboardingComplete, false);
  assert.deepEqual(calls, [['getUser'], ['rpc', 'begin_google_customer_onboarding', {}]]);
  assert.equal((await callback('customer')).state, 'onboarding');
  assert.equal(profiles.length, 1);
  await useAuthStore.getState().signupGoogleCustomer({ name: ' Ada ', phone: '+233' });
  assert.equal(profiles[0].onboardingComplete, true); assert.equal(useAuthStore.getState().user.id, 'new-customer');
  assert.ok(calls.some(call => JSON.stringify(call) === JSON.stringify(['rpc', 'complete_google_customer_onboarding', { p_name: ' Ada ', p_phone: '+233' }])));
  assert.equal((await callback('customer')).state, 'signed-in');
  assert.equal(useAuthStore.getState().user.name, 'Ada');
});

test('Google creates and completes a pending rider, then renders review without online controls', async () => {
  session = google('rider@example.test');
  assert.equal((await callback('rider')).state, 'onboarding');
  assert.equal(profiles[0].role, 'rider'); assert.equal(profiles[0].status, 'pending');
  assert.equal(profiles[0].availability, 'offline'); assert.equal(profiles[0].onboardingComplete, false);
  assert.equal(useAuthStore.getState().user, null);
  await useAuthStore.getState().signupGoogleRider({ name: 'Rider', phone: '', vehicleType: 'car', vehiclePlate: 'NEW', nationalIdUrl: '', photoUrl: '' });
  assert.equal(profiles[0].onboardingComplete, true); assert.equal(useAuthStore.getState().user.status, 'pending');
  assert.ok(calls.some(call => JSON.stringify(call) === JSON.stringify(['rpc', 'complete_google_rider_onboarding', { p_name: 'Rider', p_phone: null, p_vehicle_type: 'car', p_vehicle_plate: 'NEW', p_national_id_url: null, p_photo_url: null }])));
  const html = renderRider();
  assert.match(html, /Application under review/); assert.match(html, /Awaiting approval/); assert.doesNotMatch(html, />Go Online</);
});

test('Google with an existing customer opens that exact server-selected customer without creating another', async () => {
  session = google('ada@example.test'); profiles = [customer('ada@example.test')];
  assert.equal((await callback('customer')).state, 'signed-in');
  assert.equal(session.email, 'ada@example.test'); assert.equal(useAuthStore.getState().user.id, 'customer');
  assert.equal(profiles.length, 1);
  assert.deepEqual(calls, [['getUser'], ['rpc', 'begin_google_customer_onboarding', {}], ['getUser'], ['rpc', 'resolve_delivery_identity', { p_role: 'customer' }], ['getUser'], ['fetch', 'customer'], ['getUser']]);
});

test('Google with an existing pending rider keeps its session and shows the review dashboard', async () => {
  session = google('rider@example.test'); profiles = [pendingRider('rider@example.test')];
  assert.equal((await callback('rider')).state, 'signed-in');
  assert.equal(profiles.length, 1); assert.equal(useAuthStore.getState().user.status, 'pending');
  const html = renderRider();
  assert.match(html, /Application under review/); assert.match(html, /Awaiting approval/); assert.doesNotMatch(html, />Go Online</);
  assert.ok(!calls.some(c => c[0] === 'signOut'));
});

test('a profile for another role does not replace the requested role', async () => {
  session = google('two@example.test'); profiles = [customer('two@example.test')];
  assert.equal((await callback('rider')).state, 'onboarding');
  assert.deepEqual(profiles.map(p => p.role), ['customer', 'rider']);
  assert.equal(profiles[1].status, 'pending'); assert.equal(useAuthStore.getState().user, null);
});

test('support Google email without a customer row is signed out and never creates a customer or manager', async () => {
  const email = 'support.deliveryboysgh@gmail.com';
  session = google(email); profiles = [customer(email, { id: 'manager', role: 'manager', name: 'Owner' })];
  await assert.rejects(callback('customer'), /cannot be used for this role/);
  assert.equal(session, null); assert.equal(useAuthStore.getState().user, null);
  assert.deepEqual(profiles.map(p => p.role), ['manager']); assert.deepEqual(calls.at(-1), ['signOut', { scope: 'local' }]);
  const app = await readFile(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /user\?\.role === 'customer' \? <\>\{children\}/);
});

test('generic Google sign-in rejects manager use, unverified Google, lookup errors and failed creation', async () => {
  session = google('support.deliveryboysgh@gmail.com');
  await assert.rejects(callback('manager'), /verified manager sign-in/);
  assert.equal(session, null); assert.equal(profiles.length, 0); assert.ok(!calls.some(c => c[0] === 'rpc' || c[0] === 'lookup'));
  calls.length = 0; session = { ...google('no@example.test'), email_confirmed_at: null };
  await assert.rejects(callback('customer'), /did not complete/);
  assert.ok(!calls.some(c => c[0] === 'rpc')); assert.equal(session, null);
  calls.length = 0; session = google('failure@example.test'); profiles = [customer('failure@example.test')]; lookupError = new Error('Lookup offline');
  await assert.rejects(callback('customer'), /Lookup offline/);
  assert.equal(session, null); assert.equal(useAuthStore.getState().user, null);
  calls.length = 0; lookupError = null; profiles = []; session = google('retry@example.test'); rpcFailure = { code: 'PGRST202' };
  await assert.rejects(callback('customer'), /temporarily unavailable/);
  assert.equal(session, null); assert.equal(profiles.length, 0); assert.equal(useAuthStore.getState().user, null);
});

test('Google completion sends no role, email, id, or approval fields and verifies the server reply', async () => {
  const rpcCalls = [];
  const client = { rpc: async (name, parameters) => {
    rpcCalls.push([name, parameters]);
    return { data: [{ id: 'new', role: name.includes('rider') ? 'rider' : 'customer', status: 'pending', availability: 'offline', onboarding_completed: true }], error: null };
  } };
  await requestGoogleCustomerSignup(client, { name: 'Ada', phone: '+233', email: 'spoof@example.test', role: 'manager' });
  await requestGoogleRiderSignup(client, { name: 'Rider', phone: '', vehicleType: 'car', vehiclePlate: 'X', nationalIdUrl: '', photoUrl: '', email: 'spoof@example.test', status: 'approved' });
  assert.deepEqual(rpcCalls, [
    ['complete_google_customer_onboarding', { p_name: 'Ada', p_phone: '+233' }],
    ['complete_google_rider_onboarding', { p_name: 'Rider', p_phone: null, p_vehicle_type: 'car', p_vehicle_plate: 'X', p_national_id_url: null, p_photo_url: null }],
  ]);
  client.rpc = async () => ({ data: [{ id: 'new', role: 'customer', onboarding_completed: false }], error: null });
  await assert.rejects(requestGoogleCustomerSignup(client, { name: 'Ada' }), /could not be confirmed/);
  const auth = await readFile(new URL('../src/pages/Auth.tsx', import.meta.url), 'utf8');
  const preview = await readFile(new URL('../src/pages/VerifiedAuth.tsx', import.meta.url), 'utf8');
  assert.match(auth, /finishGoogleSignIn\(supabase, requestedRole, openVerifiedProfile, clearAppSession\)/);
  assert.match(auth, /if \(googleSignup\) await signupGoogleRider\(riderDetails\)/);
  assert.match(auth, /if \(googleSignup\) await signupGoogleCustomer\(customerDetails\)/);
  assert.match(preview, /<LoginPage \/>/);
  assert.match(preview, /<SignupPage \/>/);
});
