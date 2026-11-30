import test from 'node:test';
import assert from 'node:assert/strict';
import { createIsolatedPasswordRecoveryClient } from '../src/lib/passwordRecoveryClient.ts';

const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const accessToken = `${encode({ alg: 'none', typ: 'JWT' })}.${encode({ sub: 'auth-1', exp: Math.floor(Date.now() / 1000) + 3600 })}.c2ln`;
const tokens = { access_token: accessToken, refresh_token: 'temporary-refresh' };
const user = { id: 'auth-1', email: 'changed@example.test', email_confirmed_at: '2026-01-01' };
const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

function harness() {
  const calls = [];
  let blockMethod = null;
  let began = null;
  let aborted = false;
  const fetchImpl = async (input, options) => {
    const url = new URL(String(input));
    const method = options.method;
    calls.push([method, url.pathname, options.headers?.Authorization]);
    if (url.pathname === '/auth/v1/user' && method === blockMethod) {
      began?.();
      return new Promise((resolve, reject) => {
        const stop = () => { aborted = true; reject(new DOMException('Cancelled', 'AbortError')); };
        if (options.signal.aborted) stop();
        else options.signal.addEventListener('abort', stop, { once: true });
      });
    }
    if (url.pathname === '/auth/v1/user') return json(user);
    if (url.pathname === '/auth/v1/logout') return new Response(null, { status: 204 });
    throw new Error(`Unexpected local mock ${method} ${url.pathname}`);
  };
  const isolated = createIsolatedPasswordRecoveryClient('https://project.supabase.test', 'public-key', fetchImpl);
  return { ...isolated, calls, block(method) { blockMethod = method; return new Promise(resolve => { began = resolve; }); }, wasAborted: () => aborted };
}

test('isolated recovery cleanup waits for in-flight work, signs out and leaves no saved session', async () => {
  const h = harness();
  const opened = await h.client.auth.setSession(tokens);
  assert.equal(opened.error, null);
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const closing = h.close([pending]);
  assert.equal(h.calls.filter(call => call[1] === '/auth/v1/logout').length, 0);
  finish();
  await closing;
  assert.equal(h.calls.filter(call => call[1] === '/auth/v1/logout').length, 1);
  assert.equal((await h.client.auth.getSession()).data.session, null);
  await h.close([]); // idempotent
});

test('leaving while setSession is in flight aborts it and cannot install a late session', async () => {
  const h = harness();
  const started = h.block('GET');
  const pending = h.client.auth.setSession(tokens);
  await started;
  const closing = h.close([pending]);
  await pending;
  await closing;
  assert.equal(h.wasAborted(), true);
  assert.equal((await h.client.auth.getSession()).data.session, null);
});

test('leaving during a password update aborts local work and cleanup runs after it settles', async () => {
  const h = harness();
  assert.equal((await h.client.auth.setSession(tokens)).error, null);
  const started = h.block('PUT');
  const pending = h.client.auth.updateUser({ password: 'new-password' });
  await started;
  const closing = h.close([pending]);
  await pending;
  await closing;
  assert.equal(h.wasAborted(), true);
  assert.equal(h.calls.filter(call => call[1] === '/auth/v1/logout').length, 1);
  assert.equal((await h.client.auth.getSession()).data.session, null);
});
