import type { APIRoute } from 'astro';
import { configured, serverDb } from '../../../lib/db';
import { json, sha256 } from '../../../lib/server';

// The emailed link's confirm button (DECISIONS D71): valid 24 hours, single use, checked by the database.
export const POST: APIRoute = async ({ request }) => {
  if (!configured) return json({ error: 'Requests are not connected yet. Please contact us instead.' }, 503);
  const { token } = (await request.json().catch(() => ({}))) as { token?: unknown };
  const gone = json({ error: 'This link has expired or was already used. You can send a new request.' }, 410);
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return gone;
  const { error } = await serverDb().rpc('privacy_request_confirm', { p_token_hash: await sha256(token) });
  if (error?.message.includes('link_invalid')) return gone;
  if (error) return json({ error: 'Something went wrong on our side, and nothing was changed. Please try again.' }, 500);
  return json({ ok: true });
};
