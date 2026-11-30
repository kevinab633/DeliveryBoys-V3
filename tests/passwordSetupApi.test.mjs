import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createPasswordSetupHandler } from '../api/password-setup.js';

const userId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const sessionId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const flow = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const verifier = Buffer.alloc(32, 9).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');
const generic = { message: 'If an eligible profile exists, check your inbox for an email link.' };
const jwt = payload => `${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.signature`;

function response() {
  return {
    headers: {}, code: 0, body: null,
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

function harness(initialAction = 'recovery') {
  const calls = [];
  const state = { action: initialAction, lookupError: false, failMail: false, usedCode: false,
    claims: { sub: userId, session_id: sessionId, amr: [{ method: 'recovery' }] } };
  const client = {
    async rpc(name, args) {
      calls.push(['rpc', name, args]);
      return state.lookupError ? { data: null, error: new Error('private database error') }
        : { data: state.action, error: null };
    },
    get auth() { throw new Error('The setup endpoint must not create an Auth user'); },
  };
  const fetchImpl = async (url, options) => {
    calls.push(['fetch', String(url), options]);
    if (new URL(url).pathname.endsWith('/token')) {
      if (state.usedCode) return { ok: false };
      state.usedCode = true;
      return { ok: true, async json() { return { access_token: jwt(state.claims), refresh_token: 'refresh-secret' }; } };
    }
    return { ok: !state.failMail, async json() { return {}; } };
  };
  const handler = createPasswordSetupHandler({ client, authUrl: 'https://project.supabase.test', authKey: 'server-only-key',
    allowedOrigin: 'https://delivery.example.test', fetchImpl });
  const send = async (body, method = 'POST') => {
    const res = response();
    await handler({ method, body }, res);
    return res;
  };
  return { calls, state, send };
}

const request = email => ({ action: 'request', email, role: 'rider', challenge, flow });

test('held, absent, eligible and failed lookups return the same public response without creating or binding a profile', async () => {
  for (const action of ['recovery', 'review', 'unavailable', 'legacy']) {
    const h = harness(action);
    const res = await h.send(request(' Rider@Example.test '));
    assert.equal(res.code, 200, action);
    assert.deepEqual(res.body, generic, action);
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.equal(res.headers['Referrer-Policy'], 'no-referrer');
    assert.ok(!JSON.stringify(res.body).includes('server-only-key'));
    assert.deepEqual(h.calls.filter(c => c[0] === 'rpc').map(c => c[1]), ['prepare_password_recovery']);
    assert.equal(h.calls.filter(c => c[0] === 'fetch').length, action === 'recovery' ? 1 : 0);
  }
  const h = harness(); h.state.lookupError = true;
  assert.deepEqual((await h.send(request('rider@example.test'))).body, generic);
  assert.equal(h.calls.filter(c => c[0] === 'fetch').length, 0);
  for (const email of ['support.deliveryboysgh@gmail.com', 'invalid']) {
    const input = harness();
    assert.deepEqual((await input.send(request(email))).body, generic);
    assert.equal(input.calls.length, 0);
  }
});

test('only an already-linked profile gets a same-origin PKCE recovery email', async () => {
  const h = harness();
  assert.deepEqual((await h.send(request('rider@example.test'))).body, generic);
  assert.deepEqual(h.calls[0], ['rpc', 'prepare_password_recovery', { p_role: 'rider', p_email: 'rider@example.test' }]);
  const fetchCall = h.calls.find(c => c[0] === 'fetch');
  const url = new URL(fetchCall[1]);
  assert.equal(url.pathname, '/auth/v1/recover');
  const redirect = new URL(url.searchParams.get('redirect_to'));
  assert.equal(redirect.origin, 'https://delivery.example.test');
  assert.equal(redirect.pathname, '/auth/set-password');
  assert.equal(redirect.searchParams.get('flow'), flow);
  assert.equal(redirect.searchParams.get('role'), 'rider');
  assert.equal(redirect.hash, '');
  assert.deepEqual(JSON.parse(fetchCall[2].body), { email: 'rider@example.test', code_challenge: challenge, code_challenge_method: 's256' });
  h.state.failMail = true;
  assert.deepEqual((await h.send(request('rider@example.test'))).body, generic);
});

test('PKCE exchange returns a recovery session without any claim or profile-binding operation; replay fails at Auth', async () => {
  const h = harness();
  const first = await h.send({ action: 'exchange', code: 'auth-code', verifier });
  assert.equal(first.code, 200);
  assert.equal(first.body.refresh_token, 'refresh-secret');
  assert.equal(h.calls.filter(c => c[0] === 'rpc').length, 0);
  const fetched = h.calls.find(c => c[0] === 'fetch');
  assert.equal(new URL(fetched[1]).searchParams.get('grant_type'), 'pkce');
  assert.deepEqual(JSON.parse(fetched[2].body), { auth_code: 'auth-code', code_verifier: verifier });
  assert.equal((await h.send({ action: 'exchange', code: 'auth-code', verifier })).code, 400);
});

test('invalid, non-recovery, mixed-method and old claim-ticket exchanges never return a session', async () => {
  for (const mode of ['verifier', 'ticket', 'missing-session', 'wrong-method', 'mixed-method', 'bad-sub']) {
    const h = harness();
    const body = { action: 'exchange', code: 'auth-code', verifier };
    if (mode === 'verifier') body.verifier = 'short';
    if (mode === 'ticket') body.ticket = Buffer.alloc(32, 7).toString('base64url');
    if (mode === 'missing-session') delete h.state.claims.session_id;
    if (mode === 'wrong-method') h.state.claims.amr = [{ method: 'email/signup' }];
    if (mode === 'mixed-method') h.state.claims.amr.push({ method: 'password' });
    if (mode === 'bad-sub') h.state.claims.sub = 'not-a-uuid';
    const res = await h.send(body);
    assert.equal(res.code, 400, mode);
    assert.equal(res.body.access_token, undefined);
    if (mode === 'verifier' || mode === 'ticket') assert.equal(h.calls.length, 0);
  }
});

test('callback security headers cover the trailing-slash route and the SPA rewrite excludes the API', async () => {
  const config = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
  const headerRule = config.headers.find(rule => rule.headers.some(header => header.key === 'Referrer-Policy'));
  assert.ok(headerRule);
  const headerPattern = new RegExp(`^${headerRule.source}$`);
  assert.equal(headerPattern.test('/auth/set-password'), true);
  assert.equal(headerPattern.test('/auth/set-password/'), true);
  assert.equal(headerPattern.test('/auth/set-password-other'), false);
  assert.deepEqual(Object.fromEntries(headerRule.headers.map(({ key, value }) => [key, value])),
    { 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' });
  const rewrite = config.rewrites.find(rule => rule.destination === '/index.html');
  assert.ok(rewrite);
  const rewritePattern = new RegExp(`^${rewrite.source}$`);
  for (const path of ['/api', '/api/', '/api/password-setup']) assert.equal(rewritePattern.test(path), false, path);
  for (const path of ['/auth/set-password', '/auth/set-password/', '/book']) assert.equal(rewritePattern.test(path), true, path);
});

test('the endpoint requires an exact HTTPS origin and accepts POST only', async () => {
  const client = { rpc: async () => ({ data: 'unavailable' }) };
  for (const allowedOrigin of ['http://delivery.example.test', 'https://delivery.example.test/path', 'https://delivery.example.test/?query=x', 'https://user@delivery.example.test']) {
    assert.throws(() => createPasswordSetupHandler({ client, authUrl: 'https://project.supabase.test', authKey: 'key', allowedOrigin }), /exact HTTPS/);
  }
  const h = harness();
  const res = await h.send({}, 'GET');
  assert.equal(res.code, 405);
  assert.equal(h.calls.length, 0);
});
