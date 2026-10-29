import type { APIRoute } from 'astro';
import { configured, serverDb } from '../../../lib/db';
import { NOT_A_FORM, readForm, clientIp, humanCheck, ipHash, json } from '../../../lib/server';
import { parseForgot } from '../../../lib/validate';

const PER_IP_PER_HOUR = 5;

// Forgot password (DECISIONS D83, D133). The answer never says whether the email has an account. Supabase sends the
// reset code (and sends nothing for an unknown email); asking it from the server, with the service key, skips its
// own captcha, so this works once the captcha is switched on. Limits: Turnstile, 5 requests per IP per hour
// (counted in security_log), and Supabase's one email per address per minute.
export const POST: APIRoute = async ({ request }) => {
  if (!configured) return json({ error: 'Password reset isn’t connected yet. Please contact us on WhatsApp.' }, 503);
  const form = await readForm(request);
  if (!form) return NOT_A_FORM();
  const parsed = parseForgot(form);
  if (!parsed.ok) return json({ errors: parsed.errors }, 422);
  const ip = clientIp(request);
  if (!(await humanCheck(form, ip))) return json({ error: 'Please complete the “I am human” check and try again.' }, 400);

  const db = serverDb();
  const { count } = await db.from('security_log').select('id', { count: 'exact', head: true })
    .eq('path', '/api/auth/forgot').eq('ip_hash', await ipHash(ip)).gte('at', new Date(Date.now() - 3600e3).toISOString());
  if ((count ?? 0) >= PER_IP_PER_HOUR) return json({ error: 'Too many requests from your network. Please try again in an hour.' }, 429);

  // Errors (Supabase's per-address or hourly email limit) only happen for real accounts, so they get the same answer.
  const { error } = await db.auth.resetPasswordForEmail(parsed.data.email); // the email carries a code (D133), checked by /api/auth/reset
  if (error) console.warn('password reset email not sent:', error.status ?? 'unknown');
  return json({ ok: true });
};
