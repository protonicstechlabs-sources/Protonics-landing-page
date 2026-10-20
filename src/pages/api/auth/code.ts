import type { APIRoute } from 'astro';
import { configured, serverDb } from '../../../lib/db';
import { clientIp, ipHash, json, sendEmail } from '../../../lib/server';
import { codeHash, codeVerifiedSession, emailKey, loginForm, newCode, sameHash, tooMany, userFromToken } from '../../../lib/auth';

// Emailed login codes (DECISIONS D63). Called with the password-step session as a Bearer token.
//   { action: 'send' }                 → a new 6-digit code by email (3 per email per 15 min, 10 per IP per hour)
//   { action: 'verify', code: '123456' } → a code-verified session, which finish_login then accepts
// Codes last 10 minutes, are single use, die after 5 wrong tries, and only their keyed hash is stored.
export const POST: APIRoute = async ({ request }) => {
  if (!configured) return json({ error: 'Login is not connected yet.' }, 503);
  const body = (await request.json().catch(() => ({}))) as { action?: string; code?: string; form?: string };
  const user = await userFromToken((request.headers.get('authorization') ?? '').replace(/^Bearer /, ''));
  if (!user) return json({ error: 'That took too long. Please log in again.' }, 401);

  const db = serverDb();
  const [ipH, key] = await Promise.all([ipHash(clientIp(request)), emailKey(user.email)]);
  const failed = async (reason: string) => {
    const { data } = await db.rpc('login_failed', { p_email: user.email, p_key: key, p_ip: ipH, p_ua: request.headers.get('user-agent') ?? '', p_form: loginForm(body.form), p_reason: reason });
    return ((data ?? {}) as { locked_minutes?: number }).locked_minutes ?? 0;
  };

  if (body.action === 'send') {
    const code = newCode();
    const { data, error } = await db.rpc('login_code_new', { p_user: user.id, p_hash: await codeHash(user.id, code), p_ip: ipH });
    const r = (data ?? {}) as { ok?: boolean; reason?: string; minutes?: number };
    if (error) return json({ error: 'We couldn’t send your code. Please try again in a minute.' }, 503);
    if (r.reason === 'no_login') return json({ error: 'That took too long. Please log in again.' }, 401);
    if (!r.ok) { await failed('code_limit'); return json({ error: tooMany(r.minutes ?? 15) }, 429); }
    const sent = await sendEmail(user.email, 'Your Protonics login code',
      `Your login code is ${code}\n\nIt works once, for the next 10 minutes. If you didn’t try to log in, you can ignore this email: nobody can get in without this code.`);
    return sent ? json({ ok: true }) : json({ error: 'We couldn’t send your code. Please try again in a minute.' }, 502);
  }

  if (body.action === 'verify') {
    const code = String(body.code ?? '').trim();
    const { data: gate } = await db.rpc('login_gate', { p_key: key, p_ip: ipH });
    const g = (gate ?? { ip: 0, lock: 0 }) as { ip: number; lock: number };
    if (g.ip > 0 || g.lock > 0) { await failed(g.ip > 0 ? 'ip_blocked' : 'locked'); return json({ error: tooMany(Math.max(g.ip, g.lock)) }, 429); }
    // One try is used up before comparing, so parallel guesses can't exceed 5.
    const { data: rows } = await db.rpc('login_code_take', { p_user: user.id });
    const live = (rows ?? [])[0] as { id: number; code_hash: string } | undefined;
    if (!live) { await failed('no_code'); return json({ error: 'That code has expired. Please ask for a new one.' }, 400); }
    if (!/^\d{6}$/.test(code) || !sameHash(await codeHash(user.id, code), live.code_hash)) {
      const locked = await failed('bad_code');
      return locked ? json({ error: tooMany(locked) }, 429) : json({ error: 'That code didn’t work. Check the latest email, or ask for a new code.' }, 400);
    }
    const { data: used } = await db.rpc('login_code_use', { p_id: live.id });
    if (!used) return json({ error: 'That code has expired. Please ask for a new one.' }, 400);
    await db.rpc('login_succeeded', { p_key: key });
    const session = await codeVerifiedSession(user.email);
    return session ? json({ session }) : json({ error: 'Login is not available right now. Please try again shortly.' }, 503);
  }
  return json({ error: 'Unknown request.' }, 400);
};
