import type { APIRoute } from 'astro';
import { configured, serverDb, verifiedCustomer } from '../../../lib/db';
import { clientIp, ipHash, json } from '../../../lib/server';

// Withdraw consent and delete my account (DECISIONS D71–D72). The erasure itself is one database function,
// so it happens completely or not at all; deleting the login also ends its sessions.
export const POST: APIRoute = async ({ request }) => {
  if (!configured) return json({ error: 'Accounts are not connected yet.' }, 503);
  const auth = await verifiedCustomer(request, 'customer_ok');
  if (!auth) return json({ error: 'Please log in again, then try once more.' }, 401);
  const { error } = await serverDb().rpc('privacy_delete_account', { p_user: auth.user.id, p_ip_hash: await ipHash(clientIp(request)) });
  if (error?.message.includes('staff_account')) return json({ error: 'Staff accounts are removed by the founder in /admin.' }, 403);
  if (error) return json({ error: 'Something went wrong on our side, and nothing was deleted. Please try again.' }, 500);
  return json({ ok: true });
};
