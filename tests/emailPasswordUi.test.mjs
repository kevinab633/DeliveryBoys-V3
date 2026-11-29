import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const storage = new Map();
globalThis.sessionStorage = { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: k => storage.delete(k) };
globalThis.window = { location: { origin: 'https://example.test' } };
let session, calls, setupAction;
const user = (method, overrides = {}) => ({ id: 'auth-1', email: 'rider@example.test', email_confirmed_at: 'yes', method, user_metadata: { full_name: 'A Rider', contact_phone: '+233123', vehicle_type: 'car', vehicle_plate: 'GH-1' }, ...overrides });
const supabase = {
  auth: {
    async getUser() { calls.push(['getUser']); return { data: { user: session }, error: null }; },
    async signOut() { calls.push(['signOut']); session = null; return { error: null }; },
    async signInWithOAuth() { calls.push(['google']); return { error: null }; },
    async signUp(args) { calls.push(['signup', args]); return { data: { session: null, user: { id: 'auth-1' } }, error: null }; },
    async signInWithOtp(args) { calls.push(['email-link', args]); return { data: { session: null }, error: null }; },
    async resetPasswordForEmail(...args) { calls.push(['recovery', ...args]); return { data: {}, error: null }; },
    async updateUser(args) { calls.push(['updateUser', args]); return { data: { user: session }, error: null }; },
  },
  async rpc(name, params) {
    calls.push(['rpc', name, params]);
    if (name === 'password_setup_action') return { data: setupAction, error: null };
    if (name === 'password_registration_identity') return { data: session?.method === 'password' ? [{ auth_user_id: session.id, email: session.email }] : [], error: null };
    if (name === 'signup_confirmation_identity') return { data: session?.method === 'signup' ? [{ auth_user_id: session.id, email: session.email }] : [], error: null };
    if (name === 'password_setup_identity') return { data: session && ['signup', 'recovery'].includes(session.method) ? [{ auth_user_id: session.id, email: session.email }] : [], error: null };
    throw new Error(`Unexpected RPC ${name}`);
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
globalThis.__emailUi = { supabase, useAuthStore, useThemeStore };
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
        : args.path.endsWith('supabase') ? 'export default globalThis.__emailUi.supabase;'
        : `const React = require('react'); export const motion = new Proxy({}, { get: (_, tag) => ({children, initial, animate, exit, transition, ...props}) => React.createElement(tag, props, children) });`,
      loader: 'js', resolveDir: process.cwd(),
    }));
  } }],
});
const module = { exports: {} };
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
const { App } = module.exports;

beforeEach(() => { storage.clear(); calls = []; session = null; setupAction = 'signup'; state.user = null; });
async function mount(path) { let r; await act(async () => { r = TestRenderer.create(React.createElement(React.StrictMode, null, React.createElement(App, { path }))); }); return r; }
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

test('legacy setup sends only a link and requires a verified link before saving a new password', async () => {
  let r = await mount('/auth/password?role=rider');
  try {
    await change(r.root.findByProps({ 'aria-label': 'Email address' }), 'rider@example.test');
    await submit(r);
    const link = calls.find(c => c[0] === 'email-link')[1];
    assert.equal(link.email, 'rider@example.test'); assert.equal(link.password, undefined); assert.equal(link.phone, undefined);
    assert.match(text(r), /check your inbox/);
  } finally { await dispose(r); }
  session = user('signup');
  r = await mount('/auth/set-password?role=rider');
  try {
    assert.match(text(r), /Setting a password for/);
    await change(r.root.findByProps({ 'aria-label': 'New password' }), 'new-password');
    await change(r.root.findByProps({ 'aria-label': 'Confirm password' }), 'new-password');
    await submit(r);
    assert.deepEqual(calls.find(c => c[0] === 'updateUser'), ['updateUser', { password: 'new-password' }]);
    assert.match(text(r), /Your password is saved/); assert.equal(session, null); assert.equal(state.user, null);
  } finally { await dispose(r); }
});
