type RecoveryTokens = { type: string | null; accessToken: string | null; refreshToken: string | null };
let captured: RecoveryTokens | null = null;

// Capture and erase the implicit Auth fragment before the rest of the app
// starts. Fragments are not sent in HTTP requests, but remain readable by
// scripts and browser extensions until removed. Never persist these tokens.
function capture(): void {
  if (typeof window === 'undefined' || window.location.pathname.replace(/\/+$/, '') !== '/auth/set-password') return;
  const fragment = window.location.hash;
  const query = new URLSearchParams(window.location.search);
  if (!fragment && !query.has('code')) return;
  // Links issued by the old browser-bound PKCE draft cannot be exchanged by
  // this flow. Discard its one-time local verifier and ask for a new link.
  const oldFlow = query.get('flow');
  if (query.has('code') && oldFlow && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(oldFlow)) {
    try { window.localStorage.removeItem(`deliveryboys-password-setup:${oldFlow}`); } catch { /* storage may be disabled */ }
  }
  const values = new URLSearchParams(fragment.startsWith('#') ? fragment.slice(1) : fragment);
  captured = { type: values.get('type'), accessToken: values.get('access_token'), refreshToken: values.get('refresh_token') };
  const role = query.get('role') === 'rider' ? 'rider' : 'customer';
  const safeQuery = new URLSearchParams({ role });
  // This hint only selects a local sign-in link; never preserve arbitrary
  // return destinations or use it to decide which account is being reset.
  if (query.get('from') === 'manager') safeQuery.set('from', 'manager');
  window.history.replaceState(window.history.state, '', `${window.location.pathname}?${safeQuery}`);
}

capture();

/** Called once by the recovery screen; the in-memory value is then consumed. */
export function takePasswordRecoveryCallback(): RecoveryTokens | null {
  if (!captured) capture();
  const result = captured;
  captured = null;
  return result;
}
