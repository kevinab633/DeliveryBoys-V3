import test from 'node:test';
import assert from 'node:assert/strict';

function browser(path) {
  const store = new Map();
  let writes = 0;
  const location = new URL(path, 'https://example.test');
  const localStorage = { getItem: key => store.get(key) ?? null, setItem(key, value) { writes++; store.set(key, value); }, removeItem: key => store.delete(key) };
  const history = { state: null, replaceState(_state, _title, next) {
    const changed = new URL(next, location.origin);
    location.pathname = changed.pathname; location.search = changed.search; location.hash = changed.hash;
  } };
  globalThis.window = { location, history, localStorage };
  return { location, localStorage, store, writes: () => writes };
}

test('the recovery fragment is captured and removed at module startup, then consumed only once', async () => {
  const b = browser('/auth/set-password/?role=rider#type=recovery&access_token=access&refresh_token=refresh');
  const module = await import('../src/lib/passwordRecoveryCallback.ts?startup');
  assert.equal(b.location.hash, '');
  assert.equal(b.location.search, '?role=rider');
  assert.equal(b.writes(), 0);
  assert.deepEqual(module.takePasswordRecoveryCallback(), { type: 'recovery', accessToken: 'access', refreshToken: 'refresh' });
  assert.equal(module.takePasswordRecoveryCallback(), null);
});

test('fragment scrubbing retains only the manager navigation hint, not arbitrary destinations', async () => {
  const b = browser('/auth/set-password?role=customer&from=manager&next=https://attacker.example#type=recovery&access_token=access&refresh_token=refresh');
  const module = await import('../src/lib/passwordRecoveryCallback.ts?manager');
  assert.equal(b.location.hash, '');
  assert.equal(b.location.search, '?role=customer&from=manager');
  assert.deepEqual(module.takePasswordRecoveryCallback(), { type: 'recovery', accessToken: 'access', refreshToken: 'refresh' });
});

test('old browser-bound PKCE links are discarded, including their local verifier', async () => {
  const flow = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const b = browser(`/auth/set-password?role=customer&flow=${flow}&code=old-code`);
  b.localStorage.setItem(`deliveryboys-password-setup:${flow}`, 'old verifier');
  b.localStorage.setItem('unrelated', 'keep');
  const module = await import('../src/lib/passwordRecoveryCallback.ts?legacy');
  assert.equal(b.location.search, '?role=customer');
  assert.equal(b.store.has(`deliveryboys-password-setup:${flow}`), false);
  assert.equal(b.store.get('unrelated'), 'keep');
  assert.deepEqual(module.takePasswordRecoveryCallback(), { type: null, accessToken: null, refreshToken: null });
});
