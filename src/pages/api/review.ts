import type { APIRoute } from 'astro';
import { configured, serverDb } from '../../lib/db';
import { checkEmail } from '../../lib/email-check';
import { NOT_A_FORM, readForm, clientIp, dbMessage, humanCheck, ipHash, json } from '../../lib/server';
import { parseReview } from '../../lib/validate';

export const POST: APIRoute = async ({ request }) => {
  if (!configured) return json({ error: 'Reviews are not connected yet.' }, 503);
  const form = await readForm(request);
  if (!form) return NOT_A_FORM();
  const parsed = parseReview(form);
  if (!parsed.ok) return json({ errors: parsed.errors }, 422);
  const ip = clientIp(request);
  if (!(await humanCheck(form, ip))) return json({ error: 'Please complete the “I am human” check and try again.' }, 400);
  const checked = await checkEmail(parsed.data.email); // after the human check, so bots can't use us for DNS lookups
  if (!checked.ok) return json({ errors: { email: checked.error } }, 422);

  const { error } = await serverDb().rpc('submit_review', { p: parsed.data, p_ip_hash: await ipHash(ip) });
  if (error) return json({ error: dbMessage(error.message) }, error.message.includes('rate_limited') ? 429 : 400);
  return json({ ok: true });
};
