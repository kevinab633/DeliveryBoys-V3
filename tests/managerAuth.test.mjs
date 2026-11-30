import test from 'node:test';
import assert from 'node:assert/strict';
import { MANAGER_EMAIL, resolveManagerIdentity, signInManagerWithPassword } from '../src/lib/managerAuth.ts';

const user = (changes = {}) => ({ id: 'support-auth', email: MANAGER_EMAIL, email_confirmed_at: '2026-01-01', ...changes });
function clientFor() {
  const calls = [];
  let current = user();
  let result = { data: [{ app_user_id: 'manager-row', auth_user_id: 'support-auth' }], error: null };
  const client = {
    auth: {
      getUser: async () => { calls.push(['getUser']); return { data: { user: current }, error: null }; },
      signInWithPassword: async credentials => { calls.push(['password', credentials]); return { error: null }; },
    },
    rpc: async name => { calls.push(['rpc', name]); return result; },
  };
  return { client, calls, setUser: value => { current = value; }, setResult: value => { result = value; } };
}

test('manager identity is selected server-side for the verified support account, not a contact lookup', async () => {
  const { client, calls, setUser } = clientFor();
  setUser(user({ email: `  ${MANAGER_EMAIL.toUpperCase()}  ` }));
  assert.deepEqual(await resolveManagerIdentity(client), { appUserId: 'manager-row', authUserId: 'support-auth' });
  assert.deepEqual(calls, [['getUser'], ['rpc', 'my_manager_identity'], ['getUser']]);
});

test('wrong, missing or unconfirmed Auth users never reach manager identity lookup', async () => {
  for (const invalid of [null, user({ email: 'other@example.test' }), user({ email_confirmed_at: null })]) {
    const { client, calls, setUser } = clientFor();
    setUser(invalid);
    await assert.rejects(resolveManagerIdentity(client), /verified sign-in/);
    assert.deepEqual(calls, [['getUser']]);
  }
});

test('unavailable, absent, ambiguous or mismatched manager identities fail closed', async () => {
  for (const result of [
    { data: null, error: { code: 'PGRST202' } },
    { data: [], error: null },
    { data: [{ app_user_id: 'one', auth_user_id: 'support-auth' }, { app_user_id: 'two', auth_user_id: 'support-auth' }], error: null },
    { data: [{ app_user_id: 'manager-row', auth_user_id: 'someone-else' }], error: null },
    { data: [{ app_user_id: '', auth_user_id: 'support-auth' }], error: null },
  ]) {
    const { client, setResult } = clientFor();
    setResult(result);
    await assert.rejects(resolveManagerIdentity(client), /verification is unavailable|access could not be confirmed/);
  }
  const { client, setResult } = clientFor();
  setResult({ data: [], error: null });
  await assert.rejects(resolveManagerIdentity(client), /Account needs review/);
});

test('a session change during manager verification never opens the earlier identity', async () => {
  const { client } = clientFor();
  let calls = 0;
  client.auth.getUser = async () => ({ data: { user: ++calls === 1 ? user() : user({ id: 'other-session' }) }, error: null });
  await assert.rejects(resolveManagerIdentity(client), /sign-in changed/);
});

test('password login sends only the fixed support email and never accepts another address', async () => {
  const { client, calls } = clientFor();
  const password = crypto.randomUUID();
  await signInManagerWithPassword(client, ` ${MANAGER_EMAIL.toUpperCase()} `, password);
  assert.deepEqual(calls, [['password', { email: MANAGER_EMAIL, password }]]);
  calls.length = 0;
  await assert.rejects(signInManagerWithPassword(client, 'other@example.test', password), /verified sign-in/);
  await assert.rejects(signInManagerWithPassword(client, MANAGER_EMAIL, ''), /password/);
  assert.deepEqual(calls, []);
  client.auth.signInWithPassword = async () => ({ error: { message: `bad ${password}` } });
  await assert.rejects(signInManagerWithPassword(client, MANAGER_EMAIL, password), error => {
    assert.match(error.message, /sign-in failed/);
    assert.ok(!error.message.includes(password));
    return true;
  });
});
