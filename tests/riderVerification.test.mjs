import test from 'node:test';
import assert from 'node:assert/strict';
import { getRiderEvidence, getRiderProfilePhoto, makeProfilePhoto, PROFILE_PHOTO_PREFIX, submitRiderVerification } from '../src/lib/riderVerification.ts';

const authId = '22222222-2222-4222-8222-222222222222';
const batch = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const profile = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]).toString('base64')}`;
const files = () => ({
  nationalId: new File(['a'], 'id.jpg', { type: 'image/jpeg' }),
  selfie: new File(['b'], 'selfie.png', { type: 'image/png' }),
  profileDataUrl: profile,
});
function mock() {
  const calls = [];
  const responses = [];
  const bucket = {
    async upload(...args) { calls.push(['upload', ...args]); return { error: null }; },
    async createSignedUrl(path, seconds) { calls.push(['signed', path, seconds]); return { data: { signedUrl: `https://private.test/${path}?token=short` }, error: null }; },
  };
  const client = {
    storage: { from(name) { calls.push(['bucket', name]); return bucket; } },
    async rpc(name, params) {
      calls.push(['rpc', name, params]);
      if (name === 'prepare_rider_verification') return { data: authId, error: null };
      if (name === 'submit_rider_verification') return responses.shift() ?? { data: [{ id: 'rider-1', role: 'rider', status: 'pending', availability: 'offline' }], error: null };
      if (name === 'rider_verification_documents') return { data: [{ national_id_path: `${authId}/${batch}/national-id.jpg`, selfie_path: `${authId}/${batch}/selfie.png` }], error: null };
      if (name === 'rider_public_profile_photo') return { data: profile, error: null };
      throw new Error(`Unexpected RPC ${name}`);
    },
  };
  return { client, calls, bucket, responses };
}

test('verified preflight precedes non-upsert private uploads and server-confirmed pending status', async () => {
  const { client, calls } = mock();
  const selected = files();
  const saved = await submitRiderVerification(client, 'rider-1', selected, () => batch);
  assert.equal(saved.status, 'pending'); assert.equal(saved.availability, 'offline');
  assert.deepEqual(calls[0], ['rpc', 'prepare_rider_verification', { p_expected_rider_id: 'rider-1' }]);
  assert.deepEqual(calls[1], ['bucket', 'rider-verification']);
  assert.equal(calls[2][1], `${authId}/${batch}/national-id.jpg`);
  assert.equal(calls[3][1], `${authId}/${batch}/selfie.png`);
  assert.equal(calls[2][3].upsert, false); assert.equal(calls[3][3].upsert, false);
  assert.deepEqual(calls[4], ['rpc', 'submit_rider_verification', {
    p_expected_rider_id: 'rider-1', p_national_id_path: calls[2][1], p_selfie_path: calls[3][1], p_profile_data_url: profile,
  }]);
  assert.ok(!calls.some(call => call[0] === 'publicUrl' || call[0] === 'update'));
});

test('preflight and upload failures fail closed without a status write', async () => {
  const first = mock();
  first.client.rpc = async () => ({ data: null, error: { code: '42501' } });
  await assert.rejects(submitRiderVerification(first.client, 'rider-1', files(), () => batch), /verified sign-in/);
  assert.deepEqual(first.calls, []);
  first.client.rpc = async () => ({ data: null, error: { code: 'PGRST202' } });
  await assert.rejects(submitRiderVerification(first.client, 'rider-1', files(), () => batch), /Verification is unavailable/);
  const second = mock();
  let count = 0;
  second.bucket.upload = async () => ({ error: ++count === 2 ? new Error('failed') : null });
  await assert.rejects(submitRiderVerification(second.client, 'rider-1', files(), () => batch), /private upload failed/);
  assert.ok(!second.calls.some(call => call[1] === 'submit_rider_verification'));
  const invalid = mock();
  await assert.rejects(submitRiderVerification(invalid.client, 'rider-1', { ...files(), selfie: new File(['x'], 'x.svg', { type: 'image/svg+xml' }) }, () => batch), /JPEG/);
  assert.deepEqual(invalid.calls, []);
});

test('lost submit responses are retried with the same paths; no approved or mismatched row is accepted', async () => {
  const first = mock();
  first.responses.push({ data: null, error: { code: '', message: 'connection dropped' } });
  await submitRiderVerification(first.client, 'rider-1', files(), () => batch);
  const requests = first.calls.filter(call => call[1] === 'submit_rider_verification');
  assert.equal(requests.length, 2); assert.deepEqual(requests[0], requests[1]);
  assert.equal(first.calls.filter(call => call[0] === 'upload').length, 2);
  const rejected = mock();
  rejected.responses.push({ data: null, error: { code: '22023' } });
  await assert.rejects(submitRiderVerification(rejected.client, 'rider-1', files(), () => batch), /newly captured/);
  assert.equal(rejected.calls.filter(call => call[1] === 'submit_rider_verification').length, 1);
  for (const bad of [{ id: 'rider-1', role: 'rider', status: 'approved', availability: 'online' }, { id: 'other', role: 'rider', status: 'pending', availability: 'offline' }]) {
    const api = mock(); api.responses.push({ data: [bad], error: null });
    await assert.rejects(submitRiderVerification(api.client, 'rider-1', files(), () => batch), /could not be confirmed/);
  }
});

test('manager evidence uses only short-lived signed URLs and never falls back to public URLs', async () => {
  const { client, calls } = mock();
  const evidence = await getRiderEvidence(client, 'rider-1');
  assert.match(evidence.nationalId, /token=short/); assert.match(evidence.selfie, /token=short/);
  assert.deepEqual(calls.filter(call => call[0] === 'signed').map(call => call[2]), [300, 300]);
  const denied = mock();
  denied.client.rpc = async () => ({ data: null, error: new Error('forbidden') });
  await assert.rejects(getRiderEvidence(denied.client, 'rider-1'), /forbidden/);
  assert.ok(!denied.calls.some(call => call[0] === 'signed'));
  const none = mock(); none.client.rpc = async () => ({ data: [], error: null });
  assert.equal(await getRiderEvidence(none.client, 'rider-1'), null);
});

test('only profile photo markers use the public photo RPC; legacy external photo URLs still display', async () => {
  const { client, calls } = mock();
  assert.equal(await getRiderProfilePhoto(client, 'rider-1', 'https://images.test/legacy.jpg'), 'https://images.test/legacy.jpg');
  assert.deepEqual(calls, []);
  assert.equal(await getRiderProfilePhoto(client, 'rider-1', `${PROFILE_PHOTO_PREFIX}${batch}`), profile);
  assert.deepEqual(calls, [['rpc', 'rider_public_profile_photo', { p_rider_id: 'rider-1' }]]);
  client.rpc = async () => ({ data: 'https://private.test/secret', error: null });
  assert.equal(await getRiderProfilePhoto(client, 'rider-1', `${PROFILE_PHOTO_PREFIX}${batch}`), undefined);
});

test('customer profile photo is resized to a capped JPEG and bitmap resources are closed', async () => {
  const previousDocument = globalThis.document;
  const previousBitmap = globalThis.createImageBitmap;
  const sizes = [];
  let closed = 0;
  globalThis.createImageBitmap = async () => ({ width: 2000, height: 1000, close() { closed++; } });
  globalThis.document = { createElement() { return {
    width: 0, height: 0,
    getContext() { return { drawImage: (_image, _x, _y, width, height) => sizes.push([width, height]) }; },
    toDataURL: () => profile,
  }; } };
  try {
    assert.equal(await makeProfilePhoto(files().nationalId), profile);
    assert.deepEqual(sizes, [[512, 256]]); assert.equal(closed, 1);
  } finally {
    globalThis.document = previousDocument;
    globalThis.createImageBitmap = previousBitmap;
  }
});

test('secure batch IDs use random UUID or a getRandomValues fallback and fail without secure randomness', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  try {
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { randomUUID: () => batch } });
    const native = mock();
    await submitRiderVerification(native.client, 'rider-1', files());
    assert.equal(native.calls.find(call => call[0] === 'upload')[1], `${authId}/${batch}/national-id.jpg`);
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { getRandomValues(bytes) { bytes.fill(0xab); return bytes; } } });
    const fallback = mock();
    await submitRiderVerification(fallback.client, 'rider-1', files());
    assert.equal(fallback.calls.find(call => call[0] === 'upload')[1], `${authId}/abababab-abab-4bab-abab-abababababab/national-id.jpg`);
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: {} });
    const unavailable = mock();
    await assert.rejects(submitRiderVerification(unavailable.client, 'rider-1', files()), /Secure uploads are not available/);
    assert.equal(unavailable.calls.filter(call => call[0] === 'upload').length, 0);
  } finally {
    if (original) Object.defineProperty(globalThis, 'crypto', original);
    else delete globalThis.crypto;
  }
});

test('profile JPEG limit uses decoded byte count, including base64 padding', async () => {
  const previousDocument = globalThis.document;
  const previousBitmap = globalThis.createImageBitmap;
  const oversized = `data:image/jpeg;base64,${Buffer.alloc(256 * 1024 + 1).toString('base64')}`;
  const exact = `data:image/jpeg;base64,${Buffer.alloc(256 * 1024).toString('base64')}`;
  const qualities = [];
  globalThis.createImageBitmap = async () => ({ width: 1000, height: 1000, close() {} });
  globalThis.document = { createElement: () => ({
    getContext: () => ({ drawImage() {} }),
    toDataURL(_type, quality) { qualities.push(quality); return quality === 0.85 ? oversized : exact; },
  }) };
  try {
    assert.equal(await makeProfilePhoto(files().nationalId), exact);
    assert.deepEqual(qualities, [0.85, 0.7]);
  } finally { globalThis.document = previousDocument; globalThis.createImageBitmap = previousBitmap; }
});
