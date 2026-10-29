import type { APIRoute } from 'astro';
import { configured, publicDb, serverDb } from '../../../lib/db';
import { NOT_A_FORM, readForm, clientIp, ipHash, json } from '../../../lib/server';
import { parseReset } from '../../../lib/validate';

const WRONG_LIMIT = 5;
const WINDOW_MS = 15 * 60e3;

// Password reset by code (DECISIONS D133). The 6-digit code is checked here, not in the browser, so wrong codes can
// be counted per email: after 5 in 15 minutes the email is locked for the rest of that window. Wrong codes are
// written to security_log under a keyed hash of the email (the table has no email column, and the address is never
// stored). The browser never gets the reset session: this route sets the password and ends every session itself.
export const POST: APIRoute = async ({ request }) => {
  if (!configured) return json({ error: 'Password reset isn’t connected yet. Please contact us on WhatsApp.' }, 503);
  const form = await readForm(request);
  if (!form) return NOT_A_FORM();
  const parsed = parseReset(form);
  if (!parsed.ok) return json({ errors: parsed.errors }, 422);
  const { email, code, password } = parsed.data;

  const db = serverDb();
  const tag = `reset-code-wrong:${await ipHash(email)}`;
  const { count } = await db.from('security_log').select('id', { count: 'exact', head: true })
    .eq('path', tag).gte('at', new Date(Date.now() - WINDOW_MS).toISOString());
  if ((count ?? 0) >= WRONG_LIMIT) return json({ error: 'Too many wrong codes. Please wait 15 minutes, then ask for a new code.' }, 429);

  const sb = publicDb();
  const { error } = await sb.auth.verifyOtp({ email, token: code, type: 'recovery' });
  if (error?.status === 429) return json({ error: 'Too many tries right now. Please wait a few minutes and try again.' }, 429);
  if (error) {
    await db.from('security_log').insert({ method: 'POST', path: tag, status: 401, ip_hash: await ipHash(clientIp(request)) });
    return json({ errors: { code: 'That code isn’t right or has expired. Check the latest email, or ask for a new code.' } }, 400);
  }

  // The code is used up either way, so a refused password needs a new code.
  const { error: refused } = await sb.auth.updateUser({ password });
  await sb.auth.signOut({ scope: refused ? 'local' : 'global' }); // global ends every session of this account
  if (refused) {
    const why = refused.code === 'same_password' ? 'Choose a password you haven’t used here before.'
      : refused.code === 'weak_password' ? 'Please choose a longer, less common password.' : 'Your password wasn’t changed.';
    return json({ errors: { password: `${why} Then ask for a new code.` } }, 400);
  }
  return json({ ok: true });
};
