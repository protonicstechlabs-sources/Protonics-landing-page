// Restore check for the newest API backup (scripts/backup-db.mjs): builds a throwaway database in memory from our
// migrations, loads every backed-up row, and compares the counts. Nothing is written anywhere else.
//   node scripts/restore-test.mjs [.local/backups/<date>]
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';

const dir = process.argv[2] ?? `.local/backups/${readdirSync('.local/backups').sort().at(-1)}`;
const { counts } = JSON.parse(readFileSync(`${dir}/manifest.json`, 'utf8'));
const stub = readFileSync('tests/db.test.js', 'utf8').match(/const SUPABASE_STUB = `([\s\S]*?)`;/)[1]; // Supabase's auth stand-ins
const db = new PGlite();
await db.exec(stub);
for (const f of readdirSync('supabase/migrations').sort()) await db.exec(readFileSync(`supabase/migrations/${f}`, 'utf8'));

await db.exec("set session_replication_role = replica"); // load rows as they are: no triggers, no foreign-key order
await db.query('insert into auth.users select * from json_populate_recordset(null::auth.users, $1::json)', [readFileSync(`${dir}/auth_users.json`, 'utf8')]);
const bad = [];
for (const [t, n] of Object.entries(counts)) {
  if (t === 'auth_users') continue;
  const json = readFileSync(`${dir}/${t}.json`, 'utf8');
  await db.query(`delete from ${t}`); // the migrations seed a few settings rows
  await db.query(`insert into ${t} overriding system value select * from json_populate_recordset(null::${t}, $1::json)`, [json]);
  const got = (await db.query(`select count(*)::int n from ${t}`)).rows[0].n;
  if (got !== n) bad.push(`${t}: backup ${n}, restored ${got}`);
}
const users = (await db.query('select count(*)::int n from auth.users')).rows[0].n;
if (users !== counts.auth_users) bad.push(`auth users: backup ${counts.auth_users}, restored ${users}`);
console.log(bad.length ? `RESTORE PROBLEMS:\n${bad.join('\n')}` : `Restore OK: ${Object.keys(counts).length} tables, every row count matches (${dir})`);
process.exit(bad.length ? 1 : 0);
