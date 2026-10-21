import type { APIRoute } from 'astro';
import { configured, serverDb, verifiedCustomer } from '../../lib/db';
import { clientIp, ipHash, json } from '../../lib/server';

// An account holder's consent and "I am 18 or older", recorded once their login is finished (DECISIONS D70, D79). Without it the account
// can't join waitlists or download (customer_ready in the database).
export const POST: APIRoute = async ({ request }) => {
  if (!configured) return json({ error: 'Accounts are not connected yet.' }, 503);
  const { agree, adult, form } = (await request.json().catch(() => ({}))) as { agree?: unknown; adult?: unknown; form?: unknown };
  if (agree !== true) return json({ errors: { consent: 'Please tick to agree to the Privacy Policy.' } }, 422);
  if (adult !== true) return json({ errors: { adult: 'You need to be 18 or older to have an account.' } }, 422); // Terms §3 (D79)
  const auth = await verifiedCustomer(request, 'customer_ok');
  if (!auth) return json({ error: 'Please log in first.' }, 401);
  const { user } = auth;
  const kind = user.app_metadata?.provider === 'google' ? 'google' : form === 'signup' ? 'signup' : 'account';
  const { error } = await serverDb().rpc('record_consent', {
    p_user: user.id, p_email: user.email, p_form: kind, p_ip_hash: await ipHash(clientIp(request)), p_adult: true,
  });
  if (error) return json({ error: 'Something went wrong on our side. Please try again.' }, 500);
  return json({ ok: true });
};
