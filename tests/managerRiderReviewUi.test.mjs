import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import React, { act } from 'react';
import TestRenderer from 'react-test-renderer';
import { build } from 'esbuild';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const rider = { id: 'rider-1', role: 'rider', name: 'Rider', status: 'pending', availability: 'offline', vehicleType: 'car', vehiclePlate: 'AA', photoUrl: 'rider-profile-photo:v1:old' };
let calls, toasts, resolveReview, rejectReview;
const auth = {
  user: { id: 'manager-1', role: 'manager', name: 'Manager' },
  getRiders: () => [rider], getCustomers: () => [],
  loadUsers: async () => { calls.push(['refresh']); },
  approveRider: (id, snapshot) => { calls.push(['approve', id, snapshot]); return new Promise((resolve, reject) => { resolveReview = resolve; rejectReview = reject; }); },
  rejectRider: (id, snapshot) => { calls.push(['reject', id, snapshot]); return new Promise((resolve, reject) => { resolveReview = resolve; rejectReview = reject; }); },
  suspendRider: async () => {}, confirmCommissionPayment: () => {},
};
const authHook = selector => selector ? selector(auth) : auth;
const orderHook = () => ({ orders: [], getTotalRevenue: () => 0 });
const contentHook = () => ({ content: {}, updateContent() {}, pricingMode: 'auto', setPricingMode() {}, manualOverrides: {}, setManualOverride() {}, removeManualOverride() {} });
const fuelHook = selector => selector({ pricePerLitre: 10, dieselPricePerLitre: 10, updatedAt: 0, dieselUpdatedAt: 0, save: async () => ({ ok: true }) });
const discountState = { settings: {}, save: async () => ({ ok: true }) };
const discountHook = selector => selector(discountState);
globalThis.__managerReview = { authHook, orderHook, contentHook, fuelHook, discountHook, toast: value => toasts.push(value) };

const bundle = await build({
  stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import React from 'react';
    import { MemoryRouter } from 'react-router-dom';
    import ManagerDashboard from './src/pages/ManagerDashboard';
    export function App() { return <MemoryRouter initialEntries={['/manager?tab=riders&rider=rider-1']}><ManagerDashboard/></MemoryRouter>; }
  ` },
  bundle: true, packages: 'external', platform: 'node', format: 'cjs', write: false,
  plugins: [{ name: 'manager-review-mocks', setup(builder) {
    builder.onResolve({ filter: /^\.\.\/(stores\/(authStore|orderStore|themeStore|contentStore|fuelPriceStore|discountStore)|components\/(MapView|RiderVerificationEvidence|Toast))$/ }, args => ({ path: args.path, namespace: 'manager-mock' }));
    builder.onLoad({ filter: /.*/, namespace: 'manager-mock' }, args => {
      const hooks = {
        authStore: 'useAuthStore = globalThis.__managerReview.authHook',
        orderStore: 'useOrderStore = globalThis.__managerReview.orderHook',
        contentStore: 'useContentStore = globalThis.__managerReview.contentHook',
        fuelPriceStore: 'useFuelPriceStore = globalThis.__managerReview.fuelHook',
        discountStore: 'useDiscountStore = globalThis.__managerReview.discountHook',
        themeStore: "useThemeStore = selector => selector({theme:'light'})",
      };
      const key = args.path.split('/').at(-1);
      const contents = hooks[key] ? `export const ${hooks[key]};`
        : key === 'Toast' ? 'export const showToast = globalThis.__managerReview.toast;'
        : key === 'RiderVerificationEvidence' ? 'export default function Evidence(){return null;}'
        : 'export default function MapView(){return null;}';
      return { contents, loader: 'js', resolveDir: process.cwd() };
    });
  } }],
});
const module = { exports: {} };
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
const { App } = module.exports;
const findButton = (renderer, label) => renderer.root.findAllByType('button').find(button => button.children.join('') === label);
async function mount() { let renderer; await act(async () => { renderer = TestRenderer.create(React.createElement(App)); }); return renderer; }
beforeEach(() => { calls = []; toasts = []; resolveReview = undefined; rejectReview = undefined; });

test('manager refreshes the rider and waits for a confirmed review of the displayed revision', async () => {
  const renderer = await mount();
  try {
    assert.deepEqual(calls, [['refresh']]); // entering the riders tab refreshes it
    await act(async () => { findButton(renderer, 'Refresh rider').props.onClick(); });
    assert.deepEqual(calls, [['refresh'], ['refresh']]);
    await act(async () => { findButton(renderer, 'Approve').props.onClick(); await Promise.resolve(); });
    assert.deepEqual(calls.at(-1), ['approve', 'rider-1', { photoUrl: rider.photoUrl }]);
    assert.equal(findButton(renderer, 'Approve').props.disabled, true);
    assert.deepEqual(toasts, []);
    await act(async () => { resolveReview(); await Promise.resolve(); });
    assert.equal(toasts.at(-1).title, 'Rider review saved');
  } finally { await act(async () => renderer.unmount()); }
});

test('manager is not told a stale or failed review was saved', async () => {
  const renderer = await mount();
  try {
    await act(async () => { findButton(renderer, 'Approve').props.onClick(); await Promise.resolve(); });
    await act(async () => { rejectReview(new Error('Refresh and review the latest documents.')); await Promise.resolve(); });
    assert.equal(toasts.at(-1).title, 'Review not confirmed');
    assert.match(toasts.at(-1).message, /Refresh and review/);
    assert.equal(findButton(renderer, 'Approve').props.disabled, false);
  } finally { await act(async () => renderer.unmount()); }
});

test('reject waits for the server confirmation and sends the displayed evidence revision', async () => {
  const renderer = await mount();
  try {
    await act(async () => { findButton(renderer, 'Reject').props.onClick(); await Promise.resolve(); });
    assert.deepEqual(calls.at(-1), ['reject', 'rider-1', { photoUrl: rider.photoUrl }]);
    assert.equal(findButton(renderer, 'Reject').props.disabled, true);
    assert.deepEqual(toasts, []);
    await act(async () => { resolveReview(); await Promise.resolve(); });
    assert.equal(toasts.at(-1).title, 'Rider review saved');
    assert.match(toasts.at(-1).message, /rejected/);
  } finally { await act(async () => renderer.unmount()); }
});
