import test from 'node:test';
import assert from 'node:assert/strict';
import { createPasswordSignInHandler } from '../api/password-signin.js';

const secret = 'server-only-service-role-key-at-least-32-characters';
const exactGoogle = 'This account uses Google. Sign in with Google.';
const generic = 'Email or password sign-in failed. Check your credentials and try again.';
function response() {
  return { headers: {}, code: 0, body: null, setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
}
function harness() {
  const calls = [];
  const state = { google: true, allow: true, error: null, authStatus: 400, authCode: 'invalid_credentials' };
  const client = { async rpc(name, args) {
    calls.push(['guard', name, args]);
    if (state.error === args.p_phase) return { data: null, error: new Error('private error') };
    return { data: [{ allowed: state.allow, google_only: args.p_phase === 'failed' && state.google }], error: null };
  } };
  const handler = createPasswordSignInHandler({ client, authUrl: 'https://project.supabase.test', authKey: secret, isVercel: true,
    fetchImpl: async (url, options) => {
      calls.push(['auth', String(url), JSON.parse(options.body), options.headers]);
      const status = state.authStatus;
      const payload = status === 200 ? { access_token: 'access', refresh_token: 'refresh', ignored: 'private' } : { code: state.authCode };
      return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, async json() { return payload; } };
    } });
  return { calls, state, async send(body, options = {}) {
    const res = response();
    const headers = { 'x-vercel-forwarded-for': options.ip ?? '198.51.100.7', ...options.headers };
    await handler({ method: options.method || 'POST', body, headers }, res);
    return res;
  } };
}
const credentials = (email = 'person@example.test', password = 'wrong-password') => ({ email, password });
const cookieFrom = res => res.headers['Set-Cookie']?.split(';')[0];

test('Google-only is disclosed with the exact message only after an actual rejected password attempt', async () => {
  const h = harness();
  const res = await h.send(credentials(' Person@Example.test '));
  assert.equal(res.code, 401); assert.deepEqual(res.body, { message: exactGoogle });
  assert.deepEqual(h.calls.map(call => call[0] === 'guard' ? call[2].p_phase : call[0]), ['begin', 'auth', 'failed']);
  assert.deepEqual(h.calls[1][2], { email: 'person@example.test', password: 'wrong-password' });
  assert.equal(new URL(h.calls[1][1]).searchParams.get('grant_type'), 'password');
  assert.equal(h.calls[0][1], 'password_signin_guard');
  for (const key of ['p_email_key', 'p_device_key', 'p_ip_key']) assert.match(h.calls[0][2][key], /^[0-9a-f]{64}$/);
  assert.equal(h.calls[0][2].p_email, 'person@example.test');
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.match(res.headers['Set-Cookie'], /HttpOnly; Secure; SameSite=Strict/);
  assert.ok(!JSON.stringify(res.body).includes('wrong-password'));
  assert.ok(!JSON.stringify(res.body).includes(secret));
});

test('no standalone provider lookup is exposed: missing passwords, extra actions and GET are rejected before Auth or the guard', async () => {
  const h = harness();
  for (const body of [
    { email: 'person@example.test' }, { email: 'person@example.test', password: '' },
    { action: 'lookup', email: 'person@example.test' },
    { action: 'lookup', ...credentials() }, { action: 'provider', ...credentials() },
  ]) assert.equal((await h.send(body)).code, 400);
  assert.equal((await h.send(credentials(), { method: 'GET' })).code, 405);
  assert.equal(h.calls.length, 0);
});

test('success, ordinary failures and non-credential Auth errors never disclose Google-only status', async () => {
  const h = harness();
  h.state.google = false;
  assert.deepEqual((await h.send(credentials())).body, { message: generic });
  h.state.google = true; h.state.authCode = 'email_not_confirmed';
  assert.deepEqual((await h.send(credentials())).body, { message: generic });
  assert.equal(h.calls.at(-1)[2].p_phase, 'complete');
  h.state.authStatus = 200;
  const ok = await h.send(credentials('support.deliveryboysgh@gmail.com', 'valid-password'));
  assert.equal(ok.code, 200); assert.deepEqual(ok.body, { access_token: 'access', refresh_token: 'refresh' });
  assert.equal(h.calls.at(-1)[2].p_phase, 'complete');
  h.state.authStatus = 429;
  assert.equal((await h.send(credentials())).code, 429);
  h.state.authStatus = 500;
  assert.equal((await h.send(credentials())).code, 503);
});

test('database or trusted IP failure closes sign-in before Auth; limit rejection also stops Auth', async () => {
  const h = harness();
  h.state.error = 'begin';
  assert.equal((await h.send(credentials())).code, 503);
  assert.ok(!h.calls.some(call => call[0] === 'auth'));
  h.state.error = null; h.state.allow = false;
  const limited = await h.send(credentials());
  assert.equal(limited.code, 429); assert.equal(limited.headers['Retry-After'], '900');
  assert.ok(!h.calls.some(call => call[0] === 'auth'));
  const before = h.calls.length;
  assert.equal((await h.send(credentials(), { headers: { 'x-vercel-forwarded-for': 'bad, 198.51.100.8' } })).code, 503);
  assert.equal(h.calls.length, before);
});

test('signed browser device and normalized IP buckets are stable and do not trust forged forwarded-for', async () => {
  const h = harness();
  const first = await h.send(credentials('one@example.test'), { ip: '2001:db8:abcd:1::1' });
  const cookie = cookieFrom(first);
  await h.send(credentials('two@example.test'), { ip: '2001:db8:abcd:1::2', headers: { cookie, 'x-forwarded-for': '10.0.0.99' } });
  const begins = h.calls.filter(call => call[0] === 'guard' && call[2].p_phase === 'begin');
  assert.equal(begins[0][2].p_device_key, begins[1][2].p_device_key);
  assert.equal(begins[0][2].p_ip_key, begins[1][2].p_ip_key);
  assert.notEqual(begins[0][2].p_email_key, begins[1][2].p_email_key);
  const tamperedCookie = cookie.slice(0, -1) + (cookie.endsWith('A') ? 'B' : 'A');
  const tampered = await h.send(credentials('three@example.test'), { headers: { cookie: tamperedCookie } });
  assert.ok(cookieFrom(tampered));
  const next = h.calls.filter(call => call[0] === 'guard' && call[2].p_phase === 'begin').at(-1);
  assert.notEqual(next[2].p_device_key, begins[0][2].p_device_key);
  const localCalls = [];
  const local = createPasswordSignInHandler({ client: { rpc: async (_name, args) => { localCalls.push(args); return { data: [{ allowed: false, google_only: false }] }; } },
    authUrl: 'https://project.supabase.test', authKey: secret, isVercel: false });
  await local({ method: 'POST', body: credentials(), headers: { 'x-vercel-forwarded-for': '1.1.1.1' }, socket: { remoteAddress: '::ffff:198.51.100.7' } }, response());
  const v4 = await h.send(credentials(), { ip: '198.51.100.7' });
  const v4Begin = h.calls.filter(call => call[0] === 'guard' && call[2].p_phase === 'begin').at(-1);
  assert.equal(localCalls[0].p_ip_key, v4Begin[2].p_ip_key);
  assert.equal(v4.code, 401);
});
