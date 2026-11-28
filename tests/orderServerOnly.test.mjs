import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('the rider dashboard and broadcast path do not perform optimistic or direct acceptance writes', async () => {
  const dashboard = await readFile(new URL('../src/pages/RiderDashboard.tsx', import.meta.url), 'utf8');
  const store = await readFile(new URL('../src/stores/orderStore.ts', import.meta.url), 'utf8');
  const sync = await readFile(new URL('../src/lib/syncService.ts', import.meta.url), 'utf8');
  assert.match(dashboard, /ok = await acceptOrderSecure\(order\.id\)/);
  assert.doesNotMatch(dashboard, /acceptOrder\(order\.id/);
  assert.match(store, /return get\(\)\.acceptOrderSecure\(orderId\)/);
  assert.match(store, /await requestSecureOrderAcceptance\(supabase, orderId, current\.id\)/);
  const acceptanceBroadcast = sync.slice(sync.indexOf('broadcastOrderAccepted('), sync.indexOf('broadcastOrderStatus('));
  assert.doesNotMatch(acceptanceBroadcast, /updateOrderInDatabase|saveOrderToDatabase/);
  assert.match(sync, /updates\.status === 'accepted' \|\| updates\.riderId !== undefined/);
});
