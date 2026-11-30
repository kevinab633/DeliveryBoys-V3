import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createPasswordSetupHandler } from '../api/password-setup.js';

const generic = { message: 'If an account exists for that email, check your inbox for a recovery link.' };
function response() {
  return { headers: {}, code: 0, body: null, setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
}
function harness() {
  const calls = [];
  let fail = false;
  const handler = createPasswordSetupHandler({ authUrl: 'https://project.supabase.test', authKey: 'public-key', allowedOrigin: 'https://delivery.example.test',
    fetchImpl: async (url, options) => { calls.push([String(url), options]); if (fail) throw new Error('mail unavailable'); return { ok: true }; } });
  return { calls, setFail(value) { fail = value; }, async send(body, method = 'POST') {
    const res = response(); await handler({ method, body }, res); return res;
  } };
}
const request = (email, role = 'rider') => ({ action: 'request', email, role });

test('every valid Auth email is sent to recovery regardless of app profile state', async () => {
  const h = harness();
  for (const email of ['linked@example.test', 'held@example.test', 'missing@example.test', 'support.deliveryboysgh@gmail.com']) {
    const res = await h.send(request(email));
    assert.equal(res.code, 200); assert.deepEqual(res.body, generic);
    assert.equal(res.headers['Cache-Control'], 'no-store'); assert.equal(res.headers['Referrer-Policy'], 'no-referrer');
  }
  assert.equal(h.calls.length, 4);
  assert.deepEqual(h.calls.map(call => JSON.parse(call[1].body).email),
    ['linked@example.test', 'held@example.test', 'missing@example.test', 'support.deliveryboysgh@gmail.com']);
  h.setFail(true);
  assert.deepEqual((await h.send(request('unavailable@example.test'))).body, generic);
  assert.equal(h.calls.length, 5);
  assert.deepEqual((await h.send(request('not-email'))).body, generic);
  assert.equal(h.calls.length, 5);
});

test('after an email change the current Auth address receives a cross-browser recovery request', async () => {
  const h = harness();
  await h.send(request(' NEW-ADDRESS@Example.test '));
  assert.equal(h.calls.length, 1);
  const [raw, options] = h.calls[0];
  const url = new URL(raw);
  assert.equal(url.pathname, '/auth/v1/recover');
  const redirect = new URL(url.searchParams.get('redirect_to'));
  assert.equal(redirect.origin, 'https://delivery.example.test');
  assert.equal(redirect.pathname, '/auth/set-password');
  assert.equal(redirect.searchParams.get('role'), 'rider');
  assert.deepEqual(JSON.parse(options.body), { email: 'new-address@example.test' });
  assert.equal(options.method, 'POST');
});

test('manager navigation survives the emailed redirect without accepting an arbitrary destination', async () => {
  const h = harness();
  await h.send({ ...request('support.deliveryboysgh@gmail.com', 'customer'), from: 'manager' });
  await h.send({ ...request('someone@example.test', 'customer'), from: 'https://attacker.example' });
  const redirects = h.calls.map(([raw]) => new URL(new URL(raw).searchParams.get('redirect_to')));
  assert.equal(redirects[0].origin, 'https://delivery.example.test');
  assert.equal(redirects[0].searchParams.get('from'), 'manager');
  assert.equal(redirects[1].origin, 'https://delivery.example.test');
  assert.equal(redirects[1].searchParams.has('from'), false);
});

test('the endpoint has no profile lookup, link-exchange or binding action', async () => {
  const h = harness();
  for (const action of ['lookup', 'provider', 'exchange', 'claim', 'bind']) {
    const res = await h.send({ action, email: 'held@example.test', role: 'rider', code: 'code', verifier: 'verifier' });
    assert.deepEqual(res.body, generic);
  }
  assert.equal(h.calls.length, 0);
});

test('callback security headers cover the trailing-slash route and the SPA rewrite excludes APIs', async () => {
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
  const rewritePattern = new RegExp(`^${rewrite.source}$`);
  for (const path of ['/api', '/api/', '/api/password-setup', '/api/password-signin']) assert.equal(rewritePattern.test(path), false, path);
  for (const path of ['/auth/set-password', '/auth/set-password/', '/book']) assert.equal(rewritePattern.test(path), true, path);
});

test('the endpoint requires an exact HTTPS origin and accepts POST only', async () => {
  for (const allowedOrigin of ['http://delivery.example.test', 'https://delivery.example.test/path', 'https://delivery.example.test/?query=x', 'https://user@delivery.example.test']) {
    assert.throws(() => createPasswordSetupHandler({ authUrl: 'https://project.supabase.test', authKey: 'key', allowedOrigin }), /exact HTTPS/);
  }
  for (const authUrl of ['http://project.supabase.test', 'https://project.supabase.test/path', 'https://project.supabase.test/?q=x', 'https://user@project.supabase.test']) {
    assert.throws(() => createPasswordSetupHandler({ authUrl, authKey: 'key', allowedOrigin: 'https://delivery.example.test' }), /exact HTTPS/);
  }
  assert.throws(() => createPasswordSetupHandler({ authUrl: 'https://project.supabase.test', authKey: '', allowedOrigin: 'https://delivery.example.test' }), /exact HTTPS/);
  const h = harness();
  const res = await h.send({}, 'GET');
  assert.equal(res.code, 405); assert.equal(res.headers.Allow, 'POST');
  assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(h.calls.length, 0);
});
