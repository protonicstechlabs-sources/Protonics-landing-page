import type { APIRoute } from 'astro';
import { configured, serverDb } from '../../../lib/db';
import { clientIp, humanCheck, ipHash, json, sendEmail } from '../../../lib/server';
import { emailKey, loginForm, passwordSignIn, tooMany } from '../../../lib/auth';

// Password step of every email login (admin, employee, customer). Order (DECISIONS D61): IP block and account
// lock first, then Turnstile, and only then Supabase. Real and unknown emails get exactly the same answers.
const MISMATCH = 'That email and password don’t match. Please try again.';

export const POST: APIRoute = async ({ request, locals }) => {
  if (!configured) return json({ error: 'Login is not connected yet.' }, 503);
  const form = await request.formData();
  const email = String(form.get('email') ?? '').trim().toLowerCase();
  const password = String(form.get('password') ?? '');
  const kind = loginForm(form.get('form'));
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 || !password || password.length > 200) return json({ error: MISMATCH }, 401);

  const ip = clientIp(request);
  const [ipH, key] = await Promise.all([ipHash(ip), emailKey(email)]);
  const db = serverDb();
  const failed = async (reason: string) => {
    const { data } = await db.rpc('login_failed', { p_email: email, p_key: key, p_ip: ipH, p_ua: request.headers.get('user-agent') ?? '', p_form: kind, p_reason: reason });
    const r = (data ?? {}) as { locked_minutes?: number; ip_blocked_now?: boolean };
    if (r.ip_blocked_now) locals.cfContext?.waitUntil(alertFounders(ipH).catch(() => {}));
    return r.locked_minutes ?? 0;
  };

  const { data: gate, error } = await db.rpc('login_gate', { p_key: key, p_ip: ipH });
  if (error) return json({ error: 'Login is not available right now. Please try again shortly.' }, 503);
  const g = gate as { ip: number; lock: number };
  if (g.ip > 0 || g.lock > 0) {
    await failed(g.ip > 0 ? 'ip_blocked' : 'locked');
    return json({ error: tooMany(Math.max(g.ip, g.lock)) }, 429);
  }
  if (!(await humanCheck(form, ip))) {
    await failed('human_check');
    return json({ error: 'Please complete the “I am human” check and try again.' }, 400);
  }

  const { session, result } = await passwordSignIn(email, password);
  if (result === 'error') return json({ error: 'Login is not available right now. Please try again shortly.' }, 503);
  if (result === 'bad') {
    const locked = await failed('bad_password');
    return locked ? json({ error: tooMany(locked) }, 429) : json({ error: MISMATCH }, 401);
  }
  await db.rpc('login_succeeded', { p_key: key });
  if (result === 'unconfirmed') return json({ unconfirmed: true }); // the right password for a sign-up whose email isn't verified yet
  return json({ session });
};

// One urgent email when an address gets blocked (the existing urgent-alert path: founder_emails + Resend).
async function alertFounders(ipH: string) {
  const { data } = await serverDb().rpc('founder_emails');
  const to = ((data ?? []) as (string | { founder_emails: string })[]).map((f) => (typeof f === 'string' ? f : f.founder_emails));
  if (!to.length) return;
  await sendEmail(to, 'URGENT: a network was blocked from logging in',
    `50 failed logins came from one network within an hour, so it is now blocked from every login on the site for 24 hours.\n\n`
    + `Network (hashed, the address itself is never stored): ${ipH.slice(0, 10)}\n\n`
    + `Nothing else is needed. If it was someone you know, you can unblock it in Admin → Security.`);
}
