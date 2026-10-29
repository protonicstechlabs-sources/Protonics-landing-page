import { createClient } from '@supabase/supabase-js';

// Browser client for customer login, waitlists and downloads. The URL and anon key are public by design;
// row-level security in the database is what protects data.
const [url, key] = (document.querySelector<HTMLMetaElement>('meta[name="supabase"]')?.content ?? '|').split('|');
// What Google sign-in brought back in the address (#access_token=… or #error_code=…), read before the client below
// consumes it and tidies the address bar. Emails carry codes, never links (DECISIONS D133).
export const arrived = location.hash;
export const sb = url ? createClient(url, key) : null;

export async function token() {
  return (await sb?.auth.getSession())?.data.session?.access_token ?? null;
}
