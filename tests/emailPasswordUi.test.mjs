import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const storage = new Map();
const local = new Map();
globalThis.sessionStorage = { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: k => storage.delete(k) };
globalThis.localStorage = { getItem: k => local.get(k) ?? null, setItem: (k, v) => local.set(k, String(v)), removeItem: k => local.delete(k) };
const location = { origin: 'https://example.test', pathname: '/', search: '', hash: '' };
function setLocation(path) { const url = new URL(path, location.origin); Object.assign(location, { pathname: url.pathname, search: url.search, hash: url.hash }); }
globalThis.window = { location, history: { state: null, replaceState(_state, _title, path) { setLocation(path); } } };
let session, recoverySession, recoveryEmail, failRecoveryUpdate, calls, loginError;
globalThis.fetch = async (url, options) => {
  const body = JSON.parse(options.body);
  calls.push(['fetch', url, body]);
  return { ok: true, async json() { return { message: 'If an account exists for that email, check your inbox.' }; } };
};
const user = (method, overrides = {}) => ({ id: 'auth-1', email: 'rider@example.test', email_confirmed_at: 'yes', method, user_metadata: { full_name: 'A Rider', contact_phone: '+233123', vehicle_type: 'car', vehicle_plate: 'GH-1' }, ...overrides });
const supabase = {
  auth: {
    async getUser() { calls.push(['getUser']); return { data: { user: session }, error: null }; },
    async signOut() { calls.push(['signOut']); session = null; return { error: null }; },
    async signInWithOAuth() { calls.push(['google']); return { error: null }; },
    async signUp(args) { calls.push(['signup', args]); return { data: { session: null, user: { id: 'auth-1' } }, error: null }; },
  },
  async rpc(name, params) {
    calls.push(['rpc', name, params]);
    if (name === 'password_registration_identity') return { data: session?.method === 'password' ? [{ auth_user_id: session.id, email: session.email }] : [], error: null };
    if (name === 'signup_confirmation_identity') return { data: session?.method === 'signup' ? [{ auth_user_id: session.id, email: session.email }] : [], error: null };
    throw new Error(`Unexpected RPC ${name}`);
  },
};
const recoveryClient = {
  auth: {
    async setSession(tokens) { calls.push(['setSession', tokens]); recoverySession = user('recovery', { email: recoveryEmail }); return { error: null }; },
    async getUser() { calls.push(['recoveryGetUser']); return { data: { user: recoverySession }, error: null }; },
    async updateUser(args) { calls.push(['updateUser', args]); calls.push(['updateTarget', recoverySession?.id]); return { data: { user: recoverySession }, error: failRecoveryUpdate ? new Error('temporary failure') : null }; },
    async signOut() { calls.push(['recoverySignOut']); recoverySession = null; return { error: null }; },
    async dispose() {},
  },
  async rpc(name) { throw new Error(`Unexpected recovery RPC ${name}`); },
};
const state = {
  user: null,
  clearAppSession() { calls.push(['clearApp']); state.user = null; },
  async loginWithPassword(email, password, role) { calls.push(['login', email, password, role]); if (loginError) throw new Error(loginError); session = user('password', { email }); return false; },
  async openVerifiedProfile() { throw new Error('Unexpected Google profile'); },
  async completeEmailCustomer(data) { calls.push(['completeCustomer', data]); },
  async completeEmailRider(data) { calls.push(['completeRider', data]); },
  async signupGoogleCustomer() { throw new Error('Unexpected Google signup'); },
  async signupGoogleRider() { throw new Error('Unexpected Google signup'); },
};
const useAuthStore = selector => selector ? selector(state) : state;
useAuthStore.getState = () => state;
const useThemeStore = selector => selector({ theme: 'light' });
globalThis.__emailUi = { supabase, recoveryClient, useAuthStore, useThemeStore };
const bundle = await build({
  stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import React from 'react';
    import { MemoryRouter, Routes, Route } from 'react-router-dom';
    import { LoginPage, SignupPage } from './src/pages/Auth';
    import { RequestPasswordPage, SetPasswordPage, ConfirmEmailPage } from './src/pages/PasswordSetup';
    export function App({ path }) { return <MemoryRouter initialEntries={[path]}><Routes>
      <Route path="/auth/login" element={<LoginPage/>}/><Route path="/auth/signup" element={<SignupPage/>}/>
      <Route path="/auth/password" element={<RequestPasswordPage/>}/><Route path="/auth/set-password" element={<SetPasswordPage/>}/>
      <Route path="/auth/confirm" element={<ConfirmEmailPage/>}/><Route path="/rider/verification" element={<p>Verification page</p>}/>
      <Route path="/book" element={<p>Booking page</p>}/>
    </Routes></MemoryRouter>; }
  ` },
  bundle: true, packages: 'external', platform: 'node', format: 'cjs', write: false,
  plugins: [{ name: 'email-ui-mocks', setup(builder) {
    builder.onResolve({ filter: /^\.\.\/(stores\/(authStore|themeStore)|lib\/supabase)$/ }, args => ({ path: args.path, namespace: 'email-ui' }));
    builder.onResolve({ filter: /^framer-motion$/ }, () => ({ path: 'motion', namespace: 'email-ui' }));
    builder.onLoad({ filter: /.*/, namespace: 'email-ui' }, args => ({ contents:
      args.path.endsWith('authStore') ? 'export const useAuthStore = globalThis.__emailUi.useAuthStore;'
        : args.path.endsWith('themeStore') ? 'export const useThemeStore = globalThis.__emailUi.useThemeStore;'
        : args.path.endsWith('supabase') ? `export default globalThis.__emailUi.supabase; export const createPasswordRecoveryClient = () => ({ client: globalThis.__emailUi.recoveryClient, async close(pending) { await Promise.allSettled(pending.filter(Boolean)); await globalThis.__emailUi.recoveryClient.auth.signOut({scope:'local'}); await globalThis.__emailUi.recoveryClient.auth.dispose(); } });`
        : `const React = require('react'); export const motion = new Proxy({}, { get: (_, tag) => ({children, initial, animate, exit, transition, ...props}) => React.createElement(tag, props, children) });`,
      loader: 'js', resolveDir: process.cwd(),
    }));
  } }],
});
const module = { exports: {} };
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
const { App } = module.exports;

beforeEach(() => { storage.clear(); local.clear(); calls = []; session = null; recoverySession = null; recoveryEmail = 'rider@example.test'; failRecoveryUpdate = false; loginError = ''; state.user = null; setLocation('/'); });
async function mount(path) { setLocation(path); let r; await act(async () => { r = TestRenderer.create(React.createElement(React.StrictMode, null, React.createElement(App, { path }))); }); return r; }
async function dispose(r) { await act(async () => r.unmount()); await new Promise(resolve => setTimeout(resolve, 5)); }
const text = r => JSON.stringify(r.toJSON());
async function change(node, value) { await act(async () => node.props.onChange({ target: { name: node.props.name, value } })); }
async function check(node) { await act(async () => node.props.onChange({ target: { checked: true } })); }
async function submit(r) { await act(async () => r.root.findByType('form').props.onSubmit({ preventDefault() {} })); }
async function click(node) { await act(async () => node.props.onClick({ preventDefault() {} })); }

test('rider signup uses email and password; an optional phone is only contact metadata', async () => {
  const r = await mount('/auth/signup?role=rider');
  try {
    await change(r.root.findByProps({ name: 'email' }), 'rider@example.test');
    await click(r.root.findAllByType('button').find(b => b.children.join('').includes('Continue with Email')));
    await change(r.root.findByProps({ name: 'name' }), 'A Rider');
    await change(r.root.findByProps({ name: 'phone' }), '+233123');
    await change(r.root.findByProps({ name: 'password' }), 'long-password');
    await change(r.root.findByProps({ name: 'confirmPassword' }), 'long-password');
    await change(r.root.findByProps({ name: 'vehiclePlate' }), 'GH-1');
    await check(r.root.findByProps({ type: 'checkbox' }));
    await submit(r);
    const request = calls.find(c => c[0] === 'signup')[1];
    assert.equal(request.email, 'rider@example.test'); assert.equal(request.password, 'long-password');
    assert.equal(request.phone, undefined); assert.equal(request.options.data.contact_phone, '+233123');
    assert.match(request.options.emailRedirectTo, /auth\/confirm\?role=rider$/);
    assert.match(text(r), /confirmation link/); assert.equal(state.user, null);
  } finally { await dispose(r); }
});

test('signup confirmation closes its link session before asking for password sign-in', async () => {
  session = user('signup');
  const r = await mount('/auth/confirm?role=rider');
  try {
    assert.match(text(r), /Email confirmed/); assert.equal(session, null); assert.equal(state.user, null);
    assert.equal(calls.filter(c => c[0] === 'rpc' && c[1] === 'signup_confirmation_identity').length, 1);
    assert.equal(calls.filter(c => c[0] === 'signOut').length, 1);
  } finally { await dispose(r); }
});

test('a no-profile password login offers explicit completion and leaves no app session', async () => {
  const r = await mount('/auth/login?role=rider');
  try {
    await change(r.root.findByProps({ 'aria-label': 'Email address' }), 'rider@example.test');
    await change(r.root.findByProps({ 'aria-label': 'Password' }), 'long-password');
    await submit(r);
    assert.deepEqual(calls.find(c => c[0] === 'login'), ['login', 'rider@example.test', 'long-password', 'rider']);
    assert.match(text(r), /complete=1/); assert.equal(state.user, null);
  } finally { await dispose(r); }
});

test('completion renders only after a server-confirmed password session and submits the selected role', async () => {
  session = user('password');
  const r = await mount('/auth/signup?role=rider&complete=1');
  try {
    assert.match(text(r), /Tell us a little more about you/);
    assert.equal(r.root.findByProps({ name: 'email' }).props.value, 'rider@example.test');
    assert.equal(r.root.findByProps({ name: 'phone' }).props.value, '+233123');
    assert.equal(r.root.findAllByProps({ name: 'password' }).length, 0);
    await check(r.root.findByProps({ type: 'checkbox' })); await submit(r);
    assert.match(text(r), /Verification page/);
    assert.equal(calls.filter(c => c[0] === 'rpc' && c[1] === 'password_registration_identity').length, 1);
    assert.equal(calls.find(c => c[0] === 'completeRider')[1].email, 'rider@example.test');
  } finally { await dispose(r); }
});

test('confirmation, recovery, Google or absent sessions cannot use the password-completion form', async () => {
  for (const method of ['signup', 'recovery', 'google', 'absent']) {
    session = method === 'absent' ? null : user(method);
    const r = await mount('/auth/signup?role=rider&complete=1');
    try {
      assert.match(text(r), /Sign in with your email and password/);
      assert.doesNotMatch(text(r), /Tell us a little more about you/);
      assert.ok(!calls.some(c => c[0] === 'completeRider'));
    } finally { await dispose(r); }
  }
});

test('failed Google-only password sign-in shows the exact accepted message', async () => {
  loginError = 'This account uses Google. Sign in with Google.';
  const r = await mount('/auth/login?role=customer');
  try {
    await change(r.root.findByProps({ 'aria-label': 'Email address' }), 'google@example.test');
    await change(r.root.findByProps({ 'aria-label': 'Password' }), 'wrong-password');
    await submit(r);
    assert.equal(r.root.findByProps({ role: 'alert' }).children.join(''), 'This account uses Google. Sign in with Google.');
    assert.deepEqual(calls.find(c => c[0] === 'login'), ['login', 'google@example.test', 'wrong-password', 'customer']);
  } finally { await dispose(r); }
});

const recoveryCallback = role => `/auth/set-password?role=${role}#type=recovery&access_token=temporary-access&refresh_token=temporary-refresh`;

test('manager recovery returns to the manager login without restricting the Auth email request', async () => {
  const r = await mount('/auth/password?role=customer&from=manager');
  try {
    assert.equal(r.root.findByProps({ href: '/manager/login' }).children.join(''), 'Back to sign in');
    await change(r.root.findByProps({ 'aria-label': 'Email address' }), 'support.deliveryboysgh@gmail.com');
    await submit(r);
    assert.deepEqual(calls.find(c => c[0] === 'fetch')[2], { action: 'request', email: 'support.deliveryboysgh@gmail.com', role: 'customer', from: 'manager' });
  } finally { await dispose(r); }
  recoveryEmail = 'support.deliveryboysgh@gmail.com';
  const callback = await mount('/auth/set-password?role=customer&from=manager#type=recovery&access_token=temporary-access&refresh_token=temporary-refresh');
  try {
    assert.equal(callback.root.findByProps({ href: '/manager/login' }).children.join(''), 'Go to sign in');
    assert.equal(location.search, '?role=customer&from=manager');
  } finally { await dispose(callback); }
});

test('invalid or expired manager recovery links keep manager sign-in and retry navigation', async () => {
  for (const path of [
    '/auth/set-password?role=customer&from=manager',
    '/auth/set-password?role=customer&from=manager#type=signup&access_token=x&refresh_token=y',
  ]) {
    const r = await mount(path);
    try {
      assert.match(text(r), /could not be verified/);
      assert.equal(r.root.findByProps({ href: '/manager/login' }).children.join(''), 'Go to sign in');
      assert.equal(r.root.findByProps({ href: '/auth/password?role=customer&from=manager' }).children.join(''), 'Request another link');
      assert.equal(calls.some(c => c[0] === 'updateUser'), false);
    } finally { await dispose(r); }
  }
});

test('changed-email recovery works across browsers without replacing the app session or binding a profile', async () => {
  state.user = { id: 'other-profile', role: 'customer' };
  session = user('password', { id: 'different-auth', email: 'different@example.test' });
  let r = await mount('/auth/password?role=rider');
  try {
    await change(r.root.findByProps({ 'aria-label': 'Email address' }), 'changed@example.test');
    await submit(r);
    const request = calls.find(c => c[0] === 'fetch')[2];
    assert.deepEqual(request, { action: 'request', email: 'changed@example.test', role: 'rider' });
    assert.match(text(r), /check your inbox/);
    assert.equal(session.id, 'different-auth'); assert.equal(state.user.id, 'other-profile');
  } finally { await dispose(r); }
  // No verifier or state from the initiating browser is needed.
  storage.clear(); local.clear(); recoveryEmail = 'changed@example.test';
  r = await mount(recoveryCallback('rider'));
  try {
    assert.match(text(r), /Setting a password for/);
    assert.match(text(r), /changed@example.test/);
    assert.equal(location.hash, ''); assert.equal(location.search, '?role=rider');
    await change(r.root.findByProps({ 'aria-label': 'New password' }), 'new-password');
    await change(r.root.findByProps({ 'aria-label': 'Confirm password' }), 'new-password');
    // Even if the ordinary app session changes, only the isolated recovery
    // account receives this password.
    session = user('password', { id: 'newer-auth', email: 'newer@example.test' });
    await submit(r);
    assert.deepEqual(calls.find(c => c[0] === 'updateUser'), ['updateUser', { password: 'new-password' }]);
    assert.deepEqual(calls.find(c => c[0] === 'updateTarget'), ['updateTarget', 'auth-1']);
    assert.equal(calls.some(c => c[0] === 'rpc' && ['password_setup_identity', 'claim_legacy_profile', 'link_auth_user'].includes(c[1])), false);
    assert.match(text(r), /Your password is saved/); assert.equal(recoverySession, null);
    assert.equal(session.id, 'newer-auth'); assert.equal(state.user.id, 'other-profile');
  } finally { await dispose(r); }
});

test('missing or non-recovery link fragments never show a password form', async () => {
  for (const path of ['/auth/set-password?role=rider', '/auth/set-password?role=rider#type=signup&access_token=x&refresh_token=y']) {
    const r = await mount(path);
    try {
      assert.match(text(r), /could not be verified/);
      assert.equal(r.root.findAllByProps({ 'aria-label': 'New password' }).length, 0);
      assert.equal(calls.some(c => c[0] === 'updateUser'), false);
    } finally { await dispose(r); }
  }
});

test('a valid Auth recovery is not blocked by a held or changed application profile', async () => {
  recoveryEmail = 'held@example.test';
  const r = await mount(recoveryCallback('rider'));
  try {
    assert.match(text(r), /Setting a password for/);
    await change(r.root.findByProps({ 'aria-label': 'New password' }), 'new-password');
    await change(r.root.findByProps({ 'aria-label': 'Confirm password' }), 'new-password');
    recoverySession.email = 'changed-again@example.test';
    await submit(r);
    assert.match(text(r), /Your password is saved/);
    assert.equal(calls.some(c => c[0] === 'rpc'), false);
  } finally { await dispose(r); }
});

test('a failed recovery update offers a new link and a later link can succeed', async () => {
  let r = await mount(recoveryCallback('rider'));
  try {
    await change(r.root.findByProps({ 'aria-label': 'New password' }), 'new-password');
    await change(r.root.findByProps({ 'aria-label': 'Confirm password' }), 'new-password');
    failRecoveryUpdate = true;
    await submit(r);
    assert.match(text(r), /Could not set your password/);
    assert.match(text(r), /Request another link/);
    assert.equal(recoverySession, null);
  } finally { await dispose(r); }
  failRecoveryUpdate = false;
  r = await mount(recoveryCallback('rider'));
  try {
    await change(r.root.findByProps({ 'aria-label': 'New password' }), 'new-password');
    await change(r.root.findByProps({ 'aria-label': 'Confirm password' }), 'new-password');
    await submit(r);
    assert.match(text(r), /Your password is saved/);
    assert.deepEqual(calls.filter(c => c[0] === 'updateTarget'), [['updateTarget', 'auth-1'], ['updateTarget', 'auth-1']]);
  } finally { await dispose(r); }
});
