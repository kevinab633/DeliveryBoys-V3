import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createEmailPasswordAuth, exchangePasswordSetupLink, requestPasswordSetup, setPasswordFromEmailLink } from '../src/lib/emailPasswordAuth.ts';

const setupIdentity = { authUserId: 'auth-1', profileId: 'profile-1', email: 'rider@example.test' };

test('email auth does not accept or send an application role', async () => {
  const calls = [];
  const auth = createEmailPasswordAuth({ auth: {
    signUp: async x => { calls.push(['signup', x]); return { data: { session: null }, error: null }; },
    signInWithPassword: async x => { calls.push(['signin', x]); return { data: {}, error: null }; },
    resetPasswordForEmail: async (email, options) => { calls.push(['reset', email, options]); return { data: {}, error: null }; },
  } });
  const generatedValue = crypto.randomUUID();
  await auth.signUp(' Customer@Example.test ', generatedValue, 'https://example.test/auth/login', 'Typed Name');
  await auth.signIn(' Customer@Example.test ', generatedValue);
  await auth.resetPassword(' Customer@Example.test ', 'https://example.test/auth/reset');
  assert.deepEqual(calls, [
    ['signup', { email: 'customer@example.test', password: generatedValue, options: { emailRedirectTo: 'https://example.test/auth/login', data: { full_name: 'Typed Name' } } }],
    ['signin', { email: 'customer@example.test', password: generatedValue }],
    ['reset', 'customer@example.test', { redirectTo: 'https://example.test/auth/reset' }],
  ]);
});

test('customer-only email flows send the support address to the dedicated manager sign-in page', async () => {
  const auth = createEmailPasswordAuth({ auth: {} });
  const generatedValue = crypto.randomUUID();
  await assert.rejects(auth.signUp('SUPPORT.DELIVERYBOYSGH@GMAIL.COM', generatedValue, 'https://example.test', 'Name'), /manager sign-in/);
  await assert.rejects(auth.signIn('support.deliveryboysgh@gmail.com', generatedValue), /manager sign-in/);
  await assert.rejects(auth.resetPassword('support.deliveryboysgh@gmail.com', 'https://example.test'), /manager sign-in/);
});

test('signup requires email and a password; the optional phone is metadata, never an Auth identifier', async () => {
  const calls = [];
  const client = { auth: { async signUp(args) { calls.push(args); return { data: { user: { id: 'u' }, session: null }, error: null }; } } };
  const auth = createEmailPasswordAuth(client);
  await assert.rejects(auth.signUp('+233201234567', 'very-secret', 'https://example.test/auth/confirm', 'Rider'), /valid email/);
  await assert.rejects(auth.signUp('rider@example.test', '', 'https://example.test/auth/confirm', 'Rider'), /at least 8/);
  await auth.signUp('rider@example.test', 'very-secret', 'https://example.test/auth/confirm', 'Rider', { role: 'rider', phone: '+233201234567', vehicleType: 'car', vehiclePlate: 'GH-1' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].email, 'rider@example.test');
  assert.equal(calls[0].phone, undefined);
  assert.equal(calls[0].options.data.contact_phone, '+233201234567');
});

test('signup refuses and ends an autoconfirmed session', async () => {
  const calls = [];
  const auth = createEmailPasswordAuth({ auth: {
    async signUp() { return { data: { session: { user: { id: 'u' } } }, error: null }; },
    async signOut(options) { calls.push(options); return { error: null }; },
  } });
  await assert.rejects(auth.signUp('new@example.test', 'long-password', 'https://example.test', 'Name'), /confirmation is not enabled/);
  assert.deepEqual(calls, [{ scope: 'local' }]);
});

function mockStorage() {
  const values = new Map();
  return { values, getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key) };
}

test('setup uses a generic server endpoint, not an anonymous account lookup or browser-selected Auth password', async () => {
  const oldFetch = globalThis.fetch; const oldStorage = globalThis.localStorage;
  const storage = mockStorage(); globalThis.localStorage = storage;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push([url, JSON.parse(options.body)]);
    return { ok: true, async json() { return { message: 'If an eligible profile exists, check your inbox.' }; } };
  };
  try {
    await requestPasswordSetup(' Rider@Example.test ', 'rider');
    const [url, body] = calls[0];
    assert.equal(url, '/api/password-setup');
    assert.deepEqual(Object.keys(body).sort(), ['action','challenge','email','flow','role']);
    assert.equal(body.email, 'rider@example.test'); assert.equal(body.role, 'rider');
    assert.match(body.challenge, /^[A-Za-z0-9_-]{43}$/);
    const saved = JSON.parse(storage.getItem('deliveryboys-password-setup:' + body.flow));
    assert.equal(createHash('sha256').update(saved.verifier).digest('base64url'), body.challenge);
    assert.notEqual(saved.verifier, body.challenge);
    assert.equal(body.password, undefined); assert.equal(body.phone, undefined);
    await requestPasswordSetup('support.deliveryboysgh@gmail.com', 'customer'); // same generic result, no lookup
    assert.equal(calls.length, 2);
  } finally { globalThis.fetch = oldFetch; globalThis.localStorage = oldStorage; }
});

test('same-browser PKCE exchange consumes the stored verifier, and replay or expiry fails', async () => {
  const oldFetch = globalThis.fetch; const oldStorage = globalThis.localStorage;
  const storage = mockStorage(); globalThis.localStorage = storage;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body); calls.push(body);
    return { ok: true, async json() { return body.action === 'request' ? { message: 'Generic' } : { access_token: 'access', refresh_token: 'refresh' }; } };
  };
  const sessions = [];
  const client = { auth: { async setSession(tokens) { sessions.push(tokens); return { error: null }; } } };
  try {
    await requestPasswordSetup('rider@example.test', 'rider');
    const request = calls[0];
    await exchangePasswordSetupLink(client, 'rider', request.flow, 'auth-code');
    assert.equal(calls[1].action, 'exchange'); assert.equal(calls[1].ticket, undefined);
    assert.equal(createHash('sha256').update(calls[1].verifier).digest('base64url'), request.challenge);
    assert.deepEqual(sessions, [{ access_token: 'access', refresh_token: 'refresh' }]);
    await assert.rejects(exchangePasswordSetupLink(client, 'rider', request.flow, 'auth-code'), /could not be verified/);
    await requestPasswordSetup('rider@example.test', 'rider');
    const next = calls[2]; const key = 'deliveryboys-password-setup:' + next.flow;
    storage.setItem(key, JSON.stringify({ ...JSON.parse(storage.getItem(key)), expires: 0 }));
    await assert.rejects(exchangePasswordSetupLink(client, 'rider', next.flow, 'auth-code'), /could not be verified/);
    assert.equal(sessions.length, 1);
  } finally { globalThis.fetch = oldFetch; globalThis.localStorage = oldStorage; }
});

test('password setup checks the link identity, then saves and ends the temporary recovery session', async () => {
  const calls = [];
  const user = { id: 'auth-1', email: 'rider@example.test', email_confirmed_at: 'yes' };
  const client = {
    rpc: async (...args) => { calls.push(['rpc', ...args]); return { data: [{ auth_user_id: 'auth-1', email: user.email, profile_id: 'profile-1' }], error: null }; },
    auth: {
      async getUser() { calls.push(['getUser']); return { data: { user }, error: null }; },
      async updateUser(data) { calls.push(['updateUser', data]); return { error: null }; },
      async signOut(data) { calls.push(['signOut', data]); return { error: null }; },
    },
  };
  await setPasswordFromEmailLink(client, 'rider', 'long-password', setupIdentity);
  assert.deepEqual(calls, [
    ['getUser'], ['rpc', 'password_setup_identity', { p_role: 'rider' }], ['getUser'],
    ['updateUser', { password: 'long-password' }], ['signOut', { scope: 'local' }],
  ]);
});

test('a failed update keeps the existing binding and a retry rechecks the same role and login', async () => {
  const calls = [];
  const user = { id: 'auth-1', email: 'rider@example.test', email_confirmed_at: 'yes' };
  let failUpdate = true;
  const client = {
    rpc: async (name, args) => {
      calls.push(['rpc', name, args]);
      return { data: [{ auth_user_id: user.id, email: user.email, profile_id: 'profile-1' }], error: null };
    },
    auth: {
      async getUser() { calls.push(['getUser']); return { data: { user }, error: null }; },
      async updateUser(args) { calls.push(['updateUser', args]); return { error: failUpdate ? new Error('temporary') : null }; },
      async signOut(args) { calls.push(['signOut', args]); return { error: null }; },
    },
  };
  await assert.rejects(setPasswordFromEmailLink(client, 'rider', 'new-password', setupIdentity), /Request another recovery link/);
  assert.deepEqual(calls.map(c => c[0] === 'rpc' ? c[1] : c[0]),
    ['getUser','password_setup_identity','getUser','updateUser','signOut']);
  failUpdate = false; calls.length = 0;
  await setPasswordFromEmailLink(client, 'rider', 'new-password', setupIdentity);
  assert.deepEqual(calls.map(c => c[0] === 'rpc' ? c[1] : c[0]),
    ['getUser','password_setup_identity','getUser','updateUser','signOut']);
  assert.deepEqual(calls.find(c => c[0] === 'rpc')[2], { p_role: 'rider' });
  assert.equal(calls.some(c => c[1] === 'claim_legacy_profile' || c[1] === 'link_auth_user'), false);
});

test('an unverified, mismatched, denied or changed link session never updates a password', async () => {
  const user = { id: 'auth-1', email: 'rider@example.test', email_confirmed_at: 'yes' };
  let mode = 'denied'; let reads = 0; const calls = [];
  const client = {
    rpc: async () => mode === 'denied' ? { data: null, error: { code: '42501' } }
      : { data: [{ auth_user_id: mode === 'mismatch' ? 'other' : user.id, email: user.email, profile_id: mode === 'profile' ? 'other-profile' : 'profile-1' }], error: null },
    auth: {
      async getUser() { reads++; return { data: { user: mode === 'changed' && reads > 1 ? { ...user, id: 'other' } : user }, error: null }; },
      async updateUser() { calls.push('updated'); return { error: null }; },
      async signOut() { calls.push('out'); return { error: null }; },
    },
  };
  for (mode of ['denied', 'mismatch', 'profile', 'changed']) {
    reads = 0;
    await assert.rejects(setPasswordFromEmailLink(client, 'rider', 'long-password', setupIdentity), /could not be verified|sign-in changed/);
  }
  assert.deepEqual(calls, []);
});
