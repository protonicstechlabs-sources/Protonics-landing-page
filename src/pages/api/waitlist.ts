import type { APIRoute } from 'astro';
import { configured, track, userDb, verifiedCustomer } from '../../lib/db';
import { json, sendEmail } from '../../lib/server';

// Login required (REQUIREMENTS §10). Row-level security checks the product really uses a waitlist.
export const POST: APIRoute = async ({ request, locals, url }) => {
  if (!configured) return json({ error: 'Waitlists are not connected yet.' }, 503);
  const auth = await verifiedCustomer(request);
  if (!auth) return json({ error: 'Please log in first.' }, 401);
  const { token } = auth;

  const { offering_id } = (await request.json()) as { offering_id?: string };
  const db = userDb(token);
  const { error } = await db.from('waitlist').insert({ offering_id });
  if (error?.code === '23505') return json({ ok: true, already: true });
  if (error) return json({ error: 'This product does not have a waitlist.' }, 400);

  const { data: product } = await db.from('offerings').select('name, slug').eq('id', offering_id).single();
  track(locals, 'waitlist', offering_id);
  if (auth.user.email && product) {
    locals.cfContext?.waitUntil(sendEmail(
      auth.user.email,
      `You're on the waitlist for ${product.name}`,
      `Thanks for joining the waitlist for ${product.name}.\n\nWe'll email you when it becomes available.\n\n${new URL(`/products/${product.slug}`, url)}\n\nProtonics Tech Labs`,
      true,
    ));
  }
  return json({ ok: true });
};
