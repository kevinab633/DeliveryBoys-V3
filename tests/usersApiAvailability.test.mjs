import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const calls = [];
let response = { data: null, error: null };
const query = {
  update: patch => { calls.push(['update', patch]); return query; },
  eq: (key, value) => { calls.push(['eq', key, value]); return query; },
  is: (key, value) => { calls.push(['is', key, value]); return query; },
  select: value => { calls.push(['select', value]); return query; },
  maybeSingle: async () => response,
};
globalThis.__usersApiClient = { from: table => { calls.push(['from', table]); return query; } };
const bundle = await build({
  entryPoints: ['src/lib/usersApi.ts'], bundle: true, platform: 'node', format: 'esm', write: false,
  plugins: [{ name: 'supabase-mock', setup(builder) {
    builder.onResolve({ filter: /^\.\/supabase$/ }, () => ({ path: 'supabase', namespace: 'mock' }));
    builder.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({ contents: 'export default globalThis.__usersApiClient;', loader: 'js' }));
  } }],
});
const { usersApi } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString('base64')}`);
const row = (status, availability) => ({ id: 'r', name: 'Rider', role: 'rider', status, availability, vehicle_type: 'car', created_at: '2025-01-01' });

test('online and busy writes are conditional on an approved rider row', async () => {
  for (const availability of ['online', 'busy']) {
    calls.length = 0; response = { data: row('approved', availability), error: null };
    assert.equal((await usersApi.setRiderAvailability('r', availability)).availability, availability);
    assert.ok(calls.some(c => c[0] === 'eq' && c[1] === 'id' && c[2] === 'r'));
    assert.ok(calls.some(c => c[0] === 'eq' && c[1] === 'role' && c[2] === 'rider'));
    assert.ok(calls.some(c => c[0] === 'eq' && c[1] === 'status' && c[2] === 'approved'));
  }
  calls.length = 0; response = { data: row('pending', 'offline'), error: null };
  assert.equal((await usersApi.setRiderAvailability('r', 'offline')).availability, 'offline');
  assert.ok(!calls.some(c => c[0] === 'eq' && c[1] === 'status'));
});

test('stale online values on non-approved rows are displayed offline, and write errors propagate', async () => {
  for (const status of ['pending', 'rejected', 'suspended', null]) {
    response = { data: row(status, 'online'), error: null };
    assert.equal((await usersApi.fetchById('r')).availability, 'offline');
  }
  response = { data: null, error: new Error('network failure') };
  await assert.rejects(usersApi.setRiderAvailability('r', 'online'), /network failure/);
});

test('manager reviews compare the observed photo/evidence revision, including legacy and null values', async () => {
  for (const [photo, method] of [[undefined, 'is'], ['', 'eq'], ['https://legacy.test/p.jpg', 'eq'], ['rider-profile-photo:v1:old', 'eq']]) {
    calls.length = 0; response = { data: { ...row('approved', 'offline'), photo_url: photo ?? null }, error: null };
    const saved = await usersApi.reviewRider('r', 'approved', photo);
    assert.equal(saved.status, 'approved');
    assert.ok(calls.some(c => c[0] === method && c[1] === 'photo_url' && c[2] === (photo ?? null)));
    if (photo === '') assert.equal(saved.photoUrl, '');
  }
  calls.length = 0; response = { data: null, error: null };
  await assert.rejects(usersApi.reviewRider('r', 'approved', 'rider-profile-photo:v1:stale'), /Refresh and review/);
});

test('a rejected rider is saved offline and returned only after a matching server decision', async () => {
  calls.length = 0; response = { data: row('rejected', 'offline'), error: null };
  const saved = await usersApi.reviewRider('r', 'rejected', undefined);
  assert.equal(saved.status, 'rejected');
  assert.equal(saved.availability, 'offline');
  const patch = calls.find(c => c[0] === 'update')[1];
  assert.equal(patch.status, 'rejected');
  assert.equal(patch.availability, 'offline');
  assert.ok(calls.some(c => c[0] === 'is' && c[1] === 'photo_url' && c[2] === null));
  response = { data: null, error: null };
  await assert.rejects(usersApi.reviewRider('r', 'rejected', undefined), /could not be confirmed/);
});
