// Read-only check of the real Supabase project against supabase/migrations: run with
//   node --env-file=.dev.vars scripts/check-live.mjs
// Prints only names and counts, never keys.
import { createClient } from '@supabase/supabase-js';
import { readFileSync, readdirSync } from 'node:fs';

const { SUPABASE_URL: url, SUPABASE_ANON_KEY: anon, SUPABASE_SERVICE_ROLE_KEY: secret } = process.env;
const sql = readdirSync('supabase/migrations').map((f) => readFileSync(`supabase/migrations/${f}`, 'utf8')).join('\n');
const want = {
  tables: [...sql.matchAll(/create table (\w+)/g)].map((m) => m[1]),
  views: [...sql.matchAll(/create view (\w+)/g)].map((m) => m[1]).filter((v) => !sql.includes(`drop view ${v};`)),
  functions: [...new Set([...sql.matchAll(/create function (\w+)\(/g)].map((m) => m[1]))],
};

const res = await fetch(`${url}/rest/v1/`, { headers: { apikey: secret, authorization: `Bearer ${secret}` } });
if (!res.ok) { console.log('REST schema request failed:', res.status, (await res.text()).slice(0, 200)); process.exit(1); }
const api = await res.json();
const exposed = Object.keys(api.definitions ?? {});
const rpcs = Object.keys(api.paths ?? {}).filter((p) => p.startsWith('/rpc/')).map((p) => p.slice(5));
const missing = (list, have) => list.filter((x) => !have.includes(x));
// Functions only reachable by the server or by triggers are hidden from the API on purpose; the rest must be there.
console.log('tables missing:   ', missing(want.tables, exposed).join(', ') || 'none');
console.log('views missing:    ', missing(want.views, exposed).join(', ') || 'none');
console.log('functions not in API (expected for internal ones):', missing(want.functions, rpcs).join(', ') || 'none');

const db = createClient(url, secret, { auth: { persistSession: false } });
const { data: buckets, error: be } = await db.storage.listBuckets();
console.log('downloads bucket: ', be ? `error: ${be.message}` : buckets.some((b) => b.id === 'downloads') ? 'present (private: ' + !buckets.find((b) => b.id === 'downloads').public + ')' : 'MISSING');
for (const t of ['categories', 'offerings', 'staff', 'enquiries', 'reviews']) {
  const { count, error } = await db.from(t).select('*', { count: 'exact', head: true });
  console.log(`rows in ${t.padEnd(11)}`, error ? `error: ${error.message}` : count);
}
const pub = createClient(url, anon, { auth: { persistSession: false } });
const { data: cats, error: pe } = await pub.from('categories').select('slug');
console.log('publishable key read:', pe ? `error: ${pe.message}` : `ok (${cats.length} live categories visible)`);
const { error: denied } = await pub.from('enquiries').select('id').limit(1);
console.log('publishable key blocked from enquiries:', denied ? `yes (${denied.code})` : 'NO, check row-level security');
