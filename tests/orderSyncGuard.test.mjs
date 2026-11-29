import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const calls = [];
const client = {
  from(table) {
    calls.push(['from', table]);
    return {
      upsert: async row => { calls.push(['upsert', row]); return { error: null }; },
      update: patch => ({ eq: async (column, value) => { calls.push(['update', patch, column, value]); return { error: null }; } }),
    };
  },
};
globalThis.__orderSyncGuard = { client, store: { getState: () => ({}) } };
const bundle = await build({
  entryPoints: ['src/lib/syncService.ts'], bundle: true, platform: 'node', format: 'esm', write: false,
  plugins: [{ name: 'sync-mocks', setup(builder) {
    builder.onResolve({ filter: /^(\.\/supabase|\.\.\/stores\/(orderStore|authStore)|\.\/browserNotify)$/ }, args => ({ path: args.path, namespace: 'sync-mock' }));
    builder.onLoad({ filter: /.*/, namespace: 'sync-mock' }, args => ({
      contents: args.path.endsWith('supabase') ? 'export default globalThis.__orderSyncGuard.client;'
        : args.path.endsWith('browserNotify') ? 'export const fireBrowserNotification = () => {};'
        : args.path.endsWith('orderStore') ? 'export const useOrderStore = globalThis.__orderSyncGuard.store;'
        : 'export const useAuthStore = globalThis.__orderSyncGuard.store;', loader: 'js',
    }));
  } }],
});
const { syncService } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString('base64')}`);
const pending = () => ({
  id: 'order', customerId: 'customer', customerName: 'Customer', customerPhone: '',
  pickup: { lat: 5.6, lng: -0.2, address: 'A' }, dropoff: { lat: 5.7, lng: -0.2, address: 'B' },
  status: 'pending', vehicleType: 'motorcycle', packageDescription: 'Box', price: 25, distance: 1,
  orderType: 'instant', displayCode: 'DB-1', createdAt: Date.now(),
});
beforeEach(() => { calls.length = 0; });

test('creation retains its existing pending unassigned upsert', async () => {
  await syncService.saveOrderToDatabase(pending());
  assert.equal(calls[0][0], 'from');
  const row = calls[1][1];
  assert.equal(row.status, 'pending');
  assert.equal(row.rider_id, null);
  assert.equal(row.rider_name, null);
});

test('creation and generic update paths cannot persist a client-chosen assignment or accepted status', async () => {
  await syncService.saveOrderToDatabase({ ...pending(), status: 'accepted', riderId: 'rider', riderName: 'Rider' });
  await syncService.saveOrderToDatabase({ ...pending(), riderId: 'rider' });
  await syncService.saveOrderToDatabase({ ...pending(), riderName: 'Rider' });
  await syncService.saveOrderToDatabase({ ...pending(), status: 'picked_up' });
  syncService.broadcastNewOrder({ ...pending(), status: 'accepted', riderId: 'rider' });
  syncService.broadcastOrderStatus('order', 'accepted');
  await syncService.updateOrderInDatabase('order', { status: 'accepted' });
  await syncService.updateOrderInDatabase('order', { riderId: 'rider' });
  await syncService.updateOrderInDatabase('order', { riderName: 'Rider' });
  syncService.broadcastOrderAccepted('order', 'rider', 'Rider');
  assert.deepEqual(calls, []);
});

test('existing cancellation, pickup, transit and delivered paths still use direct lifecycle writes', async () => {
  syncService.broadcastOrderStatus('order', 'picked_up', 123);
  syncService.broadcastOrderStatus('order', 'in_transit', 124);
  syncService.broadcastOrderStatus('order', 'delivered', 125);
  syncService.broadcastOrderCancelled('order', 'cancelled_by_customer');
  const updates = calls.filter(call => call[0] === 'update');
  assert.deepEqual(updates.map(call => call[1].status), ['picked_up', 'in_transit', 'delivered', 'cancelled']);
  assert.equal(updates[3][1].cancel_reason, 'cancelled_by_customer');
  assert.ok(updates.every(call => !('rider_id' in call[1]) && !('rider_name' in call[1])));
});
