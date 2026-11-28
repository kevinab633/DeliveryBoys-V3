import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import React, { act } from 'react';
import TestRenderer from 'react-test-renderer';
import { build } from 'esbuild';
import { requestGoogleCustomerSignup, requestGoogleRiderSignup } from '../src/lib/directSignup.ts';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const storage = new Map();
globalThis.sessionStorage = { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: k => storage.delete(k) };
globalThis.window = { location: { origin: 'https://example.test' } };
let session;
let profiles;
let calls;
let managerLinked;
let identityErrorCode;
const google = email => ({ id: 'auth-1', email, email_confirmed_at: 'yes', app_metadata: { provider: 'google' }, user_metadata: { full_name: 'Google Name' } });
const supabase = {
  auth: {
    async getUser() { calls.push('getUser'); return { data: { user: session }, error: null }; },
    async signOut() { calls.push('signOut'); session = null; return { error: null }; },
    async signInWithOAuth() { calls.push('oauth'); return { error: null }; },
  },
  async rpc(name, params) {
    calls.push([name, params]);
    if (!session?.email_confirmed_at) return { error: { code: '42501' }, data: null };
    if (name === 'my_deliveryboys_identities') return { error: { code: identityErrorCode }, data: null };
    if (name === 'my_step1_manager_identity') return { error: null, data: managerLinked ? [{ app_user_id: 'manager', app_role: 'manager' }] : [] };
    const role = name.includes('rider') ? 'rider' : 'customer';
    let row = profiles.find(p => p.role === role && p.email === session.email);
    if (name.startsWith('begin_google')) {
      if (!row && session.email === 'support.deliveryboysgh@gmail.com') return { error: { code: '42501' }, data: null };
      if (!row) {
        row = { id: `new-${role}`, role, email: session.email, name: 'Google Name', status: role === 'rider' ? 'pending' : null, availability: role === 'rider' ? 'offline' : null, onboarding_completed: false };
        profiles.push(row);
      }
      return { data: [{ profile_id: row.id, needs_onboarding: !row.onboarding_completed }], error: null };
    }
    if (!row) return { error: { code: '42501' }, data: null };
    row.name = params.p_name; row.phone = params.p_phone;
    if (role === 'rider') { row.vehicle_type = params.p_vehicle_type; row.vehicle_plate = params.p_vehicle_plate; }
    row.onboarding_completed = true;
    return { data: [row], error: null };
  },
};
const state = {
  user: null,
  allUsers: [],
  clearAppSession() { state.user = null; },
  async loginDirect(email, role, expectedId) {
    const row = profiles.find(p => p.email.toLowerCase() === email.toLowerCase() && p.role === role);
    if (!row || (expectedId && row.id !== expectedId)) return false;
    if (!row.onboarding_completed) throw new Error('Finish Google onboarding before signing in to this account.');
    state.user = row; return true;
  },
  async signupGoogleCustomer(data) { state.user = await requestGoogleCustomerSignup(supabase, data); },
  async signupGoogleRider(data) { state.user = await requestGoogleRiderSignup(supabase, data); },
  async signupDirect() { throw new Error('Unexpected direct signup'); },
  async signupRiderDirect() { throw new Error('Unexpected direct signup'); },
};
const useAuthStore = selector => selector ? selector(state) : state;
useAuthStore.getState = () => state;
useAuthStore.setState = update => Object.assign(state, typeof update === 'function' ? update(state) : update);
const useThemeStore = selector => selector({ theme: 'light' });
globalThis.__googleUi = { supabase, useAuthStore, useThemeStore, fetchById: async id => profiles.find(profile => profile.id === id) || null };
const bundle = await build({
  stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import React from 'react';
    import { MemoryRouter, Routes, Route } from 'react-router-dom';
    import { LoginPage, SignupPage } from './src/pages/Auth';
    import { VerifiedLoginPage, VerifiedSignupPage } from './src/pages/VerifiedAuth';
    export function App({path, preview}) {
      return <MemoryRouter initialEntries={[path]}><Routes>
        <Route path="/auth/login" element={preview ? <VerifiedLoginPage/> : <LoginPage/>}/>
        <Route path="/auth/signup" element={preview ? <VerifiedSignupPage/> : <SignupPage/>}/>
        <Route path="/manager/login" element={<VerifiedLoginPage manager/>}/>
        <Route path="/manager" element={<p>Manager dashboard</p>}/>
        <Route path="/" element={<p>Customer home</p>}/>
        <Route path="/book" element={<p>Booking page</p>}/>
        <Route path="/rider/verification" element={<p>Rider verification</p>}/>
        <Route path="/rider/dashboard" element={<p>Rider dashboard</p>}/>
      </Routes></MemoryRouter>;
    }
  ` },
  bundle: true, packages: 'external', platform: 'node', format: 'cjs', write: false,
  plugins: [{ name: 'ui-mocks', setup(builder) {
    builder.onResolve({ filter: /^\.\.\/(stores\/(authStore|themeStore)|lib\/(supabase|usersApi))$/ }, args => ({ path: args.path, namespace: 'ui-mock' }));
    builder.onResolve({ filter: /^framer-motion$/ }, () => ({ path: 'motion', namespace: 'ui-mock' }));
    builder.onLoad({ filter: /.*/, namespace: 'ui-mock' }, args => {
      const contents = args.path.endsWith('authStore') ? 'export const useAuthStore = globalThis.__googleUi.useAuthStore;'
        : args.path.endsWith('themeStore') ? 'export const useThemeStore = globalThis.__googleUi.useThemeStore;'
        : args.path.endsWith('supabase') ? 'export default globalThis.__googleUi.supabase;'
        : args.path.endsWith('usersApi') ? 'export const usersApi = { fetchById: (...args) => globalThis.__googleUi.fetchById(...args) };'
        : `const React = require('react'); export const motion = new Proxy({}, { get: (_, tag) => ({children, initial, animate, exit, transition, ...props}) => React.createElement(tag, props, children) });`;
      return { contents, loader: 'js', resolveDir: process.cwd() };
    });
  } }],
});
const module = { exports: {} };
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
const { App } = module.exports;

beforeEach(() => { storage.clear(); session = null; profiles = []; calls = []; state.user = null; state.allUsers = []; managerLinked = false; identityErrorCode = 'PGRST202'; });
async function mount(path, preview = false) {
  let renderer;
  await act(async () => { renderer = TestRenderer.create(React.createElement(React.StrictMode, null, React.createElement(App, { path, preview }))); });
  return renderer;
}
async function dispose(renderer) { await act(async () => renderer.unmount()); }
const text = renderer => JSON.stringify(renderer.toJSON());
async function change(node, value) { await act(async () => node.props.onChange({ target: { name: node.props.name, value } })); }
async function check(node) { await act(async () => node.props.onChange({ target: { checked: true } })); }
async function submit(renderer) { await act(async () => renderer.root.findByType('form').props.onSubmit({ preventDefault() {} })); }

test('main Google rider login creates a pending profile before the existing form and completes it', async () => {
  session = google('rider@example.test'); storage.set('db-oauth-login', 'rider');
  const renderer = await mount('/auth/login?role=rider');
  try {
    assert.equal(profiles.length, 1); assert.equal(profiles[0].status, 'pending'); assert.equal(profiles[0].onboarding_completed, false);
    assert.equal(state.user, null); assert.match(text(renderer), /Tell us a little more about you/);
    assert.equal(storage.get('db-oauth-signup'), 'rider');
    const plate = renderer.root.findByProps({ name: 'vehiclePlate' });
    await change(plate, 'GH-1');
    await check(renderer.root.findByProps({ type: 'checkbox' }));
    await submit(renderer);
    assert.match(text(renderer), /Rider verification/);
    assert.equal(profiles[0].onboarding_completed, true); assert.equal(profiles[0].status, 'pending');
    assert.equal(state.user.id, 'new-rider'); assert.equal(storage.has('db-oauth-signup'), false);
    assert.equal(calls.filter(c => Array.isArray(c) && c[0] === 'complete_google_rider_onboarding').length, 1);
  } finally { await dispose(renderer); }
});

test('Google customer signup creates before its form, survives StrictMode, and saves through the server', async () => {
  session = google('customer@example.test'); storage.set('db-oauth-signup', 'customer');
  const renderer = await mount('/auth/signup?role=customer');
  try {
    assert.equal(profiles.length, 1); assert.equal(profiles[0].onboarding_completed, false); assert.equal(state.user, null);
    assert.equal(calls.filter(c => Array.isArray(c) && c[0] === 'begin_google_customer_onboarding').length, 1);
    await change(renderer.root.findByProps({ name: 'name' }), 'Ada');
    await check(renderer.root.findByProps({ type: 'checkbox' }));
    await submit(renderer);
    assert.match(text(renderer), /Booking page/); assert.equal(state.user.name, 'Ada');
    assert.equal(profiles[0].onboarding_completed, true);
    assert.equal(calls.filter(c => Array.isArray(c) && c[0] === 'complete_google_customer_onboarding').length, 1);
  } finally { await dispose(renderer); }
});

test('existing Google customer opens without creating a second row', async () => {
  session = google('existing@example.test'); storage.set('db-oauth-login', 'customer');
  profiles = [{ id: 'existing', role: 'customer', name: 'Existing', email: session.email, onboarding_completed: true }];
  const renderer = await mount('/auth/login?role=customer');
  try { assert.match(text(renderer), /Customer home/); assert.equal(state.user.id, 'existing'); assert.equal(profiles.length, 1); }
  finally { await dispose(renderer); }
});

test('support manager email with no customer row never reaches a customer form or session', async () => {
  session = google('support.deliveryboysgh@gmail.com'); storage.set('db-oauth-login', 'customer');
  profiles = [{ id: 'manager', role: 'manager', name: 'Owner', email: session.email, onboarding_completed: true }];
  const renderer = await mount('/auth/login?role=customer');
  try {
    assert.match(text(renderer), /cannot be used for this role/); assert.equal(session, null); assert.equal(state.user, null);
    assert.deepEqual(profiles.map(p => p.role), ['manager']); assert.ok(calls.includes('signOut'));
  } finally { await dispose(renderer); }
});

test('the existing verified preview login also creates and completes a pending rider', async () => {
  session = google('preview@example.test'); storage.set('deliveryboys-google-preview', '1');
  const renderer = await mount('/auth/login?role=rider', true);
  try {
    assert.equal(profiles.length, 1); assert.equal(profiles[0].onboarding_completed, false);
    assert.match(text(renderer), /Complete your account/); assert.equal(state.user, null);
    const plate = renderer.root.findByProps({ placeholder: 'Vehicle plate number' });
    await change(plate, 'GH-2'); await check(renderer.root.findByProps({ type: 'checkbox' })); await submit(renderer);
    assert.match(text(renderer), /Rider verification/); assert.equal(state.user.status, 'pending');
    assert.equal(profiles[0].vehicle_plate, 'GH-2'); assert.equal(profiles[0].onboarding_completed, true);
  } finally { await dispose(renderer); }
});

test('verified preview manager uses the step-1 linked identity only when the older draft RPC is absent', async () => {
  session = google('support.deliveryboysgh@gmail.com'); storage.set('deliveryboys-google-preview', '1');
  profiles = [{ id: 'manager', role: 'manager', name: 'Manager', email: session.email }]; managerLinked = true;
  const renderer = await mount('/manager/login', true);
  try {
    assert.match(text(renderer), /Manager dashboard/); assert.equal(state.user.id, 'manager');
    assert.ok(calls.some(call => Array.isArray(call) && call[0] === 'my_step1_manager_identity'));
    assert.ok(!calls.some(call => Array.isArray(call) && call[0] === 'link_auth_user'));
  } finally { await dispose(renderer); }
});

test('verified preview manager never falls back on an authorization error or opens an unlinked profile', async () => {
  session = google('support.deliveryboysgh@gmail.com'); storage.set('deliveryboys-google-preview', '1');
  profiles = [{ id: 'manager', role: 'manager', name: 'Manager', email: session.email }]; identityErrorCode = '42501'; managerLinked = true;
  const first = await mount('/manager/login', true);
  try {
    assert.doesNotMatch(text(first), /Manager dashboard/); assert.equal(state.user, null);
    assert.ok(!calls.some(call => Array.isArray(call) && call[0] === 'my_step1_manager_identity'));
  } finally { await dispose(first); }
  session = google('support.deliveryboysgh@gmail.com'); storage.set('deliveryboys-google-preview', '1');
  identityErrorCode = 'PGRST202'; managerLinked = false; calls = [];
  const second = await mount('/manager/login', true);
  try {
    assert.doesNotMatch(text(second), /Manager dashboard/); assert.equal(state.user, null); assert.ok(calls.includes('signOut'));
    assert.ok(calls.some(call => Array.isArray(call) && call[0] === 'my_step1_manager_identity'));
  } finally { await dispose(second); }
});
