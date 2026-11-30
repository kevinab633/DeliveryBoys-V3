// Supabase Auth handles recovery by Auth email, independently of app profiles.
// The public response does not reveal whether the email exists.
const genericResponse = { message: 'If an account exists for that email, check your inbox for a recovery link.' };
const emailPattern = /^[^\s@]+@[^\s@]+$/;

export function createPasswordSetupHandler({ authUrl, authKey, allowedOrigin, fetchImpl = fetch }) {
  const base = new URL(authUrl);
  const configuredOrigin = new URL(allowedOrigin);
  if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash ||
      typeof authKey !== 'string' || !authKey ||
      configuredOrigin.protocol !== 'https:' || configuredOrigin.username || configuredOrigin.password ||
      configuredOrigin.pathname !== '/' || configuredOrigin.search || configuredOrigin.hash) {
    throw new Error('Password setup requires an exact HTTPS origin and Auth URL.');
  }
  const origin = configuredOrigin.origin;

  return async function passwordSetup(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return res.status(405).json({ message: 'Method not allowed.' });
    }
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    try {
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const { role } = body;
      if (body.action !== 'request' || !['customer', 'rider'].includes(role) || email.length > 320 || !emailPattern.test(email)) {
        return res.status(200).json(genericResponse);
      }
      // No profile lookup, pin, role check or binding occurs here. The role is
      // only used for the return-to-sign-in link. Auth decides whether an email
      // exists and sends the usual recovery email. Omitting a PKCE challenge
      // lets an owner open the mailed link in a different browser or device.
      const redirect = new URL('/auth/set-password', origin);
      redirect.searchParams.set('role', role);
      // Navigation hint only: never accept a caller-supplied redirect URL or
      // use this value to determine the account or authorize the reset.
      if (body.from === 'manager') redirect.searchParams.set('from', 'manager');
      const url = new URL('/auth/v1/recover', base);
      url.searchParams.set('redirect_to', redirect.toString());
      await fetchImpl(url, {
        method: 'POST', headers: { apikey: authKey, Authorization: `Bearer ${authKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      });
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
      const authKey = process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
        process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
      const allowedOrigin = process.env.PASSWORD_SETUP_ORIGIN;
      if (!authUrl || !authKey || !allowedOrigin) throw new Error('Password setup server configuration is missing');
      handler = createPasswordSetupHandler({ authUrl, authKey, allowedOrigin });
    }
    return await handler(req, res);
  } catch {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(503).json({ message: 'Password setup is temporarily unavailable. Please try again.' });
  }
}
