import type { APIRoute } from 'astro';
import { configured, serverDb, track, verifiedCustomer } from '../../lib/db';
import { json } from '../../lib/server';

// Login required (REQUIREMENTS §9). Files live in a private bucket; links last one minute.
export const POST: APIRoute = async ({ request, locals }) => {
  if (!configured) return json({ error: 'Downloads are not connected yet.' }, 503);
  const db = serverDb();
  if (!(await verifiedCustomer(request))) return json({ error: 'Please log in first.' }, 401);

  const { offering_id } = (await request.json()) as { offering_id?: string };
  const { data: product } = await db.from('offerings').select('id, action, enabled, publish_at, downloads_at').eq('id', offering_id).single();
  const now = Date.now();
  const open = product && product.enabled && product.action === 'download' && product.publish_at && Date.parse(product.publish_at) <= now
    && product.downloads_at && Date.parse(product.downloads_at) <= now;
  if (!open) return json({ error: 'Downloads for this product are not open yet.' }, 403);

  const { data: files } = await db.from('offering_files').select('name, storage_path, size_bytes').eq('offering_id', product.id);
  if (!files?.length) return json({ error: 'No files are available for this product.' }, 404);
  const signed = await Promise.all(files.map(async (f) => {
    const { data } = await db.storage.from('downloads').createSignedUrl(f.storage_path, 60, { download: f.name });
    return { name: f.name, size: f.size_bytes, url: data?.signedUrl };
  }));
  track(locals, 'download', product.id);
  return json({ files: signed.filter((f) => f.url) });
};
