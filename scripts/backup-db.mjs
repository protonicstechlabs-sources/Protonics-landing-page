// Weekly database backup (launch-ready, phase 7). Supabase Free keeps no backups of its own.
//   node --env-file=.dev.vars scripts/backup-db.mjs
// With SUPABASE_DB_URL (Supabase → Project settings → Database → connection string) and pg_dump installed, it makes a
// full pg_dump. Otherwise it exports every table plus the login list through the Supabase API with the service key.
// Files go to .local/backups/<date>/, which git ignores: they hold personal data, so keep them private.
// Prints names and counts only, never values. Restore check: node scripts/restore-test.mjs
import { createClient } from '@supabase/supabase-js';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';

const out = `.local/backups/${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}`;
mkdirSync(out, { recursive: true });
const { SUPABASE_DB_URL, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;

if (SUPABASE_DB_URL && spawnSync('pg_dump', ['--version']).status === 0) {
  execFileSync('pg_dump', ['--format=custom', '--no-owner', '--file', `${out}/database.dump`, SUPABASE_DB_URL], { stdio: 'inherit' });
  console.log(`pg_dump written to ${out}/database.dump (restore: pg_restore --no-owner -d <throwaway database> ${out}/database.dump)`);
  process.exit(0);
}
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (run with --env-file=.dev.vars).');

// Every table the migrations create, in creation order.
const sql = readdirSync('supabase/migrations').sort().map((f) => readFileSync(`supabase/migrations/${f}`, 'utf8')).join('\n');
const tables = [...new Set([...sql.matchAll(/create table (\w+)/g)].map((m) => m[1]))];
const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const counts = {};
for (const t of tables) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from(t).select('*').range(from, from + 999);
    if (error) throw new Error(`${t}: ${error.message}`);
    rows.push(...data);
    if (data.length < 1000) break;
  }
  writeFileSync(`${out}/${t}.json`, JSON.stringify(rows));
  counts[t] = rows.length;
}
// Logins: ids, emails and dates only. Passwords stay with Supabase (hashed) and can't be exported.
const users = [];
for (let page = 1; ; page++) {
  const { data, error } = await db.auth.admin.listUsers({ page, perPage: 1000 });
  if (error) throw new Error(`auth users: ${error.message}`);
  users.push(...data.users.map((u) => ({ id: u.id, email: u.email, email_confirmed_at: u.email_confirmed_at, last_sign_in_at: u.last_sign_in_at, created_at: u.created_at })));
  if (data.users.length < 1000) break;
}
writeFileSync(`${out}/auth_users.json`, JSON.stringify(users));
counts.auth_users = users.length;
writeFileSync(`${out}/manifest.json`, JSON.stringify({ made: new Date().toISOString(), counts }, null, 1));
console.log(`API export written to ${out}: ${Object.keys(counts).length} files, ${Object.values(counts).reduce((a, b) => a + b, 0)} rows`);
console.log('Not included: storage files (product downloads, website images) and login passwords.');
