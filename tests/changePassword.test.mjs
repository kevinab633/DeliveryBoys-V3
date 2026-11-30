import test from 'node:test';
import assert from 'node:assert/strict';
import { changeSignedInPassword } from '../src/lib/changePassword.ts';

function harness(role = 'customer') {
  const calls = [];
  const state = { token: 'token-original', userId: 'auth-1', profileId: `${role}-1`, rpcError: null,
    responseStatus: 200, responseCode: null, responseId: 'auth-1', beforeFetch: null };
  const client = {
    auth: {
      async getSession() { calls.push(['getSession']); return { data: { session: state.token ? { access_token: state.token } : null }, error: null }; },
      async getUser(token) { calls.push(['getUser', token]); return { data: { user: state.userId ? { id: state.userId } : null }, error: null }; },
    },
    async rpc(name, args) { calls.push(['rpc', name, args]); return { data: [{ profile_id: state.profileId, auth_user_id: state.userId, needs_onboarding: false }], error: state.rpcError }; },
  };
  const config = { authUrl: 'https://project.supabase.test', anonKey: 'public-key', fetchImpl: async (url, options) => {
    calls.push(['update', String(url), options]);
    state.beforeFetch?.();
    return { ok: state.responseStatus === 200, status: state.responseStatus, headers: { get: () => state.responseCode },
      async json() { return state.responseStatus === 200 ? { id: state.responseId } : { code: state.responseCode }; } };
  } };
  const input = { role, profileId: `${role}-1`, password: 'new-password', currentPassword: 'current-password' };
  return { calls, state, client, config, input };
}

test('signed-in customer and rider change their own password using a server-verified profile and fixed Auth token', async () => {
  for (const role of ['customer', 'rider']) {
    const h = harness(role);
    await changeSignedInPassword(h.client, h.input, h.config);
    assert.deepEqual(h.calls.slice(0, 4), [['getSession'], ['getUser', 'token-original'],
      ['rpc', 'resolve_delivery_identity', { p_role: role }], ['getSession']]);
    const update = h.calls[4];
    assert.equal(update[1], 'https://project.supabase.test/auth/v1/user');
    assert.equal(update[2].headers.Authorization, 'Bearer token-original');
    assert.equal(update[2].headers.apikey, 'public-key');
    assert.deepEqual(JSON.parse(update[2].body), { password: 'new-password', current_password: 'current-password' });
  }
});

test('a signed-in Google-only user can set a first password without an invented current password', async () => {
  const h = harness(); delete h.input.currentPassword;
  await changeSignedInPassword(h.client, h.input, h.config);
  assert.deepEqual(JSON.parse(h.calls.find(c => c[0] === 'update')[2].body), { password: 'new-password' });
});

test('a new password exceeding the guarded sign-in limit is rejected before Auth', async () => {
  const h = harness(); h.input.password = 'x'.repeat(1025);
  await assert.rejects(changeSignedInPassword(h.client, h.input, h.config), /no more than 1024/);
  assert.deepEqual(h.calls, []);
});

test('absent, mismatched, changing or unverified sessions do not send a password update', async () => {
  for (const mode of ['signed-out', 'user', 'profile', 'rpc', 'changed-token']) {
    const h = harness();
    if (mode === 'signed-out') h.state.token = null;
    if (mode === 'user') h.state.userId = null;
    if (mode === 'profile') h.state.profileId = 'someone-else';
    if (mode === 'rpc') h.state.rpcError = new Error('private');
    if (mode === 'changed-token') {
      let reads = 0;
      h.client.auth.getSession = async () => ({ data: { session: { access_token: ++reads === 1 ? 'token-original' : 'newer-token' } }, error: null });
    }
    await assert.rejects(changeSignedInPassword(h.client, h.input, h.config), /sign-in changed/);
    assert.equal(h.calls.some(c => c[0] === 'update'), false, mode);
  }
});

test('a session change while the update is in flight cannot redirect it to a different Auth user', async () => {
  const h = harness();
  h.state.beforeFetch = () => { h.state.token = 'newer-token'; h.state.userId = 'other-auth'; };
  await changeSignedInPassword(h.client, h.input, h.config);
  const update = h.calls.find(c => c[0] === 'update');
  assert.equal(update[2].headers.Authorization, 'Bearer token-original');
  assert.equal(h.state.token, 'newer-token');
});

test('Auth security configuration errors are presented without leaking credentials', async () => {
  for (const [code, expected] of [
    ['current_password_required', /current password/], ['current_password_mismatch', /current password/],
    ['reauthentication_needed', /fresh sign-in/], ['insufficient_aal', /additional verification/],
    ['same_password', /different/], ['weak_password', /stronger/], ['unexpected', /Could not change/],
  ]) {
    const h = harness(); h.state.responseStatus = 400; h.state.responseCode = code;
    await assert.rejects(changeSignedInPassword(h.client, h.input, h.config), error => {
      assert.match(error.message, expected); assert.ok(!error.message.includes(h.input.currentPassword)); return true;
    });
  }
});
