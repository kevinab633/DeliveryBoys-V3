import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmailPasswordAuth, guardedPasswordSignIn, openPasswordRecoveryLink, requestPasswordSetup, setPasswordFromEmailLink } from '../src/lib/emailPasswordAuth.ts';

function jsonResponse(status, payload) {
  return { status, ok: status >= 200 && status < 300, async json() { return payload; } };
}

test('signup and guarded sign-in use email and do not send an application role', async () => {
  const oldFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => { calls.push(['fetch', url, JSON.parse(options.body), options.credentials]); return jsonResponse(200, { access_token: 'access', refresh_token: 'refresh' }); };
  const auth = createEmailPasswordAuth({ auth: {
    signUp: async x => { calls.push(['signup', x]); return { data: { session: null }, error: null }; },
    setSession: async x => { calls.push(['session', x]); return { data: { user: { id: 'u' } }, error: null }; },
  } });
  try {
    await auth.signUp(' Customer@Example.test ', 'password-123', 'https://example.test/auth/confirm', 'Typed Name');
    await auth.signIn(' Customer@Example.test ', 'password-123');
    assert.deepEqual(calls, [
      ['signup', { email: 'customer@example.test', password: 'password-123', options: { emailRedirectTo: 'https://example.test/auth/confirm', data: { full_name: 'Typed Name' } } }],
      ['fetch', '/api/password-signin', { email: 'customer@example.test', password: 'password-123' }, 'same-origin'],
      ['session', { access_token: 'access', refresh_token: 'refresh' }],
    ]);
  } finally { globalThis.fetch = oldFetch; }
});

test('support email remains manager-only for customer/rider signup and sign-in', async () => {
  const auth = createEmailPasswordAuth({ auth: {} });
  await assert.rejects(auth.signUp('SUPPORT.DELIVERYBOYSGH@GMAIL.COM', 'long-password', 'https://example.test', 'Name'), /manager sign-in/);
  await assert.rejects(auth.signIn('support.deliveryboysgh@gmail.com', 'long-password'), /manager sign-in/);
});

test('signup requires email and a password; phone is optional contact metadata', async () => {
  const calls = [];
  const auth = createEmailPasswordAuth({ auth: { async signUp(args) { calls.push(args); return { data: { user: { id: 'u' }, session: null }, error: null }; } } });
  await assert.rejects(auth.signUp('+233201234567', 'very-secret', 'https://example.test/auth/confirm', 'Rider'), /valid email/);
  await assert.rejects(auth.signUp('rider@example.test', '', 'https://example.test/auth/confirm', 'Rider'), /at least 8/);
  await assert.rejects(auth.signUp('rider@example.test', 'x'.repeat(1025), 'https://example.test/auth/confirm', 'Rider'), /no more than 1024/);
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

test('failed sign-in preserves only the approved messages; no session is installed', async () => {
  const oldFetch = globalThis.fetch;
  let installed = 0;
  const client = { auth: { async setSession() { installed++; return { data: {}, error: null }; } } };
  try {
    for (const [status, message, expected] of [
      [401, 'This account uses Google. Sign in with Google.', 'This account uses Google. Sign in with Google.'],
      [401, 'private database details', 'Email or password sign-in failed. Check your credentials and try again.'],
      [429, 'anything', 'Too many sign-in attempts. Please wait 15 minutes and try again.'],
      [503, 'secret', 'Sign-in is temporarily unavailable. Please try again.'],
    ]) {
      globalThis.fetch = async () => jsonResponse(status, { message });
      await assert.rejects(guardedPasswordSignIn(client, 'person@example.test', 'wrong'), error => error.message === expected);
    }
    globalThis.fetch = async () => jsonResponse(200, { access_token: 'access', refresh_token: 'refresh' });
    await assert.rejects(guardedPasswordSignIn(client, 'person@example.test', 'secret', () => { throw new Error('Your session changed.'); }), /session changed/);
    assert.equal(installed, 0);
  } finally { globalThis.fetch = oldFetch; }
});

test('recovery sends the current Auth email, with no profile lookup, password or browser-bound verifier', async () => {
  const oldFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => { calls.push([url, JSON.parse(options.body)]); return jsonResponse(200, { message: 'Generic' }); };
  try {
    await requestPasswordSetup(' Changed@Example.test ', 'rider');
    await requestPasswordSetup('support.deliveryboysgh@gmail.com', 'customer');
    assert.deepEqual(calls, [
      ['/api/password-setup', { action: 'request', email: 'changed@example.test', role: 'rider' }],
      ['/api/password-setup', { action: 'request', email: 'support.deliveryboysgh@gmail.com', role: 'customer' }],
    ]);
    await assert.rejects(requestPasswordSetup('+233201234567', 'rider'), /valid email/);
  } finally { globalThis.fetch = oldFetch; }
});

test('email-link tokens are installed only into the supplied isolated recovery client', async () => {
  const calls = [];
  const client = { auth: { async setSession(tokens) { calls.push(tokens); return { error: null }; } } };
  await openPasswordRecoveryLink(client, { type: 'recovery', accessToken: 'access', refreshToken: 'refresh' });
  assert.deepEqual(calls, [{ access_token: 'access', refresh_token: 'refresh' }]);
  for (const tokens of [null, { type: 'signup', accessToken: 'a', refreshToken: 'b' }, { type: 'recovery', accessToken: '', refreshToken: 'b' }]) {
    await assert.rejects(openPasswordRecoveryLink(client, tokens), /could not be verified/);
  }
  assert.equal(calls.length, 1);
});

test('valid recovery updates Auth regardless of profile, login or email changes; it never invokes a profile RPC', async () => {
  for (const recovered of [
    { id: 'old-auth', email: 'new-address@example.test' },
    { id: 'replacement-auth', email: 'address@example.test' },
    { id: 'auth-without-profile', email: 'held@example.test' },
  ]) {
    const calls = [];
    const client = {
      rpc: async () => { throw new Error('Unexpected profile lookup or binding'); },
      auth: {
        async getUser() { calls.push(['getUser']); return { data: { user: recovered }, error: null }; },
        async updateUser(value) { calls.push(['update', recovered.id, value]); return { error: null }; },
        async signOut(options) { calls.push(['signOut', options]); return { error: null }; },
      },
    };
    await setPasswordFromEmailLink(client, 'new-password');
    assert.deepEqual(calls, [['getUser'], ['update', recovered.id, { password: 'new-password' }], ['signOut', { scope: 'local' }]]);
  }
});

test('an interrupted recovery update closes its temporary session without claiming success', async () => {
  const calls = [];
  const client = { auth: {
    async getUser() { return { data: { user: { id: 'auth' } }, error: null }; },
    async updateUser() { throw new Error('private network error'); },
    async signOut(options) { calls.push(options); return { error: null }; },
  } };
  await assert.rejects(setPasswordFromEmailLink(client, 'new-password'), /Could not confirm/);
  assert.deepEqual(calls, [{ scope: 'local' }]);
});

test('invalid recovery sessions never update; failed updates close the temporary session', async () => {
  const calls = [];
  let valid = false;
  const client = { auth: {
    async getUser() { return { data: { user: valid ? { id: 'auth' } : null }, error: null }; },
    async updateUser() { calls.push('update'); return { error: new Error('Auth rejected') }; },
    async signOut() { calls.push('signOut'); return { error: null }; },
  } };
  await assert.rejects(setPasswordFromEmailLink(client, 'new-password'), /could not be verified/);
  assert.deepEqual(calls, ['signOut']);
  valid = true;
  await assert.rejects(setPasswordFromEmailLink(client, 'new-password'), /Request another recovery link/);
  assert.deepEqual(calls, ['signOut', 'update', 'signOut']);
});
