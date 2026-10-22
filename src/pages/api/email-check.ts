import type { APIRoute } from 'astro';
import { configured, serverDb } from '../../lib/db';
import { checkEmail, typoHint } from '../../lib/email-check';
import { NOT_A_FORM, readForm, clientIp, ipHash, json } from '../../lib/server';

const PER_IP = 20, WINDOW_MS = 10 * 60e3;

// Live hint while typing an email (Admin v2 FR-103): "Did you mean gmail.com?" and "can't receive mail".
// Advisory only: /api/enquiry and /api/review run the same check again. 20 checks per IP per 10 minutes,
// counted in security_log (every /api request is logged there, D80).
export const POST: APIRoute = async ({ request }) => {
  const form = await readForm(request);
  if (!form) return NOT_A_FORM();
  const email = String(form.get('email') ?? '').slice(0, 254);
  const hint = typoHint(email);
  if (!configured) return json({ ok: true, hint }); // no shared counter, so no DNS lookups either
  const { count } = await serverDb().from('security_log').select('id', { count: 'exact', head: true })
    .eq('path', '/api/email-check').eq('ip_hash', await ipHash(clientIp(request))).gte('at', new Date(Date.now() - WINDOW_MS).toISOString());
  if ((count ?? 0) >= PER_IP) return json({ error: 'Too many checks from your network. Please try again in a few minutes.' }, 429);
  return json({ ...(await checkEmail(email)), hint });
};
