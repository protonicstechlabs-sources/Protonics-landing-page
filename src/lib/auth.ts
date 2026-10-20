import { env } from 'cloudflare:workers';
import { keyedHash } from './server';

// Login protection helpers (DECISIONS D60–D66). The browser never talks to Supabase's password or code
// endpoints for a login any more: the site's server checks the limits first, then calls Supabase.

export type Session = { access_token: string; refresh_token: string; expires_in?: number; token_type?: string };

const auth = (path: string, init: RequestInit & { service?: boolean } = {}) => {
  const key = init.service ? env.SUPABASE_SERVICE_ROLE_KEY : env.SUPABASE_ANON_KEY;
  return fetch(`${env.SUPABASE_URL}/auth/v1/${path}`, {
    ...init,
    headers: { apikey: key, 'content-type': 'application/json', ...(init.service ? { Authorization: `Bearer ${key}` } : {}), ...init.headers },
  });
};
const sessionOf = (s: Session): Session => ({ access_token: s.access_token, refresh_token: s.refresh_token, expires_in: s.expires_in, token_type: s.token_type });

// Email and password through Supabase. 'bad' covers wrong passwords and unknown emails alike.
export async function passwordSignIn(email: string, password: string): Promise<{ session?: Session; result: 'ok' | 'bad' | 'unconfirmed' | 'error' }> {
  const r = await auth('token?grant_type=password', { method: 'POST', body: JSON.stringify({ email, password }) });
  const body = (await r.json().catch(() => ({}))) as Session & { error_code?: string; msg?: string; error_description?: string };
  if (r.ok && body.access_token) return { session: sessionOf(body), result: 'ok' };
  const code = `${body.error_code ?? ''} ${body.msg ?? body.error_description ?? ''}`.toLowerCase();
  if (code.includes('not_confirmed') || code.includes('not confirmed')) return { result: 'unconfirmed' };
  return { result: r.status === 400 ? 'bad' : 'error' };
}

// Who a (password-step) access token belongs to, checked by Supabase itself.
export async function userFromToken(token: string): Promise<{ id: string; email: string } | null> {
  if (!token) return null;
  const r = await auth('user', { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) return null;
  const u = (await r.json()) as { id?: string; email?: string };
  return u.id && u.email ? { id: u.id, email: u.email } : null;
}

// After our code checks out: a code-verified Supabase session, made with the service key (Supabase sends no email).
export async function codeVerifiedSession(email: string): Promise<Session | null> {
  const link = await auth('admin/generate_link', { method: 'POST', service: true, body: JSON.stringify({ type: 'magiclink', email }) });
  const hashed = ((await link.json().catch(() => ({}))) as { hashed_token?: string; properties?: { hashed_token?: string } });
  const token_hash = hashed.hashed_token ?? hashed.properties?.hashed_token;
  if (!link.ok || !token_hash) return null;
  const v = await auth('verify', { method: 'POST', body: JSON.stringify({ type: 'magiclink', token_hash }) });
  const s = (await v.json().catch(() => ({}))) as Session;
  return v.ok && s.access_token ? sessionOf(s) : null;
}

// Keys: the email's lock key and a code's stored hash are keyed hashes; neither the address nor the code is kept.
export const emailKey = (email: string) => keyedHash(`login|${email.trim().toLowerCase()}`);
export const codeHash = (userId: string, code: string) => keyedHash(`code|${userId}|${code}`);

// A 6-digit code from the system's secure random source, without modulo bias.
export function newCode() {
  const buf = new Uint32Array(1);
  do crypto.getRandomValues(buf); while (buf[0] >= 4294000000);
  return String(buf[0] % 1000000).padStart(6, '0');
}

// Compares two hashes in constant time (same work whatever the inputs).
export function sameHash(a: string, b: string) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

export const tooMany = (minutes: number) => `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;
export const loginForm = (v: unknown) => (v === 'admin' ? 'admin' : 'customer');
