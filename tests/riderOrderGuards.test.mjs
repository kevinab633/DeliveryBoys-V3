import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const memory = new Map();
globalThis.localStorage = { getItem: k => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, v), removeItem: k => memory.delete(k) };
globalThis.window = { localStorage: globalThis.localStorage };
globalThis.fetch = async () => ({ ok: true }); // Prevent all network access in this test.
const calls = [];
let authState = { user: null, allUsers: [] };
let authUser = null;
let rpcResponse = { data: null, error: null };
globalThis.__orderGuardTest = {
  auth: { getState: () => authState },
  supabase: {
    auth: { getUser: async () => { calls.push(['getUser']); return { data: { user: authUser }, error: null }; } },
    rpc: async (...args) => { calls.push(['rpc', ...args]); return rpcResponse; },
  },
  sync: { broadcastOrderAccepted: (...args) => calls.push(['broadcast', ...args]) },
  notifications: { getState: () => ({ addNotification: () => {} }) },
};
const bundle = await build({
  entryPoints: ['src/stores/orderStore.ts'], bundle: true, platform: 'node', format: 'esm', write: false,
  plugins: [{ name: 'order-mocks', setup(builder) {
    builder.onResolve({ filter: /^(\.\/(authStore|notificationStore|supabase)|\.\.\/lib\/(supabase|syncService|browserNotify)|\.\.\/components\/Toast)$/ }, args => ({ path: args.path, namespace: 'test-mock' }));
    builder.onLoad({ filter: /.*/, namespace: 'test-mock' }, args => {
      const contents = args.path.endsWith('authStore') ? 'export const useAuthStore = globalThis.__orderGuardTest.auth;'
        : args.path.endsWith('notificationStore') ? 'export const useNotificationStore = globalThis.__orderGuardTest.notifications;'
        : args.path.endsWith('supabase') ? 'export default globalThis.__orderGuardTest.supabase;'
        : args.path.endsWith('syncService') ? 'export const syncService = globalThis.__orderGuardTest.sync; export const rowToOrder = x => x;'
        : args.path.endsWith('browserNotify') ? 'export const fireBrowserNotification = () => {};'
        : 'export const showToast = () => {};';
      return { contents, loader: 'js' };
    });
  } }],
});
const { useOrderStore } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString('base64')}`);
const rider = (status, overrides = {}) => ({ id: 'rider', role: 'rider', name: 'Real Rider', email: 'rider@example.test', status, availability: 'online', location: { lat: 5.6, lng: -0.2 }, ...overrides });
const order = () => ({ id: 'order', displayCode: 'DB-1', customerId: 'customer', status: 'pending', pickup: { lat: 5.6, lng: -0.2, address: 'A' }, dropoff: { lat: 5.7, lng: -0.2, address: 'B' } });

beforeEach(() => {
  calls.length = 0;
  authState = { user: null, allUsers: [] };
  authUser = { email: 'rider@example.test', email_confirmed_at: '2026-01-01' };
  rpcResponse = { data: { ...order(), rider_id: 'rider', riderName: 'Real Rider', status: 'accepted' }, error: null };
  useOrderStore.setState({ orders: [order()] });
});

test('pending, rejected, suspended, non-riders and mismatched rider IDs cannot accept through either entry point', async () => {
  for (const status of ['pending', 'rejected', 'suspended', undefined]) {
    authState = { user: rider(status), allUsers: [rider(status)] };
    assert.equal(await useOrderStore.getState().acceptOrder('order', 'rider', 'Imposter'), false);
    await assert.rejects(useOrderStore.getState().acceptOrderSecure('order'), /approval/);
  }
  authState = { user: { id: 'rider', role: 'customer' }, allUsers: [] };
  assert.equal(await useOrderStore.getState().acceptOrder('order', 'rider', 'Name'), false);
  authState = { user: rider('approved'), allUsers: [rider('approved')] };
  assert.equal(await useOrderStore.getState().acceptOrder('order', 'someone-else', 'Name'), false);
  assert.equal(useOrderStore.getState().orders[0].status, 'pending');
  assert.deepEqual(calls, []);
});

test('an approved online verified rider accepts through the RPC and only approved online riders are dispatched', async () => {
  const approved = rider('approved');
  authState = { user: approved, allUsers: [approved, rider('pending', { id: 'pending' }), rider('suspended', { id: 'suspended' })] };
  assert.deepEqual(useOrderStore.getState().getRankedRidersForOrder(order()).map(r => r.id), ['rider']);
  assert.equal(await useOrderStore.getState().acceptOrder('order', 'rider', 'Spoofed Name'), true);
  assert.equal(useOrderStore.getState().orders[0].status, 'accepted');
  assert.deepEqual(calls.slice(0, 3), [
    ['getUser'], ['rpc', 'accept_delivery_order', { p_order_id: 'order' }],
    ['broadcast', 'order', 'rider', 'Real Rider', undefined, undefined],
  ]);
});

test('the UI and notifications wait for a successful server response; failures never assign locally', async () => {
  authState = { user: rider('approved'), allUsers: [rider('approved')] };
  let resolve;
  rpcResponse = new Promise(r => { resolve = r; });
  const accepting = useOrderStore.getState().acceptOrderSecure('order');
  await Promise.resolve(); await Promise.resolve();
  assert.equal(useOrderStore.getState().orders[0].status, 'pending');
  assert.ok(!calls.some(c => c[0] === 'broadcast'));
  resolve({ data: null, error: { message: 'Order is no longer available' } });
  await assert.rejects(accepting, /no longer available/);
  assert.equal(useOrderStore.getState().orders[0].status, 'pending');
  assert.ok(!calls.some(c => c[0] === 'broadcast'));
});

test('a broadcast failure after server acceptance does not pretend the assignment failed', async () => {
  authState = { user: rider('approved'), allUsers: [rider('approved')] };
  const broadcast = globalThis.__orderGuardTest.sync.broadcastOrderAccepted;
  globalThis.__orderGuardTest.sync.broadcastOrderAccepted = () => { throw 'Broadcast offline'; };
  try {
    assert.equal(await useOrderStore.getState().acceptOrderSecure('order'), true);
    assert.equal(useOrderStore.getState().orders[0].status, 'accepted');
  } finally { globalThis.__orderGuardTest.sync.broadcastOrderAccepted = broadcast; }
});

test('offline or mismatched Auth sessions cannot send an acceptance RPC', async () => {
  authState = { user: rider('approved', { availability: 'offline' }), allUsers: [] };
  await assert.rejects(useOrderStore.getState().acceptOrderSecure('order'), /Go online/);
  authState = { user: rider('approved'), allUsers: [] };
  authUser = { email: 'someone-else@example.test', email_confirmed_at: '2026-01-01' };
  await assert.rejects(useOrderStore.getState().acceptOrderSecure('order'), /email and password or Google/);
  assert.ok(!calls.some(c => c[0] === 'rpc' || c[0] === 'broadcast'));
});

test('the generic status setter cannot optimistically accept or assign an order', () => {
  authState = { user: rider('approved'), allUsers: [rider('approved')] };
  useOrderStore.getState().updateOrderStatus('order', 'accepted');
  assert.equal(useOrderStore.getState().orders[0].status, 'pending');
  assert.equal(useOrderStore.getState().orders[0].riderId, undefined);
  assert.ok(!calls.some(c => c[0] === 'rpc' || c[0] === 'broadcast'));
});
