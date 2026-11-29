import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import React, { act } from 'react';
import TestRenderer from 'react-test-renderer';
import { build } from 'esbuild';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const photo = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]).toString('base64')}`;
let toasts, submitted, resolveSubmission, rejectSubmission, mode, rpcCalls, revoked;
const user = status => ({ id: 'rider-1', name: 'Rider', email: 'rider@example.test', role: 'rider', status, availability: 'offline', vehicleType: 'car', vehiclePlate: 'AA' });
const state = { user: user('rejected'), updateRiderVerification: async files => { submitted.push(files); return new Promise((resolve, reject) => { resolveSubmission = resolve; rejectSubmission = reject; }); } };
const useAuthStore = selector => selector(state);
const useThemeStore = selector => selector({ theme: 'light' });
const supabase = {
  async rpc(name, params) {
    rpcCalls.push([name, params]);
    if (name === 'rider_public_profile_photo') return { data: photo, error: null };
    if (name === 'rider_verification_documents') {
      if (mode === 'denied') return { data: null, error: new Error('forbidden') };
      if (mode === 'empty') return { data: [], error: null };
      return { data: [{ national_id_path: 'private/id.jpg', selfie_path: 'private/selfie.jpg' }], error: null };
    }
    throw new Error(`Unexpected RPC ${name}`);
  },
  storage: { from() { return { async createSignedUrl(path) { return { data: { signedUrl: `https://private.test/${path}?token=short` }, error: null }; } }; } },
};
globalThis.__verificationUi = { useAuthStore, useThemeStore, supabase, toast: toast => toasts.push(toast) };
globalThis.createImageBitmap = async () => ({ width: 1200, height: 900, close() {} });
globalThis.document = { createElement() { return {
  width: 0, height: 0,
  getContext() { return { drawImage() {}, getImageData() {
    const pixels = new Uint8ClampedArray(80 * 80 * 4);
    for (let i = 0; i < pixels.length; i += 4) { const val = (i / 4) % 2 ? 180 : 80; pixels[i] = val; pixels[i + 1] = val; pixels[i + 2] = val; pixels[i + 3] = 255; }
    return { data: pixels };
  } }; },
  toDataURL() { return photo; },
}; } };
URL.createObjectURL = file => `blob:${file.name}`;
URL.revokeObjectURL = url => revoked.push(url);
const bundle = await build({
  stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import React from 'react';
    import { MemoryRouter, Route, Routes } from 'react-router-dom';
    import VerificationPage from './src/pages/Verification';
    import RiderVerificationEvidence from './src/components/RiderVerificationEvidence';
    import RiderPhoto from './src/components/RiderPhoto';
    export function VerificationApp() { return <MemoryRouter initialEntries={['/rider/verification']}><Routes>
      <Route path="/rider/verification" element={<VerificationPage/>}/>
      <Route path="/rider/dashboard" element={<p>Rider dashboard</p>}/>
    </Routes></MemoryRouter>; }
    export { RiderVerificationEvidence, RiderPhoto };
  ` },
  bundle: true, packages: 'external', platform: 'node', format: 'cjs', write: false,
  plugins: [{ name: 'verification-ui-mocks', setup(builder) {
    builder.onResolve({ filter: /^\.\.\/(stores\/(authStore|themeStore)|lib\/supabase|components\/Toast)$/ }, args => ({ path: args.path, namespace: 'verification-mock' }));
    builder.onLoad({ filter: /.*/, namespace: 'verification-mock' }, args => ({ contents:
      args.path.endsWith('authStore') ? 'export const useAuthStore = globalThis.__verificationUi.useAuthStore;'
        : args.path.endsWith('themeStore') ? 'export const useThemeStore = globalThis.__verificationUi.useThemeStore;'
        : args.path.endsWith('supabase') ? 'export default globalThis.__verificationUi.supabase;'
        : 'export const showToast = globalThis.__verificationUi.toast;', loader: 'js', resolveDir: process.cwd() }));
  } }],
});
const module = { exports: {} };
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
const { VerificationApp, RiderVerificationEvidence, RiderPhoto } = module.exports;

beforeEach(() => { toasts = []; submitted = []; resolveSubmission = null; rejectSubmission = null; mode = 'ready'; rpcCalls = []; revoked = []; state.user = user('rejected'); });
const text = renderer => JSON.stringify(renderer.toJSON());
const jpeg = name => new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9])], name, { type: 'image/jpeg' });
const png = name => new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4])], name, { type: 'image/png' });
async function mount(component) { let renderer; await act(async () => { renderer = TestRenderer.create(component); }); return renderer; }
async function dispose(renderer) { await act(async () => renderer.unmount()); }
async function chooseAll(renderer) {
  const inputs = renderer.root.findAllByType('input');
  for (const [index, file] of [[0, jpeg('id.jpg')], [2, png('selfie.png')], [4, jpeg('profile.jpg')]]) {
    await act(async () => { await inputs[index].props.onChange({ target: { files: [file], value: 'x' } }); });
  }
}

test('verification describes privacy/sign-in and waits for server confirmation before navigating', async () => {
  const renderer = await mount(React.createElement(VerificationApp));
  try {
    assert.match(text(renderer), /ID and selfie are private/); assert.match(text(renderer), /pending and offline/);
    assert.match(text(renderer), /sign in with Google/);
    await act(async () => renderer.root.findByType('button').props.onClick());
    assert.equal(toasts.at(-1).title, 'Documents needed'); assert.equal(submitted.length, 0);
    await chooseAll(renderer);
    let submission;
    await act(async () => { submission = renderer.root.findByType('button').props.onClick(); await Promise.resolve(); });
    assert.equal(submitted.length, 1); assert.equal(submitted[0].profileDataUrl, photo);
    assert.match(text(renderer), /Uploading documents/); assert.doesNotMatch(text(renderer), /Rider dashboard/);
    await act(async () => { resolveSubmission(); await submission; });
    assert.match(text(renderer), /Rider dashboard/); assert.equal(toasts.at(-1).title, 'Application submitted');
  } finally { await dispose(renderer); }
  assert.deepEqual(revoked.sort(), ['blob:id.jpg', 'blob:profile.jpg', 'blob:selfie.png']);
});

test('verification failure stays on the form; suspended riders may request review but are not approved', async () => {
  const renderer = await mount(React.createElement(VerificationApp));
  try {
    await chooseAll(renderer);
    let submission;
    await act(async () => { submission = renderer.root.findByType('button').props.onClick(); await Promise.resolve(); });
    await act(async () => { rejectSubmission(new Error('A verified sign-in is required.')); await submission; });
    assert.match(text(renderer), /Verify your account/); assert.equal(toasts.at(-1).title, 'Submission not confirmed');
    assert.match(toasts.at(-1).message, /verified sign-in/);
  } finally { await dispose(renderer); }
  state.user = user('suspended');
  const suspended = await mount(React.createElement(VerificationApp));
  try { assert.match(text(suspended), /pending and offline/); assert.equal(suspended.root.findAllByType('input').length, 6); }
  finally { await dispose(suspended); }
});

test('manager view displays private signed ID and selfie plus the separately public profile photo', async () => {
  const rider = { ...user('pending'), photoUrl: 'rider-profile-photo:v1:revision' };
  const renderer = await mount(React.createElement(RiderVerificationEvidence, { rider, dk: false }));
  try {
    const images = renderer.root.findAllByType('img').map(node => node.props.src);
    assert.equal(images.length, 3);
    assert.ok(images.includes('https://private.test/private/id.jpg?token=short'));
    assert.ok(images.includes('https://private.test/private/selfie.jpg?token=short'));
    assert.ok(images.includes(photo));
    assert.ok(rpcCalls.some(([name]) => name === 'rider_verification_documents'));
  } finally { await dispose(renderer); }
});

test('legacy customer profile photos still render and private review fails closed', async () => {
  mode = 'denied';
  const rider = { ...user('pending'), photoUrl: 'https://legacy.test/photo.jpg', nationalIdUrl: 'https://legacy.test/id.jpg' };
  const renderer = await mount(React.createElement(RiderVerificationEvidence, { rider, dk: false }));
  try {
    assert.match(text(renderer), /verified support manager sign-in/); assert.match(text(renderer), /Legacy public link/);
    assert.ok(renderer.root.findAllByType('img').some(node => node.props.src === 'https://legacy.test/photo.jpg'));
    assert.ok(!text(renderer).includes('token=short'));
  } finally { await dispose(renderer); }
  rpcCalls.length = 0;
  const customerPhoto = await mount(React.createElement(RiderPhoto, { rider, alt: 'Rider', fallback: 'No photo' }));
  try { assert.equal(customerPhoto.root.findByType('img').props.src, 'https://legacy.test/photo.jpg'); assert.deepEqual(rpcCalls, []); }
  finally { await dispose(customerPhoto); }
});

test('phone-only riders are directed to identity support rather than accidentally creating a new Google rider', async () => {
  state.user = { ...user('pending'), email: undefined };
  const renderer = await mount(React.createElement(VerificationApp));
  try {
    assert.match(text(renderer), /phone-only account needs help linking a verified identity/);
    assert.match(text(renderer), /Contact support/);
    assert.doesNotMatch(text(renderer), /sign in with Google/);
  } finally { await dispose(renderer); }
});
