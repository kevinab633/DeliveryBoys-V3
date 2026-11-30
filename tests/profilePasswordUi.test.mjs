import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let calls = [];
const state = { user: null, updateProfile() {}, addContact() {} };
const useAuthStore = () => state;
useAuthStore.getState = () => state;
const useThemeStore = select => select({ theme: 'light' });
const supabase = {
  auth: {
    async getSession() { return { data: { session: { access_token: 'app-token' } }, error: null }; },
    async getUser(token) { calls.push(['getUser', token]); return { data: { user: { id: 'auth-1' } }, error: null }; },
  },
  async rpc(name, args) { calls.push(['rpc', name, args]); return { data: [{ profile_id: state.user.id, auth_user_id: 'auth-1', needs_onboarding: false }], error: null }; },
};
globalThis.fetch = async (url, options) => {
  calls.push(['update', String(url), options]);
  return { ok: true, status: 200, headers: { get: () => null }, async json() { return { id: 'auth-1' }; } };
};
globalThis.__profilePassword = { useAuthStore, useThemeStore, supabase };
const bundle = await build({
  stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import React from 'react'; import { MemoryRouter } from 'react-router-dom'; import Profile from './src/pages/Profile';
    export function App() { return <MemoryRouter><Profile /></MemoryRouter>; }
  ` },
  bundle: true, packages: 'external', platform: 'node', format: 'cjs', write: false,
  plugins: [{ name: 'profile-mocks', setup(builder) {
    builder.onResolve({ filter: /^\.\.\/(stores\/(authStore|themeStore)|lib\/supabase)$/ }, args => ({ path: args.path, namespace: 'profile' }));
    builder.onResolve({ filter: /^framer-motion$/ }, () => ({ path: 'motion', namespace: 'profile' }));
    builder.onLoad({ filter: /.*/, namespace: 'profile' }, args => ({ loader: 'js', resolveDir: process.cwd(), contents:
      args.path.endsWith('authStore') ? 'export const useAuthStore = globalThis.__profilePassword.useAuthStore;'
        : args.path.endsWith('themeStore') ? 'export const useThemeStore = globalThis.__profilePassword.useThemeStore;'
        : args.path.endsWith('supabase') ? `export default globalThis.__profilePassword.supabase; export const supabaseUrl = 'https://project.supabase.test'; export const supabaseAnonKey = 'public-key';`
        : `const React = require('react'); export const motion = new Proxy({}, { get: (_, tag) => ({children, initial, animate, ...props}) => React.createElement(tag, props, children) });`,
    }));
  } }],
});
const module = { exports: {} };
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
const { App } = module.exports;
beforeEach(() => { calls = []; state.user = null; });
async function mount(role) {
  state.user = { id: `${role}-1`, name: 'Test Person', email: `${role}@example.test`, role, createdAt: 1, verified: true };
  let r; await act(async () => { r = TestRenderer.create(React.createElement(React.StrictMode, null, React.createElement(App))); }); return r;
}
async function click(node) { await act(async () => node.props.onClick()); }
async function change(node, value) { await act(async () => node.props.onChange({ target: { value } })); }
async function submit(r) { await act(async () => r.root.findByType('form').props.onSubmit({ preventDefault() {} })); }

test('a signed-in customer and rider can change a password from Profile', async () => {
  for (const role of ['customer', 'rider']) {
    const r = await mount(role);
    try {
      await click(r.root.findAllByType('button').find(button => button.children.join('') === 'Change password'));
      await change(r.root.findByProps({ 'aria-label': 'Current password (if required)' }), 'old-password');
      await change(r.root.findByProps({ 'aria-label': 'New password' }), 'new-password');
      await change(r.root.findByProps({ 'aria-label': 'Confirm new password' }), 'new-password');
      await submit(r);
      assert.match(JSON.stringify(r.toJSON()), /Password changed/);
      const update = calls.filter(call => call[0] === 'update').at(-1);
      assert.equal(update[2].headers.Authorization, 'Bearer app-token');
      assert.deepEqual(JSON.parse(update[2].body), { password: 'new-password', current_password: 'old-password' });
      assert.deepEqual(calls.filter(call => call[0] === 'rpc').at(-1), ['rpc', 'resolve_delivery_identity', { p_role: role }]);
    } finally { await act(async () => r.unmount()); }
  }
});

test('mismatched passwords do not reach Auth; manager has no customer/rider form', async () => {
  let r = await mount('customer');
  try {
    await click(r.root.findAllByType('button').find(button => button.children.join('') === 'Change password'));
    await change(r.root.findByProps({ 'aria-label': 'New password' }), 'new-password');
    await change(r.root.findByProps({ 'aria-label': 'Confirm new password' }), 'different-password');
    await submit(r);
    assert.match(JSON.stringify(r.toJSON()), /Passwords do not match/);
    assert.equal(calls.some(call => call[0] === 'update'), false);
  } finally { await act(async () => r.unmount()); }
  r = await mount('manager');
  try { assert.equal(r.root.findAllByType('button').some(button => button.children.join('') === 'Change password'), false); }
  finally { await act(async () => r.unmount()); }
});
