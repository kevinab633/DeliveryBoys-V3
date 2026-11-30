import { createClient } from '@supabase/supabase-js';

// The public response never exposes the server-only account lookup.
const genericResponse = { message: 'If an eligible profile exists, check your inbox for an email link.' };
const challengePattern = /^[A-Za-z0-9_-]{43}$/;
const verifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;
const emailPattern = /^[^\s@]+@[^\s@]+$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// This token comes directly from the configured HTTPS Auth endpoint. Parsing
// it here checks the response shape and method; it is NOT signature validation.
// Supabase and the authenticated SQL RPC validate the session independently.
function recoverySession(accessToken) {
  try {
    const parts = accessToken.split('.');
    if (parts.length !== 3) return null;
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (!uuidPattern.test(claims.sub || '') || !uuidPattern.test(claims.session_id || '') ||
        !Array.isArray(claims.amr) || !claims.amr.some(entry => entry?.method === 'recovery') ||
        claims.amr.some(entry => ['password', 'oauth', 'email/signup', 'magiclink', 'otp'].includes(entry?.method))) return null;
    return claims;
  } catch { return null; }
}

function parseBody(req) {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) return {};
  return req.body;
}

export function createPasswordSetupHandler({ client, authUrl, authKey, allowedOrigin, fetchImpl = fetch }) {
  const base = new URL(authUrl);
  const configuredOrigin = new URL(allowedOrigin);
  if (base.protocol !== 'https:' || base.username || base.password ||
      configuredOrigin.protocol !== 'https:' || configuredOrigin.username || configuredOrigin.password ||
      configuredOrigin.pathname !== '/' || configuredOrigin.search || configuredOrigin.hash) {
    throw new Error('Password setup requires an exact HTTPS origin and Auth URL.');
  }
  const origin = configuredOrigin.origin;

  const authPost = async (path, body, redirectTo) => {
    const url = new URL(`/auth/v1/${path}`, base);
    if (redirectTo) url.searchParams.set('redirect_to', redirectTo);
    const response = await fetchImpl(url, {
      method: 'POST', headers: { apikey: authKey, Authorization: `Bearer ${authKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error('Password setup Auth request failed');
    return response;
  };

  return async function passwordSetup(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed.' });
    const body = parseBody(req);
    if (body.action === 'exchange') {
      try {
        if (body.ticket != null || body.claim != null || !verifierPattern.test(body.verifier || '') ||
            typeof body.code !== 'string' || !body.code || body.code.length > 512) throw new Error('Invalid link');
        const response = await authPost('token?grant_type=pkce', { auth_code: body.code, code_verifier: body.verifier });
        const session = await response.json();
        if (typeof session.access_token !== 'string' || !recoverySession(session.access_token) ||
            typeof session.refresh_token !== 'string' || !session.refresh_token) throw new Error('Invalid recovery session');
        return res.status(200).json({ access_token: session.access_token, refresh_token: session.refresh_token });
      } catch {
        return res.status(400).json({ message: 'This link could not be verified. Request a new link or contact support.' });
      }
    }

    // A malformed request, a held profile and an absent profile all receive the
    // same response. The endpoint never creates, modifies or binds a profile.
    try {
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const { role, challenge, flow } = body;
      if (body.action !== 'request' || !['customer', 'rider'].includes(role) || email.length > 320 ||
          !emailPattern.test(email) || email === 'support.deliveryboysgh@gmail.com' ||
          !challengePattern.test(challenge || '') || !uuidPattern.test(flow || '')) return res.status(200).json(genericResponse);
      const { data: action, error } = await client.rpc('prepare_password_recovery', { p_role: role, p_email: email });
      if (error || action !== 'recovery') return res.status(200).json(genericResponse);
      const redirect = new URL('/auth/set-password', origin);
      redirect.searchParams.set('role', role);
      redirect.searchParams.set('flow', flow);
      await authPost('recover', { email, code_challenge: challenge, code_challenge_method: 's256' }, redirect.toString());
    } catch {
      // Do not expose service errors or account existence to the requester.
    }
    return res.status(200).json(genericResponse);
  };
}

let handler;
export default async function passwordSetup(req, res) {
  try {
    if (!handler) {
      const authUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
      const authKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
      const allowedOrigin = process.env.PASSWORD_SETUP_ORIGIN;
      if (!authUrl || !authKey || !allowedOrigin) throw new Error('Password setup server configuration is missing');
      const client = createClient(authUrl, authKey, { auth: { persistSession: false, autoRefreshToken: false } });
      handler = createPasswordSetupHandler({ client, authUrl, authKey, allowedOrigin });
    }
    return await handler(req, res);
  } catch {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(503).json({ message: 'Password setup is temporarily unavailable. Please try again.' });
  }
}
