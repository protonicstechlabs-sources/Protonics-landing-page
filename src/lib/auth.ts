import { publicDb, serverDb } from './db';
import { keyedHash } from './server';

// Login protection helpers (DECISIONS D60–D66). The browser never talks to Supabase's password or code
// endpoints for a login any more: the site's server checks the limits first, then calls Supabase.

export type Session = { access_token: string; refresh_token: string; expires_in?: number; token_type?: string };
const sessionOf = (s: Session): Session => ({ access_token: s.access_token, refresh_token: s.refresh_token, expires_in: s.expires_in, token_type: s.token_type });

// All calls go through supabase-js, the same client the rest of the server uses (it handles the sb_publishable /
// sb_secret API keys correctly).

// Email and password through Supabase. 'bad' covers wrong passwords and unknown emails alike.
export async function passwordSignIn(email: string, password: string): Promise<{ session?: Session; result: 'ok' | 'bad' | 'unconfirmed' | 'error' }> {
  const { data, error } = await publicDb().auth.signInWithPassword({ email, password });
  if (!error && data.session) return { session: sessionOf(data.session), result: 'ok' };
  const code = `${error?.code ?? ''} ${error?.message ?? ''}`.toLowerCase();
  if (code.includes('not_confirmed') || code.includes('not confirmed')) return { result: 'unconfirmed' };
  return { result: error?.status === 400 ? 'bad' : 'error' };
}

// Who a (password-step) access token belongs to, checked by Supabase itself.
export async function userFromToken(token: string): Promise<{ id: string; email: string } | null> {
  if (!token) return null;
  const { data, error } = await publicDb().auth.getUser(token);
  return !error && data.user?.email ? { id: data.user.id, email: data.user.email } : null;
}

// After our code checks out: a code-verified Supabase session, made with the service key (Supabase sends no email).
export async function codeVerifiedSession(email: string): Promise<Session | null> {
  const { data: link, error } = await serverDb().auth.admin.generateLink({ type: 'magiclink', email });
  const token_hash = link?.properties?.hashed_token;
  if (error || !token_hash) return null;
  const { data } = await publicDb().auth.verifyOtp({ type: 'magiclink', token_hash });
  return data?.session ? sessionOf(data.session) : null;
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
