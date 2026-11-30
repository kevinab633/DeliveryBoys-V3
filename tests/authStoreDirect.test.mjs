import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const memory = new Map();
globalThis.localStorage = {
  getItem: key => memory.get(key) ?? null,
  setItem: (key, value) => memory.set(key, value),
  removeItem: key => memory.delete(key),
};
globalThis.window = { localStorage: globalThis.localStorage };
const calls = [];
const api = {};
let session, identityMode, identityOverride;
const authUser = (email, method = 'password') => ({ id: `auth:${email}`, email, email_confirmed_at: '2026-01-01', method });
globalThis.fetch = async (url, options) => {
  assert.equal(url, '/api/password-signin');
  const credentials = JSON.parse(options.body); calls.push(['password', credentials]);
  return credentials.password === 'valid-password'
    ? { ok: true, status: 200, async json() { return { access_token: `access:${credentials.email}`, refresh_token: 'refresh' }; } }
    : { ok: false, status: 401, async json() { return { message: 'Email or password sign-in failed. Check your credentials and try again.' }; } };
};
const supabase = {
  auth: {
    async getUser() { calls.push(['getUser']); return { data: { user: session }, error: null }; },
    async signOut(options) { calls.push(['signOut', options]); session = null; return { error: null }; },
    async setSession(tokens) {
      session = authUser(tokens.access_token.slice('access:'.length));
      return { data: { user: session }, error: null };
    },
  },
  async rpc(name, params) {
    calls.push(['rpc', name, params]);
    if (name !== 'resolve_delivery_identity' || !session || session.method === 'link' || !['customer', 'rider'].includes(params.p_role)) {
      return { data: null, error: { code: '42501' } };
    }
    if (identityMode === 'missing') return { data: [], error: null };
    const row = identityOverride ?? { profile_id: params.p_role === 'rider' ? 'rider-1' : 'customer-1', auth_user_id: session.id, needs_onboarding: false };
    return { data: [row], error: null };
  },
};
const normalSetSession = supabase.auth.setSession;
const theme = { getState: () => ({ setTheme: value => calls.push(['theme', value]) }) };
globalThis.__directAuthTest = { api, theme, supabase };
const bundle = await build({
  entryPoints: ['src/stores/authStore.ts'], bundle: true, platform: 'node', format: 'esm', write: false,
  plugins: [{ name: 'auth-test-mocks', setup(builder) {
    builder.onResolve({ filter: /^(\.\.\/lib\/(usersApi|supabase)|\.\/themeStore)$/ }, args => ({ path: args.path, namespace: 'test-mock' }));
    builder.onLoad({ filter: /.*/, namespace: 'test-mock' }, args => ({ contents:
      args.path.endsWith('usersApi') ? 'export const usersApi = globalThis.__directAuthTest.api;'
        : args.path.endsWith('themeStore') ? 'export const useThemeStore = globalThis.__directAuthTest.theme;'
        : 'export default globalThis.__directAuthTest.supabase;', loader: 'js' }));
  } }],
});
const { useAuthStore, noteAuthSessionChange } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString('base64')}`);
const customer = (overrides = {}) => ({ id: 'customer-1', name: 'Current Name', email: 'customer@example.test', role: 'customer', createdAt: 1, verified: true, ...overrides });
const rider = (overrides = {}) => ({ id: 'rider-1', name: 'Rider Name', email: 'rider@example.test', role: 'rider', status: 'pending', availability: 'offline', vehicleType: 'car', vehiclePlate: 'ABC', totalDeliveries: 0, rating: 0, earnings: 0, createdAt: 1, verified: true, ...overrides });

beforeEach(() => {
  calls.length = 0; session = authUser('rider@example.test'); identityMode = 'present'; identityOverride = null;
  supabase.auth.setSession = normalSetSession;
  Object.assign(api, {
    fetchById: async id => { calls.push(['fetch', id]); return null; },
    fetchAll: async () => [],
    update: async (...args) => { calls.push(['update', ...args]); },
    upsert: async (...args) => { calls.push(['upsert', ...args]); },
    registerCustomer: async data => { calls.push(['registerCustomer', data]); return customer(data); },
    registerRider: async data => { calls.push(['registerRider', data]); return rider(data); },
    registerGoogleCustomer: async data => { calls.push(['registerGoogleCustomer', data]); return customer(data); },
    registerGoogleRider: async data => { calls.push(['registerGoogleRider', data]); return rider(data); },
    reviewRider: async (id, status) => { calls.push(['reviewRider', id, status]); return rider({ id, status }); },
    updateRiderVerification: async (...args) => { calls.push(['updateRiderVerification', ...args]); return rider({ status: 'pending', availability: 'offline' }); },
    setRiderAvailability: async (...args) => { calls.push(['availability', ...args]); return null; },
  });
  useAuthStore.setState({ user: null, allUsers: [], usersLoaded: true });
});

test('contact-only, phone and local OTP store entry points are absent', async () => {
  for (const name of ['loginDirect', 'login', 'verifyOTP', 'signup', 'signupRider', 'signupDirect', 'signupRiderDirect']) {
    assert.equal(useAuthStore.getState()[name], undefined);
  }
  session = null;
  await assert.rejects(useAuthStore.getState().openVerifiedProfile('rider'), /sign-in is required/);
  assert.equal(useAuthStore.getState().user, null);
  await assert.rejects(useAuthStore.getState().loginWithPassword('+233201234567', 'valid-password', 'rider'), /valid email/);
  await assert.rejects(useAuthStore.getState().loginWithPassword('rider@example.test', '', 'rider'), /password/);
  assert.ok(!calls.some(c => c[0] === 'password'));
});

test('email/password sign-in verifies Auth and the exact server-selected profile', async () => {
  api.fetchById = async id => { calls.push(['fetch', id]); return rider(); };
  await assert.rejects(useAuthStore.getState().loginWithPassword('rider@example.test', 'bad', 'rider'), /sign-in failed/);
  assert.equal(useAuthStore.getState().user, null); assert.equal(session, null);
  calls.length = 0;
  assert.equal(await useAuthStore.getState().loginWithPassword('  RIDER@example.test ', 'valid-password', 'rider'), true);
  assert.deepEqual(calls.find(c => c[0] === 'password'), ['password', { email: 'rider@example.test', password: 'valid-password' }]);
  assert.deepEqual(calls.find(c => c[0] === 'rpc'), ['rpc', 'resolve_delivery_identity', { p_role: 'rider' }]);
  assert.equal(useAuthStore.getState().user.id, 'rider-1');
  assert.equal(useAuthStore.getState().user.status, 'pending');
  assert.ok(!calls.some(c => ['upsert', 'update'].includes(c[0])));
  identityMode = 'missing';
  assert.equal(await useAuthStore.getState().loginWithPassword('rider@example.test', 'valid-password', 'rider'), false);
  assert.equal(useAuthStore.getState().user, null);
});

test('verified Google and password sessions open profiles; link-only and mismatched profiles do not', async () => {
  const pending = rider(); api.fetchById = async () => pending;
  session = authUser('rider@example.test', 'google');
  assert.equal(await useAuthStore.getState().openVerifiedProfile('rider', pending.id), true);
  session = authUser('rider@example.test', 'link');
  await assert.rejects(useAuthStore.getState().openVerifiedProfile('rider'), /needs review/);
  assert.equal(useAuthStore.getState().user, null);
  session = authUser('rider@example.test');
  identityOverride = { profile_id: 'other', auth_user_id: session.id, needs_onboarding: false };
  assert.equal(await useAuthStore.getState().openVerifiedProfile('rider', pending.id), false);
  identityOverride = { profile_id: pending.id, auth_user_id: 'different-auth', needs_onboarding: false };
  await assert.rejects(useAuthStore.getState().openVerifiedProfile('rider'), /could not be confirmed/);
  assert.equal(useAuthStore.getState().user, null);
});

test('new email profiles are installed only after a server-verified profile read', async () => {
  session = authUser('customer@example.test');
  api.fetchById = async () => customer({ name: 'New Customer' });
  await useAuthStore.getState().completeEmailCustomer({ name: 'New Customer', email: 'customer@example.test' });
  assert.equal(useAuthStore.getState().user.name, 'New Customer');
  assert.ok(calls.some(c => c[0] === 'rpc' && c[1] === 'resolve_delivery_identity'));
  identityMode = 'missing';
  await assert.rejects(useAuthStore.getState().completeEmailCustomer({ name: 'New Customer', email: 'customer@example.test' }), /could not be confirmed/);
  assert.equal(useAuthStore.getState().user, null);
});

test('pending riders cannot go online; approved availability requires a fresh confirmed conditional write', async () => {
  const pending = rider(); useAuthStore.setState({ user: pending, allUsers: [pending] });
  api.fetchById = async () => pending;
  assert.equal(await useAuthStore.getState().setRiderAvailability('online'), false);
  assert.equal(await useAuthStore.getState().setRiderAvailability('busy'), false);
  assert.ok(!calls.some(c => c[0] === 'availability'));
  const approved = rider({ status: 'approved' });
  api.fetchById = async () => approved;
  api.setRiderAvailability = async (id, availability) => { calls.push(['availability', id, availability]); return rider({ status: 'approved', availability }); };
  assert.equal(await useAuthStore.getState().setRiderAvailability('online'), true);
  assert.equal(useAuthStore.getState().user.availability, 'online');
  assert.deepEqual(calls.at(-1), ['availability', 'rider-1', 'online']);
});

test('a rejected conditional availability write refreshes the latest rider status', async () => {
  const approved = rider({ status: 'approved' });
  useAuthStore.setState({ user: approved, allUsers: [approved] });
  let reads = 0;
  api.fetchById = async () => ++reads === 1 ? approved : rider({ status: 'suspended' });
  api.setRiderAvailability = async () => null;
  assert.equal(await useAuthStore.getState().setRiderAvailability('online'), false);
  assert.equal(reads, 2); assert.equal(useAuthStore.getState().user.status, 'suspended');
});

test('profile editing preserves role and approval while still updating normal fields', () => {
  const pending = rider();
  useAuthStore.setState({ user: pending, allUsers: [pending] });
  useAuthStore.getState().updateProfile({ name: 'Edited Rider', role: 'manager', status: 'approved', id: 'other' });
  assert.equal(useAuthStore.getState().user.name, 'Edited Rider');
  assert.equal(useAuthStore.getState().user.id, 'rider-1');
  assert.equal(useAuthStore.getState().user.role, 'rider');
  assert.equal(useAuthStore.getState().user.status, 'pending');
  assert.deepEqual(calls, [['update', 'rider-1', { name: 'Edited Rider' }]]);
  useAuthStore.getState().addContact('phone', '+2332');
  assert.deepEqual(calls.at(-1), ['update', 'rider-1', { phone: '+2332' }]);
});

test('manager decisions update local approval only after the server confirms them', async () => {
  const manager = customer({ id: 'manager', role: 'manager' });
  const pending = rider();
  useAuthStore.setState({ user: manager, allUsers: [manager, pending] });
  let resolve;
  api.reviewRider = () => new Promise(r => { resolve = r; });
  const review = useAuthStore.getState().approveRider(pending.id);
  assert.equal(useAuthStore.getState().allUsers.find(u => u.id === pending.id).status, 'pending');
  resolve(rider({ status: 'approved' }));
  await review;
  assert.equal(useAuthStore.getState().allUsers.find(u => u.id === pending.id).status, 'approved');
  api.reviewRider = async () => { throw new Error('Manager session required'); };
  await assert.rejects(useAuthStore.getState().rejectRider(pending.id), /Manager session/);
  assert.equal(useAuthStore.getState().allUsers.find(u => u.id === pending.id).status, 'approved');
});

test('manager review uses the rendered evidence revision, not a later store refresh', async () => {
  const manager = customer({ id: 'manager', role: 'manager' });
  const latest = rider({ photoUrl: 'rider-profile-photo:v1:new' });
  useAuthStore.setState({ user: manager, allUsers: [manager, latest] });
  api.reviewRider = async (...args) => { calls.push(['reviewRider', ...args]); throw new Error('Refresh and review latest'); };
  await assert.rejects(useAuthStore.getState().approveRider(latest.id, { photoUrl: 'rider-profile-photo:v1:old' }), /Refresh/);
  assert.deepEqual(calls.at(-1), ['reviewRider', latest.id, 'approved', 'rider-profile-photo:v1:old']);
  assert.equal(useAuthStore.getState().allUsers.find(u => u.id === latest.id).status, 'pending');
});

test('a confirmed submission or review cannot report success into a replaced app session', async () => {
  const pending = rider();
  useAuthStore.setState({ user: pending, allUsers: [pending] });
  let resolve;
  api.updateRiderVerification = () => new Promise(r => { resolve = r; });
  const submission = useAuthStore.getState().updateRiderVerification({});
  useAuthStore.getState().logout();
  resolve(rider({ status: 'pending', availability: 'offline' }));
  await assert.rejects(submission, /submission was saved, but your session changed/);
  assert.equal(useAuthStore.getState().user, null);

  const manager = customer({ id: 'manager', role: 'manager' });
  useAuthStore.setState({ user: manager, allUsers: [manager, pending] });
  api.reviewRider = () => new Promise(r => { resolve = r; });
  const review = useAuthStore.getState().approveRider(pending.id);
  useAuthStore.getState().logout();
  resolve(rider({ status: 'approved' }));
  await assert.rejects(review, /review was saved, but your session changed/);
  assert.equal(useAuthStore.getState().user, null);
});

test('verification changes to pending/offline only after the server confirms and never caches proof', async () => {
  const rejected = rider({ status: 'rejected' });
  const files = { nationalId: { type: 'image/jpeg' }, selfie: { type: 'image/png' }, profileDataUrl: 'profile' };
  useAuthStore.setState({ user: rejected, allUsers: [rejected] });
  api.updateRiderVerification = async () => { throw new Error('schema unavailable'); };
  await assert.rejects(useAuthStore.getState().updateRiderVerification(files), /schema unavailable/);
  assert.equal(useAuthStore.getState().user.status, 'rejected');
  let resolve;
  api.updateRiderVerification = (...args) => { calls.push(['verification', ...args]); return new Promise(r => { resolve = r; }); };
  const submission = useAuthStore.getState().updateRiderVerification(files);
  assert.equal(useAuthStore.getState().user.status, 'rejected');
  resolve(rider({ status: 'pending', availability: 'offline', photoUrl: 'rider-profile-photo:v1:revision' }));
  await submission;
  assert.equal(useAuthStore.getState().user.status, 'pending');
  assert.equal(useAuthStore.getState().user.availability, 'offline');
  assert.equal(useAuthStore.getState().user.nationalIdUrl, undefined);
  assert.equal(useAuthStore.getState().user.selfieUrl, undefined);
  assert.deepEqual(calls.at(-1), ['verification', 'rider-1', files]);
  assert.ok(!JSON.stringify(useAuthStore.getState().user).includes('profileDataUrl'));
});


test('refresh rejects missing, wrong-session and role-changed saved profiles without undoing logout', async () => {
  const saved = rider(); useAuthStore.setState({ user: saved, allUsers: [saved] });
  api.fetchById = async () => null;
  assert.equal(await useAuthStore.getState().refreshCurrentUser(), null);
  assert.equal(useAuthStore.getState().user, null);
  useAuthStore.setState({ user: saved }); session = null;
  await assert.rejects(useAuthStore.getState().refreshCurrentUser(), /sign-in is required/);
  assert.equal(useAuthStore.getState().user, null);
  useAuthStore.setState({ user: saved }); session = authUser('rider@example.test', 'link');
  await assert.rejects(useAuthStore.getState().refreshCurrentUser(), /needs review/);
  assert.equal(useAuthStore.getState().user, null);
  useAuthStore.setState({ user: saved }); session = authUser('rider@example.test');
  api.fetchById = async () => rider({ role: 'manager' });
  assert.equal(await useAuthStore.getState().refreshCurrentUser(), null);
  assert.equal(useAuthStore.getState().user, null);
  let resolve;
  api.fetchById = () => new Promise(r => { resolve = r; });
  useAuthStore.setState({ user: saved });
  const refresh = useAuthStore.getState().refreshCurrentUser();
  while (!resolve) await new Promise(r => setImmediate(r));
  useAuthStore.getState().logout();
  resolve(saved);
  await assert.rejects(refresh, /sign-in changed|session changed/);
  assert.equal(useAuthStore.getState().user, null);
});

test('delivery flows cannot open a manager by contact or password', async () => {
  await assert.rejects(useAuthStore.getState().loginWithPassword('support.deliveryboysgh@gmail.com', 'valid-password', 'customer'), /manager sign-in/);
  await assert.rejects(useAuthStore.getState().openVerifiedProfile('manager'), /needs review/);
  assert.equal(useAuthStore.getState().user, null);
});


test('same-user Auth session changes invalidate an in-flight profile check even when no app user is installed', async () => {
  let finish;
  api.fetchById = () => new Promise(resolve => { finish = resolve; });
  const pending = useAuthStore.getState().openVerifiedProfile('rider');
  while (!finish) await new Promise(resolve => setImmediate(resolve));
  // A recovery/link session for the same Auth ID and email must not inherit
  // an identity RPC that was authorized by the previous password session.
  session = authUser('rider@example.test', 'link');
  noteAuthSessionChange();
  finish(rider());
  await assert.rejects(pending, /session changed/);
  assert.equal(useAuthStore.getState().user, null);
});

test('a password installation permits its own Auth event but not a session change while it is in flight', async () => {
  api.fetchById = async () => rider();
  supabase.auth.setSession = async tokens => {
    session = authUser('rider@example.test');
    noteAuthSessionChange('SIGNED_IN', { access_token: tokens.access_token });
    return { data: { user: session, session: { access_token: tokens.access_token } }, error: null };
  };
  assert.equal(await useAuthStore.getState().loginWithPassword('rider@example.test', 'valid-password', 'rider'), true);

  let start, finish;
  const started = new Promise(resolve => { start = resolve; });
  supabase.auth.setSession = async tokens => {
    start();
    await new Promise(resolve => { finish = resolve; });
    session = authUser('rider@example.test');
    noteAuthSessionChange('SIGNED_IN', { access_token: tokens.access_token });
    return { data: { user: session, session: { access_token: tokens.access_token } }, error: null };
  };
  const pending = useAuthStore.getState().loginWithPassword('rider@example.test', 'valid-password', 'rider');
  const rejected = assert.rejects(pending, /session changed/);
  await started;
  session = authUser('other@example.test');
  noteAuthSessionChange('SIGNED_IN', { access_token: 'newer-token' });
  finish();
  await rejected;
  assert.equal(useAuthStore.getState().user, null);
  // The underlying SDK may still finish writing the older Auth session; the
  // app refuses to attach its profile, rather than claiming atomic storage.
});

test('a failed older password attempt cannot sign out a newer Auth session', async () => {
  let finish;
  api.fetchById = () => new Promise(resolve => { finish = resolve; });
  const pending = useAuthStore.getState().loginWithPassword('rider@example.test', 'valid-password', 'rider');
  while (!finish) await new Promise(resolve => setImmediate(resolve));
  session = authUser('rider@example.test', 'link');
  noteAuthSessionChange();
  finish(rider());
  await assert.rejects(pending, /session changed/);
  assert.equal(session.method, 'link');
  assert.equal(useAuthStore.getState().user, null);
});
