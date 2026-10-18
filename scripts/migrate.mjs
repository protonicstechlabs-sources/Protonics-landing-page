// Applies supabase/migrations/*.sql to the live database, in order, each inside one transaction (all or
// nothing), and records them in schema_migrations. Prints file names only, never the connection string.
//   node --env-file=.dev.vars scripts/migrate.mjs            apply what's new
//   node --env-file=.dev.vars scripts/migrate.mjs --dry-run  list what would be applied
import { readFileSync, readdirSync } from 'node:fs';
import postgres from 'postgres';

if (!process.env.SUPABASE_DB_URL) { console.log('SUPABASE_DB_URL is not set in .dev.vars'); process.exit(1); }
const dry = process.argv.includes('--dry-run');
const dir = new URL('../supabase/migrations/', import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
const sql = postgres(process.env.SUPABASE_DB_URL, { ssl: 'require', max: 1, prepare: false, onnotice: () => {} });

try {
  await sql`create table if not exists public.schema_migrations (name text primary key, applied_at timestamptz not null default now())`;
  await sql`alter table public.schema_migrations enable row level security`; // no policies: invisible to the website
  await sql`revoke all on public.schema_migrations from anon, authenticated`;
  const done = new Set((await sql`select name from public.schema_migrations`).map((r) => r.name));
  // 0001 was run by hand in the SQL Editor before this script existed: record it if its tables are there.
  if (!done.has(files[0]) && (await sql`select to_regclass('public.staff') as t`)[0].t) {
    if (!dry) await sql`insert into public.schema_migrations (name) values (${files[0]})`;
    console.log(`${files[0]}: already in the database (recorded)`);
    done.add(files[0]);
  }
  for (const f of files.filter((x) => !done.has(x))) {
    if (dry) { console.log(`${f}: would apply`); continue; }
    await sql.begin(async (tx) => {
      await tx.unsafe(readFileSync(new URL(f, dir), 'utf8')).simple(); // many statements per file
      await tx`insert into public.schema_migrations (name) values (${f})`;
    });
    console.log(`${f}: applied`);
  }
  if (files.every((f) => done.has(f))) console.log('Nothing new to apply.');
} catch (e) {
  console.log(`Stopped: ${e.message}`); // the failing file's transaction was rolled back
  process.exitCode = 1;
} finally {
  await sql.end();
}
