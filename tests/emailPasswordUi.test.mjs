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
let session, recoverySession, recoveryProfileId, failRecoveryUpdate, calls, setupAction;
globalThis.fetch = async (url, options) => {
  const body = JSON.parse(options.body);
  calls.push(['fetch', url, body]);
  return { ok: true, async json() { return body.action === 'request'
    ? { message: 'If an eligible profile exists, check your inbox.' }
    : { access_token: 'temporary-access', refresh_token: 'temporary-refresh' }; } };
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
    async setSession(tokens) { calls.push(['setSession', tokens]); recoverySession = user('recovery'); return { error: null }; },
    async getUser() { calls.push(['recoveryGetUser']); return { data: { user: recoverySession }, error: null }; },
    async updateUser(args) { calls.push(['updateUser', args]); calls.push(['updateTarget', recoverySession?.id]); return { data: { user: recoverySession }, error: failRecoveryUpdate ? new Error('temporary failure') : null }; },
    async signOut() { calls.push(['recoverySignOut']); recoverySession = null; return { error: null }; },
  },
  async rpc(name, params) {
    calls.push(['rpc', name, params]);
    if (name === 'password_setup_identity') return { data: recoverySession?.method === 'recovery' && setupAction !== 'denied'
      ? [{ auth_user_id: recoverySession.id, email: recoverySession.email, profile_id: recoveryProfileId }] : [], error: null };
    throw new Error(`Unexpected recovery RPC ${name}`);
  },
};
const state = {
  user: null,
  clearAppSession() { calls.push(['clearApp']); state.user = null; },
  async loginWithPassword(email, password, role) { calls.push(['login', email, password, role]); session = user('password', { email }); return false; },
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
        : args.path.endsWith('supabase') ? 'export default globalThis.__emailUi.supabase; export const createPasswordRecoveryClient = () => globalThis.__emailUi.recoveryClient;'
        : `const React = require('react'); export const motion = new Proxy({}, { get: (_, tag) => ({children, initial, animate, exit, transition, ...props}) => React.createElement(tag, props, children) });`,
      loader: 'js', resolveDir: process.cwd(),
    }));
  } }],
});
const module = { exports: {} };
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
const { App } = module.exports;

beforeEach(() => { storage.clear(); local.clear(); calls = []; session = null; recoverySession = null; recoveryProfileId = 'profile-1'; failRecoveryUpdate = false; setupAction = 'recovery'; state.user = null; setLocation('/'); });
async function mount(path) { setLocation(path); let r; await act(async () => { r = TestRenderer.create(React.createElement(React.StrictMode, null, React.createElement(App, { path }))); }); return r; }
async function dispose(r) { await act(async () => r.unmount()); }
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

test('linked recovery sends a generic request, verifies the link, and never binds a profile or opens an app session', async () => {
  let r = await mount('/auth/password?role=rider');
  let request;
  try {
    await change(r.root.findByProps({ 'aria-label': 'Email address' }), 'rider@example.test');
    await submit(r);
    request = calls.find(c => c[0] === 'fetch')[2];
    assert.equal(request.email, 'rider@example.test'); assert.equal(request.password, undefined); assert.equal(request.phone, undefined);
    assert.ok(!calls.some(c => c[0] === 'rpc' && ['password_setup_action', 'prepare_password_recovery'].includes(c[1])));
    assert.match(text(r), /check your inbox/);
  } finally { await dispose(r); }
  const callback = `/auth/set-password?role=rider&flow=${request.flow}&code=auth-code`;
  r = await mount(callback);
  try {
    assert.match(text(r), /Setting a password for/);
    assert.equal(location.hash, ''); assert.equal(location.search, '?role=rider');
    await change(r.root.findByProps({ 'aria-label': 'New password' }), 'new-password');
    await change(r.root.findByProps({ 'aria-label': 'Confirm password' }), 'new-password');
    // Another tab can change the ordinary app session without changing this
    // isolated recovery client's target.
    session = user('password', { id: 'different-auth', email: 'different@example.test' });
    await submit(r);
    assert.deepEqual(calls.find(c => c[0] === 'updateUser'), ['updateUser', { password: 'new-password' }]);
    assert.deepEqual(calls.find(c => c[0] === 'updateTarget'), ['updateTarget', 'auth-1']);
    assert.equal(calls.some(c => c[0] === 'rpc' && ['claim_legacy_profile','link_auth_user'].includes(c[1])), false);
    assert.match(text(r), /Your password is saved/); assert.equal(recoverySession, null);
    assert.equal(session.id, 'different-auth'); assert.equal(state.user, null);
  } finally { await dispose(r); }
  r = await mount(callback); // same browser verifier was consumed
  try { assert.match(text(r), /could not be verified/); assert.equal(r.root.findAllByProps({ 'aria-label': 'New password' }).length, 0); }
  finally { await dispose(r); }
});

test('setup request shows the same message for an eligible, missing, or review account', async () => {
  const outputs = [];
  for (const outcome of ['recovery', 'unavailable', 'review']) {
    setupAction = outcome;
    const r = await mount('/auth/password?role=rider');
    try {
      await change(r.root.findByProps({ 'aria-label': 'Email address' }), `${outcome}@example.test`);
      await submit(r);
      outputs.push(r.root.findByProps({ role: 'status' }).children.join(''));
    } finally { await dispose(r); }
  }
  assert.equal(new Set(outputs).size, 1);
});


test('a held profile cannot use a recovery session to show a password form or bind an account', async () => {
  setupAction = 'denied';
  let r = await mount('/auth/password?role=rider');
  let request;
  try {
    await change(r.root.findByProps({ 'aria-label': 'Email address' }), 'held@example.test');
    await submit(r);
    request = calls.find(c => c[0] === 'fetch')[2];
  } finally { await dispose(r); }
  r = await mount(`/auth/set-password?role=rider&flow=${request.flow}&code=auth-code`);
  try {
    assert.match(text(r), /Account needs review/);
    assert.equal(r.root.findAllByProps({ 'aria-label': 'New password' }).length, 0);
    assert.equal(calls.some(c => c[0] === 'updateUser' || (c[0] === 'rpc' && ['claim_legacy_profile','link_auth_user'].includes(c[1]))), false);
    assert.equal(recoverySession, null);
  } finally { await dispose(r); }
});


test('a failed password update offers another link and the same login can retry', async () => {
  async function requestLink() {
    const r = await mount('/auth/password?role=rider');
    try {
      await change(r.root.findByProps({ 'aria-label': 'Email address' }), 'rider@example.test');
      await submit(r);
      return calls.filter(c => c[0] === 'fetch' && c[2].action === 'request').at(-1)[2];
    } finally { await dispose(r); }
  }
  const first = await requestLink();
  let r = await mount(`/auth/set-password?role=rider&flow=${first.flow}&code=first-code`);
  try {
    await change(r.root.findByProps({ 'aria-label': 'New password' }), 'new-password');
    await change(r.root.findByProps({ 'aria-label': 'Confirm password' }), 'new-password');
    failRecoveryUpdate = true;
    await submit(r);
    assert.match(text(r), /Could not set your password/);
    assert.match(text(r), /Request another link/);
    assert.ok(r.root.findAllByType('a').some(a => a.props.href === '/auth/password?role=rider'));
    assert.equal(recoverySession, null);
  } finally { await dispose(r); }
  const retry = await requestLink();
  assert.notEqual(retry.flow, first.flow);
  failRecoveryUpdate = false;
  r = await mount(`/auth/set-password?role=rider&flow=${retry.flow}&code=second-code`);
  try {
    await change(r.root.findByProps({ 'aria-label': 'New password' }), 'new-password');
    await change(r.root.findByProps({ 'aria-label': 'Confirm password' }), 'new-password');
    await submit(r);
    assert.match(text(r), /Your password is saved/);
    assert.deepEqual(calls.filter(c => c[0] === 'updateTarget'), [['updateTarget', 'auth-1'], ['updateTarget', 'auth-1']]);
    assert.equal(calls.some(c => c[0] === 'rpc' && ['claim_legacy_profile','link_auth_user'].includes(c[1])), false);
  } finally { await dispose(r); }
});

test('a changed profile binding after the recovery link was checked is rejected before updating the password', async () => {
  let r = await mount('/auth/password?role=rider');
  let request;
  try {
    await change(r.root.findByProps({ 'aria-label': 'Email address' }), 'rider@example.test');
    await submit(r);
    request = calls.find(c => c[0] === 'fetch')[2];
  } finally { await dispose(r); }
  r = await mount(`/auth/set-password?role=rider&flow=${request.flow}&code=auth-code`);
  try {
    await change(r.root.findByProps({ 'aria-label': 'New password' }), 'new-password');
    await change(r.root.findByProps({ 'aria-label': 'Confirm password' }), 'new-password');
    recoveryProfileId = 'different-profile';
    await submit(r);
    assert.match(text(r), /could not be verified/);
    assert.equal(calls.some(c => c[0] === 'updateUser'), false);
  } finally { await dispose(r); }
});
