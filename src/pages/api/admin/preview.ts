import type { APIRoute } from 'astro';
import { configured, userDb } from '../../../lib/db';
import { json, PREVIEW_SECONDS, previewCookie } from '../../../lib/server';

// Staff only: sets the cookie that lets the homepage show the draft (slice 9).
export const POST: APIRoute = async ({ request, cookies }) => {
  if (!configured) return json({ error: 'Not connected.' }, 503);
  const token = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
  const { data: staff } = token ? await userDb(token).rpc('is_staff') : { data: false };
  if (!staff) return json({ error: 'Please sign in to /admin again.' }, 401);
  cookies.set('pv', await previewCookie(), { path: '/', httpOnly: true, secure: true, sameSite: 'strict', maxAge: PREVIEW_SECONDS });
  return json({ ok: true });
};
