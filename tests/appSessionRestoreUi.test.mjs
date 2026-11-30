import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.window = { scrollTo() {} };
globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
const listeners = new Set();
const authListeners = new Set();
let state, refresh, events;
const useAuthStore = selector => React.useSyncExternalStore(
  callback => { listeners.add(callback); return () => listeners.delete(callback); },
  () => selector(state), () => selector(state),
);
useAuthStore.getState = () => state;
function setState(patch) { state = { ...state, ...patch }; for (const listener of listeners) listener(); }
const supabase = { auth: { onAuthStateChange(callback) {
  authListeners.add(callback); return { data: { subscription: { unsubscribe() { authListeners.delete(callback); } } } };
} } };
const useThemeStore = selector => selector({ theme: 'light' });
const order = { fetchOrders() {}, sweepExpiredOrders() {} };
const useOrderStore = { getState: () => order };
const useFuelPriceStore = { getState: () => ({ load() {} }) };
const useDiscountStore = { getState: () => ({ load() {} }) };
const marker = label => () => React.createElement('div', null, label);
const ui = {
  supabase, useAuthStore, useThemeStore, useOrderStore, useFuelPriceStore, useDiscountStore,
  noteAuthSessionChange: () => events.push('auth-change'),
  syncService: { init() {}, reconnectIfNeeded() {} }, requestNotifyPermission() {}, subscribeToPush() {},
  PageSkeleton: marker('Checking session'), Navbar: marker('Navbar'), Footer: marker('Footer'),
  Toast: marker('Toast'), CookieConsent: marker('Cookies'), DebugErrorBoundary: ({ children }) => children,
  ManagerOnly: ({ children }) => children,
};
globalThis.__appSessionUi = ui;
const bundle = await build({
  stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import React from 'react'; import { MemoryRouter } from 'react-router-dom';
    import { AppContent, AppRoutes } from './src/App';
    export function TestApp({ path='/book', routed=true }) { return <MemoryRouter initialEntries={[path]}>{routed ? <AppRoutes/> : <AppContent/>}</MemoryRouter>; }
  ` },
  bundle: true, packages: 'external', platform: 'node', format: 'cjs', write: false,
  define: { 'import.meta.env.DEV': 'false', 'import.meta.env.VITE_VERIFIED_AUTH_PREVIEW': 'undefined' },
  plugins: [{ name: 'app-session-mocks', setup(builder) {
    builder.onResolve({ filter: /^\.(\/pages\/|\/components\/|\/stores\/|\/lib\/)/ }, args =>
      args.importer.endsWith('/src/App.tsx') ? { path: args.path, namespace: 'app-mock' } : null);
    builder.onResolve({ filter: /^framer-motion$/ }, () => ({ path: 'motion', namespace: 'app-mock' }));
    builder.onLoad({ filter: /.*/, namespace: 'app-mock' }, args => {
      const p = args.path; let contents;
      if (p.startsWith('./stores/')) {
        const names = { themeStore: 'useThemeStore', authStore: 'useAuthStore', orderStore: 'useOrderStore', fuelPriceStore: 'useFuelPriceStore', discountStore: 'useDiscountStore' };
        const n = names[p.split('/').at(-1)]; contents = `export const ${n} = globalThis.__appSessionUi.${n};`;
        if (n === 'useAuthStore') contents += 'export const noteAuthSessionChange = globalThis.__appSessionUi.noteAuthSessionChange;';
      } else if (p.startsWith('./lib/')) {
        const n = p.split('/').at(-1); contents = n === 'supabase' ? 'export default globalThis.__appSessionUi.supabase;'
          : n === 'syncService' ? 'export const syncService = globalThis.__appSessionUi.syncService;'
          : n === 'browserNotify' ? 'export const requestNotifyPermission = globalThis.__appSessionUi.requestNotifyPermission;'
          : 'export const subscribeToPush = globalThis.__appSessionUi.subscribeToPush;';
      } else if (p === 'motion') {
        contents = `const React = require('react'); export const AnimatePresence = ({children}) => children; export const MotionConfig = ({children}) => children; export const motion = new Proxy({}, {get: (_,tag) => ({children,initial,animate,exit,transition,...props}) => React.createElement(tag,props,children)});`;
      } else if (p.startsWith('./components/')) {
        const n = p.split('/').at(-1);
        if (n === 'Skeleton') contents = 'export const PageSkeleton = globalThis.__appSessionUi.PageSkeleton;';
        else if (n === 'DebugBanner') contents = 'export const DebugErrorBoundary = globalThis.__appSessionUi.DebugErrorBoundary;';
        else contents = `export default globalThis.__appSessionUi.${n === 'Toast' ? 'Toast' : n};`;
      } else {
        const n = p.split('/').at(-1); const React = 'const React=require("react");';
        if (n === 'Auth') contents = React + `export const LoginPage=()=>React.createElement('div',null,'Login page'); export const SignupPage=LoginPage; export const ManagerLoginPage=LoginPage;`;
        else if (n === 'VerifiedAuth') contents = React + `export const VerifiedLoginPage=()=>React.createElement('div',null,'Login page'); export const VerifiedSignupPage=VerifiedLoginPage;`;
        else if (n === 'PasswordSetup') contents = React + `export const RequestPasswordPage=()=>React.createElement('div',null,'Recovery request'); export const SetPasswordPage=()=>React.createElement('div',null,'Recovery callback'); export const ConfirmEmailPage=()=>null;`;
        else contents = React + `export default ()=>React.createElement('div',null,${JSON.stringify(n === 'Book' ? 'Protected booking page' : n)});`;
      }
      return { contents, loader: 'js', resolveDir: process.cwd() };
    });
  } }],
});
const module = { exports: {} };
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
const { TestApp } = module.exports;

beforeEach(() => {
  events = []; authListeners.clear(); listeners.clear();
  state = { user: { id: 'customer-1', role: 'customer', email: 'customer@example.test' }, usersLoaded: true,
    async loadUsers() {}, async refreshCurrentUser() { return refresh(); }, clearAppSession() { setState({ user: null }); } };
});
async function mount(props = {}) { let r; await act(async () => { r = TestRenderer.create(React.createElement(TestApp, props)); }); return r; }
async function dispose(r) { await act(async () => r.unmount()); }
const text = r => JSON.stringify(r.toJSON());
const emit = event => { for (const callback of authListeners) callback(event); };

test('recovery routes render independently of app profile loading and session restoration', async () => {
  state.usersLoaded = false;
  state.loadUsers = () => { throw new Error('Recovery must not load app profiles'); };
  refresh = () => { throw new Error('Recovery must not restore an app session'); };
  const originalUser = state.user;
  for (const [path, label] of [['/auth/password?role=rider', 'Recovery request'], ['/auth/set-password/?role=rider', 'Recovery callback']]) {
    const r = await mount({ path, routed: true });
    try {
      assert.match(text(r), new RegExp(label));
      assert.equal(state.user, originalUser);
      assert.equal(authListeners.size, 1); // revision observer only; no app session restore
      assert.deepEqual(events, []);
    } finally { await dispose(r); }
  }
});

test('a persisted profile cannot render the customer route until its Auth identity is revalidated', async () => {
  let finish; refresh = () => new Promise(resolve => { finish = resolve; });
  const r = await mount();
  try {
    assert.match(text(r), /Checking session/); assert.doesNotMatch(text(r), /Protected booking page/);
    await act(async () => { finish(state.user); await Promise.resolve(); });
    assert.match(text(r), /Protected booking page/);
    await act(async () => emit('SIGNED_OUT'));
    assert.match(text(r), /Login page/); assert.equal(state.user, null); assert.deepEqual(events, ['auth-change']);
  } finally { await dispose(r); }
});

test('a failed saved-session check clears the profile before role routes render', async () => {
  refresh = async () => { throw new Error('expired'); };
  const r = await mount();
  try { assert.match(text(r), /Login page/); assert.doesNotMatch(text(r), /Protected booking page/); assert.equal(state.user, null); }
  finally { await dispose(r); }
});

test('Auth changes hide the role view while rechecking; sign-out wins over an older check', async () => {
  refresh = async () => state.user;
  const r = await mount();
  try {
    assert.match(text(r), /Protected booking page/);
    let finish; refresh = () => new Promise(resolve => { finish = resolve; });
    await act(async () => { emit('SIGNED_IN'); await new Promise(resolve => setTimeout(resolve, 5)); });
    assert.match(text(r), /Checking session/); assert.ok(finish);
    await act(async () => { emit('SIGNED_OUT'); finish(null); await Promise.resolve(); });
    assert.match(text(r), /Login page/); assert.equal(state.user, null);
    assert.deepEqual(events, ['auth-change', 'auth-change']);
  } finally { await dispose(r); }
});
