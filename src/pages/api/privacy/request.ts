import type { APIRoute } from 'astro';
import { configured, serverDb } from '../../../lib/db';
import { NOT_A_FORM, readForm, clientIp, humanCheck, ipHash, json, sendEmail, sha256 } from '../../../lib/server';
import { parsePrivacyRequest } from '../../../lib/validate';

const WHAT = { delete: 'delete your personal data', withdraw: 'withdraw your consent' } as const;

// No-login requests (DECISIONS D71): we email a one-time link (24 hours) to prove the address is theirs.
// The answer is the same whether or not we hold any data for that address.
export const POST: APIRoute = async ({ request, url }) => {
  if (!configured) return json({ error: 'Requests are not connected yet. Please contact us instead.' }, 503);
  const form = await readForm(request);
  if (!form) return NOT_A_FORM();
  const parsed = parsePrivacyRequest(form);
  if (!parsed.ok) return json({ errors: parsed.errors }, 422);
  const ip = clientIp(request);
  if (!(await humanCheck(form, ip))) return json({ error: 'Please complete the “I am human” check and try again.' }, 400);

  const { email, kind } = parsed.data;
  const token = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join(''); // taste-skill-ignore
  const { error } = await serverDb().rpc('privacy_request_new', { p_email: email, p_kind: kind, p_token_hash: await sha256(token), p_ip_hash: await ipHash(ip) });
  if (error?.message.includes('rate_limited')) return json({ error: 'Too many requests from your network or for this email. Please try again tomorrow.' }, 429);
  if (error) return json({ error: 'Something went wrong on our side. Please try again.' }, 500);

  // The token rides in the address fragment, which browsers never send to a server or in a Referer.
  const link = new URL(`/privacy/confirm#t=${token}`, url);
  const sent = await sendEmail(email, 'Confirm your request to Protonics Tech Labs',
    `Hi,\n\nWe received a request to ${WHAT[kind]} for this email address.\n\nTo confirm, open this link within 24 hours and press the confirm button. The link works once.\n\n${link}\n\n`
    + 'This deletes your account and waitlists if you have one, erases your enquiries and shows your reviews as "Former customer". '
    + 'Records we must keep by law (projects, invoices, payments and refunds) stay with us.\n\n'
    + 'If you did not ask for this, ignore this email and nothing will change.\n\nProtonics Tech Labs', true);
  if (!sent) return json({ error: 'We couldn’t send the email just now. Please try again later, or contact us.' }, 502);
  return json({ ok: true });
};
