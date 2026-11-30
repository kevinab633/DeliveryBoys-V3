import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import React, { act } from 'react';
import TestRenderer from 'react-test-renderer';
import { build } from 'esbuild';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const local = new Map();
const tab = new Map();
globalThis.localStorage = { getItem: key => local.get(key) ?? null, setItem: (key, value) => local.set(key, String(value)), removeItem: key => local.delete(key) };
globalThis.sessionStorage = { getItem: key => tab.get(key) ?? null, setItem: (key, value) => tab.set(key, String(value)), removeItem: key => tab.delete(key) };
globalThis.window = { localStorage: globalThis.localStorage, location: { origin: 'https://example.test' } };
const visibilityListeners = new Set();
globalThis.document = { visibilityState: 'visible', addEventListener: (_, fn) => visibilityListeners.add(fn), removeEventListener: (_, fn) => visibilityListeners.delete(fn) };

const support = 'support.deliveryboysgh@gmail.com';
const manager = { id: 'manager-row', role: 'manager', name: 'Owner', email: support, verified: true, createdAt: 1 };
const supportAuth = () => ({ id: 'support-auth', email: support, email_confirmed_at: '2026-01-01', app_metadata: { provider: 'google' } });
let session, calls, allowIdentity, wrongPassword, googleOnly, deferredRpc;
globalThis.fetch = async (url, options) => {
  assert.equal(url, '/api/password-signin');
  const credentials = JSON.parse(options.body);
  calls.push(['password', credentials]);
  if (wrongPassword) return { ok: false, status: 401, async json() { return { message: googleOnly
    ? 'This account uses Google. Sign in with Google.'
    : 'Email or password sign-in failed. Check your credentials and try again.' }; } };
  return { ok: true, status: 200, async json() { return { access_token: 'manager-access', refresh_token: 'manager-refresh' }; } };
};
const listeners = new Set();
const emit = event => { for (const listener of listeners) listener(event, session); };
const supabase = {
  auth: {
    async getUser() { calls.push(['getUser']); return { data: { user: session }, error: null }; },
    async signOut() { calls.push(['signOut']); session = null; emit('SIGNED_OUT'); return { error: null }; },
    async setSession(tokens) {
      assert.deepEqual(tokens, { access_token: 'manager-access', refresh_token: 'manager-refresh' });
      session = supportAuth(); emit('SIGNED_IN');
      return { data: { user: session, session: { access_token: tokens.access_token } }, error: null };
    },
    async signInWithOAuth(options) { calls.push(['oauth', options]); return { error: null }; },
    onAuthStateChange(listener) { listeners.add(listener); return { data: { subscription: { unsubscribe: () => listeners.delete(listener) } } }; },
  },
  async rpc(name) {
    calls.push(['rpc', name]);
    if (deferredRpc) return deferredRpc;
    return { data: allowIdentity && session?.id === 'support-auth' ? [{ app_user_id: manager.id, auth_user_id: session.id }] : [], error: null };
  },
};
const api = {
  fetchById: async id => { calls.push(['fetch', id]); return id === manager.id ? manager : null; },
  findByContact: async () => { calls.push(['direct-lookup']); return manager; },
};
const theme = selector => selector ? selector({ theme: 'light' }) : { theme: 'light' };
theme.getState = () => ({ setTheme() {} });
globalThis.__managerAccessUi = { supabase, api, theme, dashboardRenders: 0 };

const bundle = await build({
  stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import React from 'react';
    import { MemoryRouter, Routes, Route } from 'react-router-dom';
    import ManagerLoginPage from './src/pages/ManagerLogin';
    import ManagerOnly from './src/components/ManagerOnly';
    import { useAuthStore } from './src/stores/authStore';
    export { useAuthStore };
    function Dashboard() { globalThis.__managerAccessUi.dashboardRenders++; return <p>Manager dashboard</p>; }
    export function App({path}) { return <MemoryRouter initialEntries={[path]}><Routes>
      <Route path="/manager/login" element={<ManagerLoginPage />}/>
      <Route path="/manager" element={<ManagerOnly><Dashboard /></ManagerOnly>}/>
    </Routes></MemoryRouter>; }
  ` },
  bundle: true, packages: 'external', platform: 'node', format: 'cjs', write: false,
  plugins: [{ name: 'manager-access-mocks', setup(builder) {
    builder.onResolve({ filter: /^(\.\.\/lib\/(usersApi|supabase)|\.\.\/stores\/themeStore|\.\/themeStore)$/ }, args => ({ path: args.path, namespace: 'manager-access-mock' }));
    builder.onResolve({ filter: /^framer-motion$/ }, () => ({ path: 'motion', namespace: 'manager-access-mock' }));
    builder.onLoad({ filter: /.*/, namespace: 'manager-access-mock' }, args => {
      const contents = args.path.endsWith('usersApi') ? 'export const usersApi = globalThis.__managerAccessUi.api;'
        : args.path.endsWith('supabase') ? 'export default globalThis.__managerAccessUi.supabase;'
        : args.path.endsWith('themeStore') ? 'export const useThemeStore = globalThis.__managerAccessUi.theme;'
        : `const React = require('react'); export const motion = new Proxy({}, { get: (_, tag) => ({children, initial, animate, exit, transition, ...props}) => React.createElement(tag, props, children) });`;
      return { contents, loader: 'js', resolveDir: process.cwd() };
    });
  } }],
});
const module = { exports: {} };
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
const { App, useAuthStore } = module.exports;

beforeEach(() => {
  local.clear(); tab.clear(); listeners.clear(); visibilityListeners.clear();
  session = null; calls = []; allowIdentity = true; wrongPassword = false; googleOnly = false; deferredRpc = null;
  globalThis.__managerAccessUi.dashboardRenders = 0;
  useAuthStore.setState({ user: null, allUsers: [], usersLoaded: true, otpPending: null });
});
async function mount(path) { let renderer; await act(async () => { renderer = TestRenderer.create(React.createElement(React.StrictMode, null, React.createElement(App, { path }))); }); return renderer; }
async function dispose(renderer) { await act(async () => renderer.unmount()); }
const text = renderer => JSON.stringify(renderer.toJSON());
async function change(node, value) { await act(async () => node.props.onChange({ target: { value } })); }
async function submit(renderer) { await act(async () => renderer.root.findByType('form').props.onSubmit({ preventDefault() {} })); }

test('the manager form rejects any other email without a contact lookup or password attempt', async () => {
  const renderer = await mount('/manager/login');
  try {
    assert.match(text(renderer), /support.deliveryboysgh@gmail.com/);
    await change(renderer.root.findByProps({ 'aria-label': 'Manager email' }), 'imposter@example.test');
    await change(renderer.root.findByProps({ 'aria-label': 'Password' }), crypto.randomUUID());
    await submit(renderer);
    assert.match(text(renderer), /verified sign-in/);
    assert.equal(useAuthStore.getState().user, null);
    assert.ok(!calls.some(c => ['direct-lookup', 'password', 'rpc'].includes(c[0])));
  } finally { await dispose(renderer); }
});

test('password sign-in opens only the server-confirmed support manager and sign-out hides the dashboard', async () => {
  const renderer = await mount('/manager/login');
  try {
    const password = crypto.randomUUID();
    await change(renderer.root.findByProps({ 'aria-label': 'Password' }), password);
    await submit(renderer);
    assert.match(text(renderer), /Manager dashboard/);
    assert.equal(useAuthStore.getState().user.id, 'manager-row');
    assert.deepEqual(calls.find(c => c[0] === 'password'), ['password', { email: support, password }]);
    assert.ok(calls.some(c => c[0] === 'rpc' && c[1] === 'my_manager_identity'));
    assert.ok(!calls.some(c => c[0] === 'direct-lookup' || c[1] === 'link_auth_user'));
    await act(async () => { session = null; emit('SIGNED_OUT'); });
    assert.doesNotMatch(text(renderer), /Manager dashboard/);
    assert.match(text(renderer), /Verified manager sign-in is required/);
    assert.equal(useAuthStore.getState().user, null);
  } finally { await dispose(renderer); }
});

test('a failed password or rejected server identity leaves no manager session', async () => {
  const first = await mount('/manager/login');
  try {
    wrongPassword = true;
    await change(first.root.findByProps({ 'aria-label': 'Password' }), crypto.randomUUID());
    await submit(first);
    assert.match(text(first), /sign-in failed/);
    assert.equal(session, null); assert.equal(useAuthStore.getState().user, null);
  } finally { await dispose(first); }
  wrongPassword = false; allowIdentity = false;
  const second = await mount('/manager/login');
  try {
    await change(second.root.findByProps({ 'aria-label': 'Password' }), crypto.randomUUID());
    await submit(second);
    assert.match(text(second), /Account needs review/);
    assert.match(text(second), /Manager access could not be confirmed/);
    assert.equal(session, null); assert.equal(useAuthStore.getState().user, null);
  } finally { await dispose(second); }
});

test('a Google-only support account receives the exact message after a failed password attempt', async () => {
  wrongPassword = true; googleOnly = true;
  const renderer = await mount('/manager/login');
  try {
    await change(renderer.root.findByProps({ 'aria-label': 'Password' }), 'wrong-password');
    await submit(renderer);
    assert.equal(renderer.root.findByProps({ role: 'alert' }).children.join(''), 'This account uses Google. Sign in with Google.');
    assert.equal(useAuthStore.getState().user, null);
    assert.deepEqual(calls.find(c => c[0] === 'password'), ['password', { email: support, password: 'wrong-password' }]);
  } finally { await dispose(renderer); }
});

test('a cached manager role does not open the dashboard without a matching verified Auth session and RPC', async () => {
  useAuthStore.setState({ user: manager });
  const first = await mount('/manager');
  try { assert.match(text(first), /Access denied/); assert.doesNotMatch(text(first), /Manager dashboard/); }
  finally { await dispose(first); }
  useAuthStore.setState({ user: manager }); session = supportAuth(); allowIdentity = false;
  const second = await mount('/manager');
  try { assert.match(text(second), /Access denied/); assert.doesNotMatch(text(second), /Manager dashboard/); }
  finally { await dispose(second); }
});

test('an in-flight manager check cannot reopen the dashboard after sign-out', async () => {
  let resolve;
  deferredRpc = new Promise(r => { resolve = r; });
  session = supportAuth(); useAuthStore.setState({ user: manager });
  const renderer = await mount('/manager');
  try {
    assert.match(text(renderer), /Checking manager session/);
    await act(async () => { session = null; emit('SIGNED_OUT'); });
    await act(async () => { resolve({ data: [{ app_user_id: manager.id, auth_user_id: 'support-auth' }], error: null }); await Promise.resolve(); });
    assert.match(text(renderer), /Access denied/);
    assert.doesNotMatch(text(renderer), /Manager dashboard/);
  } finally { await dispose(renderer); }
});

test('Google redirect and StrictMode callback use the same server-confirmed manager flow', async () => {
  const first = await mount('/manager/login');
  try {
    const button = first.root.findAllByType('button').find(b => b.children.join('') === 'Continue with Google');
    await act(async () => { await button.props.onClick(); });
    assert.equal(tab.get('db-oauth-manager'), '1');
    assert.deepEqual(calls.find(c => c[0] === 'oauth'), ['oauth', { provider: 'google', options: { redirectTo: 'https://example.test/manager/login' } }]);
  } finally { await dispose(first); }
  session = supportAuth(); calls = [];
  const second = await mount('/manager/login');
  try {
    assert.match(text(second), /Manager dashboard/);
    assert.equal(useAuthStore.getState().user.id, 'manager-row');
    assert.equal(tab.has('db-oauth-manager'), false);
    assert.equal(calls.filter(c => c[0] === 'fetch').length, 1); // one callback despite StrictMode
    assert.ok(!calls.some(c => c[0] === 'direct-lookup' || c[1] === 'link_auth_user'));
  } finally { await dispose(second); }
});

test('Google callback with the wrong account cannot open a manager profile', async () => {
  tab.set('db-oauth-manager', '1');
  session = { ...supportAuth(), id: 'other-auth', email: 'other@example.test' };
  useAuthStore.setState({ user: manager });
  const renderer = await mount('/manager/login');
  try {
    assert.match(text(renderer), /verified sign-in/);
    assert.doesNotMatch(text(renderer), /Manager dashboard/);
    assert.equal(session, null); assert.equal(useAuthStore.getState().user, null);
    assert.ok(!calls.some(c => c[0] === 'direct-lookup' || c[0] === 'rpc'));
  } finally { await dispose(renderer); }
});

test('a changed Auth account or a visible-tab recheck hides a previously verified dashboard', async () => {
  session = supportAuth(); useAuthStore.setState({ user: manager });
  const renderer = await mount('/manager');
  try {
    assert.match(text(renderer), /Manager dashboard/);
    await act(async () => {
      session = { ...supportAuth(), id: 'other-auth', email: 'other@example.test' };
      emit('SIGNED_IN');
      await new Promise(resolve => setTimeout(resolve, 5));
    });
    assert.match(text(renderer), /Access denied/);
    assert.doesNotMatch(text(renderer), /Manager dashboard/);
    session = supportAuth();
    await act(async () => {
      for (const listener of visibilityListeners) listener();
      await new Promise(resolve => setTimeout(resolve, 5));
    });
    assert.match(text(renderer), /Manager dashboard/);
    await act(async () => {
      allowIdentity = false;
      for (const listener of visibilityListeners) listener();
      await new Promise(resolve => setTimeout(resolve, 5));
    });
    assert.match(text(renderer), /Access denied/);
  } finally { await dispose(renderer); }
});

test('reintroducing the same cached manager profile never reuses an earlier allowed render', async () => {
  session = supportAuth(); useAuthStore.setState({ user: manager });
  const renderer = await mount('/manager');
  try {
    assert.match(text(renderer), /Manager dashboard/);
    await act(async () => { useAuthStore.getState().clearAppSession(); });
    assert.match(text(renderer), /Access denied/);
    const renders = globalThis.__managerAccessUi.dashboardRenders;
    let resolve;
    deferredRpc = new Promise(r => { resolve = r; });
    await act(async () => { useAuthStore.setState({ user: manager }); });
    assert.match(text(renderer), /Checking manager session/);
    assert.equal(globalThis.__managerAccessUi.dashboardRenders, renders);
    await act(async () => {
      resolve({ data: [{ app_user_id: manager.id, auth_user_id: 'support-auth' }], error: null });
      await Promise.resolve();
    });
    assert.match(text(renderer), /Manager dashboard/);
  } finally { await dispose(renderer); }
});
