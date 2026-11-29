import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmailPasswordAuth, requestPasswordSetup, setPasswordFromEmailLink } from '../src/lib/emailPasswordAuth.ts';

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

test('legacy profiles without Auth get an email confirmation link without a browser-chosen password', async () => {
  const calls = [];
  const client = {
    rpc: async (...args) => { calls.push(['rpc', ...args]); return { data: 'signup', error: null }; },
    auth: {
      async signInWithOtp(args) { calls.push(['link', args]); return { data: {}, error: null }; },
      async signUp() { throw new Error('Browser must not choose a temporary password'); },
      async resetPasswordForEmail() { throw new Error('unexpected recovery'); },
    },
  };
  await requestPasswordSetup(client, ' Rider@Example.test ', 'rider', 'https://example.test/auth/set-password?role=rider');
  assert.deepEqual(calls, [
    ['rpc', 'password_setup_action', { p_role: 'rider', p_email: 'rider@example.test' }],
    ['link', { email: 'rider@example.test', options: { shouldCreateUser: true, emailRedirectTo: 'https://example.test/auth/set-password?role=rider' } }],
  ]);
  assert.equal(calls[1][1].phone, undefined);
  assert.equal(calls[1][1].password, undefined);
});

test('existing Auth accounts use recovery and missing profiles produce a generic no-op', async () => {
  let action = 'recovery'; const calls = [];
  const client = {
    rpc: async () => ({ data: action, error: null }),
    auth: {
      async signInWithOtp(args) { calls.push(['link', args]); return { data: {}, error: null }; },
      async resetPasswordForEmail(...args) { calls.push(['reset', ...args]); return { data: {}, error: null }; },
    },
  };
  await requestPasswordSetup(client, 'rider@example.test', 'rider', 'https://example.test/reset');
  assert.deepEqual(calls, [['reset', 'rider@example.test', { redirectTo: 'https://example.test/reset' }]]);
  calls.length = 0; action = 'unavailable';
  await requestPasswordSetup(client, 'rider@example.test', 'rider', 'https://example.test/reset');
  assert.deepEqual(calls, []);
  action = 'signup';
  await requestPasswordSetup(client, 'rider@example.test', 'rider', 'https://example.test/reset');
  assert.equal(calls[0][0], 'link');
  await assert.rejects(requestPasswordSetup(client, 'support.deliveryboysgh@gmail.com', 'customer', 'https://example.test/reset'), /manager sign-in/);
});

test('password setup rechecks the verified link identity, updates the password, then ends the temporary session', async () => {
  const calls = [];
  const user = { id: 'auth-1', email: 'rider@example.test', email_confirmed_at: 'yes' };
  const client = {
    rpc: async (...args) => { calls.push(['rpc', ...args]); return { data: [{ auth_user_id: 'auth-1', email: user.email }], error: null }; },
    auth: {
      async getUser() { calls.push(['getUser']); return { data: { user }, error: null }; },
      async updateUser(data) { calls.push(['updateUser', data]); return { error: null }; },
      async signOut(data) { calls.push(['signOut', data]); return { error: null }; },
    },
  };
  await setPasswordFromEmailLink(client, 'rider', 'long-password');
  assert.deepEqual(calls, [
    ['getUser'], ['rpc', 'password_setup_identity', { p_role: 'rider' }], ['getUser'],
    ['updateUser', { password: 'long-password' }], ['signOut', { scope: 'local' }],
  ]);
});

test('an unverified, mismatched, denied or changed link session never updates a password', async () => {
  const user = { id: 'auth-1', email: 'rider@example.test', email_confirmed_at: 'yes' };
  let mode = 'denied'; let reads = 0; const calls = [];
  const client = {
    rpc: async () => mode === 'denied' ? { data: null, error: { code: '42501' } }
      : { data: [{ auth_user_id: mode === 'mismatch' ? 'other' : user.id, email: user.email }], error: null },
    auth: {
      async getUser() { reads++; return { data: { user: mode === 'changed' && reads > 1 ? { ...user, id: 'other' } : user }, error: null }; },
      async updateUser() { calls.push('updated'); return { error: null }; },
      async signOut() { calls.push('out'); return { error: null }; },
    },
  };
  for (mode of ['denied', 'mismatch', 'changed']) {
    reads = 0;
    await assert.rejects(setPasswordFromEmailLink(client, 'rider', 'long-password'), /could not be verified|sign-in changed/);
  }
  assert.deepEqual(calls, []);
});
