import { env } from 'cloudflare:workers';
import { site } from './site';

// Local preview only (npm run local): the captcha check and emails go to the local stand-in instead of
// Cloudflare and Resend. Never set LOCAL_MOCKS_URL on the live site.
const mock = env.LOCAL_MOCKS_URL;
const TURNSTILE_URL = mock ? `${mock}/mock/turnstile` : 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const RESEND_URL = mock ? `${mock}/mock/email` : 'https://api.resend.com/emails';

// Turnstile: free Cloudflare captcha (REQUIREMENTS: captcha on public forms).
export async function humanCheck(form: FormData, ip: string) {
  if (!env.TURNSTILE_SECRET) return false;
  const body = new FormData();
  body.set('secret', env.TURNSTILE_SECRET);
  body.set('response', String(form.get('cf-turnstile-response') ?? ''));
  body.set('remoteip', ip);
  const r = await fetch(TURNSTILE_URL, { method: 'POST', body });
  return Boolean(((await r.json()) as { success?: boolean }).success);
}

async function hmac(secret: string, text: string) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join(''); // hex encoding, taste-skill-ignore
}

// Emailed one-time links (privacy requests) are stored only as this hash.
export const sha256 = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, '0')).join(''); // taste-skill-ignore

// Rate limits key on a keyed hash, so raw IP addresses are never stored.
export const ipHash = (ip: string) => hmac(env.IP_HASH_SALT || 'dev-salt', ip);
// Analytics: the same visitor gets a new id every day (India date), so no one can be followed across days.
export const visitorId = async (ip: string, ua: string) =>
  (await hmac(env.IP_HASH_SALT || 'dev-salt', `visit|${ip}|${ua}|${new Date(Date.now() + 19800e3).toISOString().slice(0, 10)}`)).slice(0, 32);

// Draft preview (slice 9): a 10-minute cookie "<expiry>.<signature>" that only this server can sign.
export const PREVIEW_SECONDS = 600;
export async function previewCookie() {
  const exp = String(Date.now() + PREVIEW_SECONDS * 1000);
  return `${exp}.${await hmac(env.SUPABASE_SERVICE_ROLE_KEY, `preview:${exp}`)}`;
}
export async function previewOk(value?: string) {
  const [exp, sig] = (value ?? '').split('.');
  return Boolean(env.SUPABASE_SERVICE_ROLE_KEY && sig && Number(exp) > Date.now()
    && sig === (await hmac(env.SUPABASE_SERVICE_ROLE_KEY, `preview:${exp}`)));
}

export const clientIp = (req: Request) => req.headers.get('cf-connecting-ip') ?? '0.0.0.0';

export const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

// A form post, or null when the body isn't form data (scripts, broken clients): those get a plain 400, not a 500.
export const readForm = (request: Request) => request.formData().catch(() => null);
export const NOT_A_FORM = () => json({ error: 'Please send the form again.' }, 400);

// App emails go through Resend (REQUIREMENTS §34). Returns false when email isn't set up yet.
// Customer emails reply to the support address and name it at the end (DECISIONS D76); staff alerts don't.
// Non-transactional emails (review requests) also carry List-Unsubscribe and say how to stop them; opting out is by
// reply for now (launch-ready, phase 3).
export async function sendEmail(to: string | string[], subject: string, text: string, customer = false, optional = false) {
  const stop = optional && site.email ? '\n\nDon’t want emails like this? Reply with “unsubscribe” and we’ll stop.' : '';
  const reply = customer && site.email ? { reply_to: site.email, text: `${text}\n\nQuestions? Reply to this email or write to ${site.email}.${stop}` } : { text };
  const unsubscribe = stop ? { headers: { 'List-Unsubscribe': `<mailto:${site.email}?subject=Unsubscribe>` } } : {};
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM) return false;
  const r = await fetch(RESEND_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: env.EMAIL_FROM, to, subject, ...reply, ...unsubscribe }),
  });
  return r.ok;
}

// Maps database errors raised by submit_* functions to visitor-friendly messages.
export const dbMessage = (msg = '') =>
  msg.includes('rate_limited') ? 'Too many submissions from your network. Please try again in an hour.'
  : msg.includes('too_soon') ? 'That time is too soon. Calls and online meetings need 24 hours’ notice, in-person meetings 36 hours.'
  : msg.includes('requirements_required') ? 'Please list your requirements.'
  : msg.includes('time_required') ? 'Choose a date and a time.'
  : msg.includes('call_slot_required') ? 'Choose a date and a time for the short call.'
  : msg.includes('call_after_meeting') ? 'The call needs to be before the meeting.'
  : msg.includes('consent_required') ? 'Please tick to agree to the Privacy Policy.'
  : msg.includes('unknown_offering') ? 'One of the chosen services is no longer available. Please refresh and try again.'
  : 'Something went wrong on our side. Please try again, or message us on WhatsApp.';

// Security headers on every page and API answer (audit 22 Oct 2026). The policy allows this site, Supabase
// (data and sign-in), Cloudflare Turnstile and Cloudflare Web Analytics (cookie-less beacon, D131); images may be
// any https address staff enter in /admin.
// Inline scripts and styles stay allowed: Astro inlines small ones, and the theme is set before first paint.
export const securityHeaders = (supabaseUrl: string): Record<string, string> => ({
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com https://static.cloudflareinsights.com",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https:",
    "font-src 'self'",
    `connect-src 'self'${supabaseUrl ? ` ${new URL(supabaseUrl).origin}` : ''} https://cloudflareinsights.com`,
    'frame-src https://challenges.cloudflare.com',
    "frame-ancestors 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; '),
  'Strict-Transport-Security': 'max-age=86400', // 1 day while the domain is new; raise to 31536000 after 7 days without HTTPS problems (D118)
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
});

// Plain http is sent to https (HSTS only protects a visitor after their first secure visit). Not on this computer.
// Page loads on the old workers.dev address and on www go to the same page on the domain (domain move, D117);
// form posts from a tab still open on the old address go through, and branch previews stay where they are.
const OLD_HOSTS = ['protonics-web.protonicstechlabs.workers.dev', 'www.protonics.co.in'];
export const httpsRedirect = (url: URL, method = 'GET') =>
  OLD_HOSTS.includes(url.hostname) && ['GET', 'HEAD'].includes(method) ? `https://protonics.co.in${url.pathname}${url.search}`
  : url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ? `https://${url.host}${url.pathname}${url.search}` : null;
