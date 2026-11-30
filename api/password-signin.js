import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { createClient } from '@supabase/supabase-js';

const generic = 'Email or password sign-in failed. Check your credentials and try again.';
const googleOnly = 'This account uses Google. Sign in with Google.';
const limited = 'Too many sign-in attempts. Please wait 15 minutes and try again.';
const unavailable = 'Sign-in is temporarily unavailable. Please try again.';
const cookieName = '__Host-db-signin-device';
const opaquePattern = /^[A-Za-z0-9_-]{43}$/;
const emailPattern = /^[^\s@]+@[^\s@]+$/;

function hmac(secret, purpose, value, encoding = 'hex') {
  return createHmac('sha256', secret).update(`deliveryboys:${purpose}:`).update(value).digest(encoding);
}

// The token is a server-signed, host-only browser identifier, not a trusted
// hardware identity. Clearing cookies can rotate it; the IP limit also applies.
function deviceFor(req, res, secret) {
  const header = typeof req.headers?.cookie === 'string' ? req.headers.cookie : '';
  const entry = header.length <= 8192 ? header.split(';').map(s => s.trim()).find(s => s.startsWith(`${cookieName}=`)) : undefined;
  const [token, signature, extra] = (entry?.slice(cookieName.length + 1) || '').split('.');
  if (!extra && opaquePattern.test(token || '') && opaquePattern.test(signature || '')) {
    const expected = Buffer.from(hmac(secret, 'device-cookie', token, 'base64url'));
    const received = Buffer.from(signature);
    if (expected.length === received.length && timingSafeEqual(expected, received)) return token;
  }
  const next = randomBytes(32).toString('base64url');
  const signed = `${next}.${hmac(secret, 'device-cookie', next, 'base64url')}`;
  res.setHeader('Set-Cookie', `${cookieName}=${signed}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Strict`);
  return next;
}

// Canonicalize mapped IPv4 and group IPv6 by /64. A rotating IPv6 host address
// should not create an unlimited set of IP buckets on the same local network.
function ipBucket(value) {
  if (typeof value !== 'string') return null;
  const ip = value.trim();
  const family = isIP(ip);
  if (family === 4) return `v4:${ip}`;
  if (family !== 6 || ip.includes('%')) return null;
  try {
    const normalized = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
    const halves = normalized.split('::');
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    const groups = halves.length === 2 ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
    if (groups.length !== 8) return null;
    const words = groups.map(group => parseInt(group, 16));
    if (words.slice(0, 5).every(word => word === 0) && words[5] === 0xffff) {
      return `v4:${words[6] >> 8}.${words[6] & 255}.${words[7] >> 8}.${words[7] & 255}`;
    }
    return `v6:${words.slice(0, 4).map(word => word.toString(16)).join(':')}/64`;
  } catch { return null; }
}

function trustedIp(req, isVercel) {
  // Vercel supplies this header and overwrites the client value. Other hosts
  // must not trust forwarded headers. Missing/malformed platform IP fails shut.
  const value = isVercel ? req.headers?.['x-vercel-forwarded-for'] : req.socket?.remoteAddress;
  return ipBucket(value);
}

/** This is the only public provider-disclosing path. It requires an actual
 * password attempt, reserves all three limits first, and asks the private
 * guard for Google-only status only after Auth reports invalid credentials. */
export function createPasswordSignInHandler({ client, authUrl, authKey, fetchImpl = fetch, isVercel = process.env.VERCEL === '1' }) {
  const base = new URL(authUrl);
  if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash ||
      typeof authKey !== 'string' || Buffer.byteLength(authKey) < 32) {
    throw new Error('Password sign-in server configuration is invalid.');
  }

  return async function passwordSignIn(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return res.status(405).json({ message: 'Method not allowed.' });
    }
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).some(key => !['email', 'password'].includes(key)) ||
        typeof body.email !== 'string' || typeof body.password !== 'string' || !body.password || body.password.length > 1024) {
      return res.status(400).json({ message: generic });
    }
    const email = body.email.trim().toLowerCase();
    if (email.length > 320 || !emailPattern.test(email)) return res.status(400).json({ message: generic });
    const ip = trustedIp(req, isVercel);
    if (!ip) return res.status(503).json({ message: unavailable });
    const device = deviceFor(req, res, authKey);
    const args = {
      p_attempt_id: randomUUID(), p_email: email,
      p_email_key: hmac(authKey, 'email', email),
      p_device_key: hmac(authKey, 'device', device),
      p_ip_key: hmac(authKey, 'ip', ip),
    };
    const guard = async phase => {
      const { data, error } = await client.rpc('password_signin_guard', { p_phase: phase, ...args });
      if (error || !Array.isArray(data) || data.length !== 1 || typeof data[0]?.allowed !== 'boolean' ||
          typeof data[0]?.google_only !== 'boolean') throw new Error('Sign-in guard unavailable');
      return data[0];
    };
    let reserved;
    try { reserved = await guard('begin'); }
    catch { return res.status(503).json({ message: unavailable }); }
    if (!reserved.allowed) {
      res.setHeader('Retry-After', '900');
      return res.status(429).json({ message: limited });
    }

    let response;
    let payload;
    try {
      response = await fetchImpl(new URL('/auth/v1/token?grant_type=password', base), {
        method: 'POST', headers: { apikey: authKey, Authorization: `Bearer ${authKey}`,
          'Content-Type': 'application/json', 'X-Supabase-Api-Version': '2024-01-01' },
        body: JSON.stringify({ email, password: body.password }),
      });
      try { payload = await response.json(); } catch { payload = null; }
    } catch {
      try { await guard('complete'); } catch { /* expired reservations are pruned */ }
      return res.status(503).json({ message: unavailable });
    }
    const code = response.headers?.get?.('x-sb-error-code') || payload?.code || payload?.error_code;
    const invalidCredentials = response.status === 400 && code === 'invalid_credentials';
    let finished;
    try { finished = await guard(invalidCredentials ? 'failed' : 'complete'); }
    catch { finished = null; }
    if (response.ok && typeof payload?.access_token === 'string' && payload.access_token &&
        typeof payload?.refresh_token === 'string' && payload.refresh_token) {
      return res.status(200).json({ access_token: payload.access_token, refresh_token: payload.refresh_token });
    }
    if (invalidCredentials) {
      return res.status(401).json({ message: finished?.allowed && finished.google_only ? googleOnly : generic });
    }
    if (response.status === 429) {
      res.setHeader('Retry-After', '900');
      return res.status(429).json({ message: limited });
    }
    if (response.status >= 500 || response.ok) return res.status(503).json({ message: unavailable });
    return res.status(401).json({ message: generic });
  };
}

let handler;
export default async function passwordSignIn(req, res) {
  try {
    if (!handler) {
      const authUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
      const authKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (!authUrl || !authKey) throw new Error('Password sign-in server configuration is missing');
      const client = createClient(authUrl, authKey, { auth: { persistSession: false, autoRefreshToken: false } });
      handler = createPasswordSignInHandler({ client, authUrl, authKey });
    }
    return await handler(req, res);
  } catch {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(503).json({ message: unavailable });
  }
}
