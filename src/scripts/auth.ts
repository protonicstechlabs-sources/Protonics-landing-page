import { createClient } from '@supabase/supabase-js';

// Browser client for customer login, waitlists and downloads. The URL and anon key are public by design;
// row-level security in the database is what protects data.
const [url, key] = (document.querySelector<HTMLMetaElement>('meta[name="supabase"]')?.content ?? '|').split('|');
export const sb = url ? createClient(url, key) : null;

export async function token() {
  return (await sb?.auth.getSession())?.data.session?.access_token ?? null;
}
