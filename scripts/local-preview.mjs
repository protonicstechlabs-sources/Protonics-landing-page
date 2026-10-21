// LOCAL PREVIEW ONLY. Runs the whole site on this computer with no accounts and nothing sent anywhere:
//   npm run local          (Ctrl+C stops it)
// - A stand-in for Supabase on http://localhost:54321: the real migration in a local PGlite database (.local/),
//   plus the database, login and admin calls the site makes. Login codes are printed here, not emailed.
// - A stand-in for the captcha (always passes) and for Resend (emails are printed here, not sent).
// - Then starts the site on http://localhost:4321, pointed at the stand-in.
// Test logins are written to .local/test-logins.txt (git-ignored). Delete .local/ to start over.
import { PGlite } from '@electric-sql/pglite';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes, randomInt, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const PORT = 54321;
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const LOCAL = `${ROOT}.local`;
const SITE = 'http://localhost:4321';

// ===== Tokens: signed with Supabase's own published local-development secret, so they only work here. =====
const SECRET = 'super-secret-jwt-token-with-at-least-32-characters-long';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const sig = (data) => createHmac('sha256', SECRET).update(data).digest('base64url');
const sign = (claims) => { const head = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(claims)}`; return `${head}.${sig(head)}`; };
function verify(token = '') {
  const [h, p, s] = token.split('.');
  if (!s || sig(`${h}.${p}`) !== s) return null;
  const claims = JSON.parse(Buffer.from(p, 'base64url'));
  return claims.exp && claims.exp < Date.now() / 1000 ? null : claims;
}
const ANON_KEY = sign({ role: 'anon', iss: 'local-preview', iat: 0, exp: 4102444800 });
const SERVICE_KEY = sign({ role: 'service_role', iss: 'local-preview', iat: 0, exp: 4102444800 });

// ===== Database =====
const SUPABASE_STUB = `
  create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
  create schema auth;
  create table auth.users (
    id uuid primary key default gen_random_uuid(), email text unique, password_hash text,
    email_confirmed_at timestamptz, user_metadata jsonb not null default '{}', created_at timestamptz not null default now()
  );
  create function auth.jwt() returns jsonb language sql stable as
    $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
  create function auth.uid() returns uuid language sql stable as $$ select (auth.jwt() ->> 'sub')::uuid $$;
  create schema storage;
  create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
  create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text);
  alter table storage.objects enable row level security;
  grant usage on schema public, auth, storage to anon, authenticated, service_role;
  grant all on storage.objects to anon, authenticated;
  grant execute on function auth.uid(), auth.jwt() to anon, authenticated, service_role;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
`;
const hash = (pw) => { const salt = randomBytes(16).toString('hex'); return `${salt}:${scryptSync(pw, salt, 32).toString('hex')}`; };
const checkHash = (pw, stored = ':') => {
  const [salt, h] = stored.split(':');
  return Boolean(h) && timingSafeEqual(Buffer.from(h, 'hex'), scryptSync(pw, salt, 32));
};

mkdirSync(LOCAL, { recursive: true });
const fresh = !existsSync(`${LOCAL}/ready`);
if (fresh) rmSync(`${LOCAL}/pgdata`, { recursive: true, force: true });
const db = new PGlite(`${LOCAL}/pgdata`);
if (fresh) await setup();
await migrate();

// Applies migrations added since the local database was created (e.g. 0002_editor.sql).
async function migrate() {
  await db.exec(`create table if not exists schema_migrations (name text primary key, applied_at timestamptz default now())`);
  const dir = `${ROOT}supabase/migrations/`;
  const done = new Set((await db.query(`select name from schema_migrations`)).rows.map((r) => r.name));
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  if (!done.size) { // databases made before this tracking existed: 0001 is already in
    await db.query(`insert into schema_migrations (name) values ($1)`, [files[0]]);
    done.add(files[0]);
  }
  for (const f of files.filter((x) => !done.has(x))) {
    await db.transaction(async (tx) => {
      await tx.exec(readFileSync(dir + f, 'utf8'));
      await tx.query(`insert into schema_migrations (name) values ($1)`, [f]);
    });
    console.log(`Local database: applied ${f}`);
  }
}

async function setup() {
  console.log('Setting up the local database (first run only)…');
  await db.exec(SUPABASE_STUB);
  const dir = `${ROOT}supabase/migrations/`;
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  await db.exec(`create table schema_migrations (name text primary key, applied_at timestamptz default now())`);
  for (const f of files) {
    await db.exec(readFileSync(dir + f, 'utf8'));
    await db.query(`insert into schema_migrations (name) values ($1)`, [f]);
  }

  const seed = JSON.parse(readFileSync(`${ROOT}supabase/seed.json`, 'utf8'));
  const cat = {};
  for (const c of seed.categories) {
    const { rows } = await db.query(
      `insert into categories (slug, kind, sort, name, summary, publish_at) values ($1, $2, $3, $4, $5, now()) returning id`,
      [c.slug, c.kind, c.sort, c.name, c.summary]);
    cat[c.slug] = rows[0].id;
  }
  for (const o of seed.offerings) {
    await db.query(
      `insert into offerings (kind, category_id, slug, name, summary, benefits, featured, sort, publish_at)
       values ('service', $1, $2, $3, $4, $5, $6, $7, now())`,
      [cat[o.category], o.slug, o.name, o.summary, o.benefits ?? [], Boolean(o.featured), o.sort]);
  }

  const pw = () => `Local-${randomBytes(6).toString('base64url')}`;
  const accounts = [
    { label: 'Admin (founder)', email: 'founder@promote.test', password: pw(), name: 'Test Founder', staff: 'founder', where: `${SITE}/admin` },
    { label: 'Customer', email: 'customer@promote.test', password: pw(), name: 'Test Customer', where: `${SITE}/login` },
  ];
  for (const a of accounts) {
    const { rows } = await db.query(
      `insert into auth.users (email, password_hash, email_confirmed_at, user_metadata, created_at)
       values ($1, $2, now(), $3, now() - interval '1 day') returning id`,
      [a.email, hash(a.password), JSON.stringify({ name: a.name })]);
    if (a.staff) await db.query(`insert into staff (user_id, role, name) values ($1, $2, $3)`, [rows[0].id, a.staff, a.name]);
  }
  writeFileSync(`${LOCAL}/test-logins.txt`, [
    'LOCAL PREVIEW test logins. They only work against the local stand-in (npm run local).',
    'Login codes are printed in the terminal running npm run local.', '',
    ...accounts.map((a) => `${a.label}\n  page:     ${a.where}\n  email:    ${a.email}\n  password: ${a.password}\n`),
  ].join('\n'));
  writeFileSync(`${LOCAL}/ready`, new Date().toISOString());
}

// Runs SQL as the caller, exactly like Supabase: their role, their token claims, row-level security on.
function asCaller(claims, fn) {
  const role = ['anon', 'authenticated', 'service_role'].includes(claims.role) ? claims.role : 'anon';
  return db.transaction(async (tx) => {
    await tx.exec(`set local role ${role}`);
    await tx.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
    return fn(tx);
  });
}

// ===== REST (the subset of PostgREST the site uses) =====
const fail = (status, message, code = 'LOCAL') => Object.assign(new Error(message), { status, code });
const id = (n) => { if (!/^[a-z_][a-z0-9_]*$/.test(n)) throw fail(400, `Bad name: ${n}`); return `"${n}"`; };
const RESERVED = new Set(['select', 'order', 'limit', 'offset', 'columns', 'on_conflict']);
const fkCache = new Map();

async function fk(tx, from, to) {
  const key = `${from}>${to}`;
  if (!fkCache.has(key)) {
    const { rows } = await tx.query(
      `select a.attname as col, af.attname as fcol from pg_constraint c
       join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
       join pg_attribute af on af.attrelid = c.confrelid and af.attnum = c.confkey[1]
       where c.contype = 'f' and c.conrelid = $1::regclass and c.confrelid = $2::regclass`, [`public.${from}`, `public.${to}`]);
    if (!rows[0]) throw fail(400, `No relationship between ${from} and ${to}`, 'PGRST200');
    fkCache.set(key, rows[0]);
  }
  return fkCache.get(key);
}

function splitTop(s) {
  const out = []; let depth = 0, cur = '';
  for (const ch of s) {
    if (ch === ',' && !depth) { out.push(cur); cur = ''; continue; }
    if (ch === '(') depth++; if (ch === ')') depth--;
    cur += ch;
  }
  if (cur) out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

async function columns(tx, table, select = '*') {
  const out = [];
  for (const part of splitTop(select)) {
    const embed = part.match(/^([a-z_]+)\((.*)\)$/);
    if (part === '*') out.push('t.*');
    else if (embed) {
      const [, rel, inner] = embed;
      const { col, fcol } = await fk(tx, table, rel);
      const cols = inner === '*' ? '*' : splitTop(inner).map(id).join(', ');
      out.push(`(select row_to_json(_e) from (select ${cols} from public.${id(rel)} where ${id(fcol)} = t.${id(col)}) _e) as ${id(rel)}`);
    } else out.push(`t.${id(part)}`);
  }
  return out.join(', ');
}

function filters(params, args) {
  const where = [];
  for (const [k, v] of params) {
    if (RESERVED.has(k)) continue;
    const m = v.match(/^(eq|neq|in|is|gte|gt|lte|lt)\.(.*)$/s);
    if (!m) throw fail(400, `Filter not supported in local preview: ${k}=${v}`);
    const [, op, val] = m;
    if (op === 'is') { if (!['null', 'true', 'false'].includes(val)) throw fail(400, 'Bad is filter'); where.push(`t.${id(k)} is ${val}`); continue; }
    if (op === 'in') {
      args.push(val.replace(/^\(|\)$/g, '').split(',').map((x) => x.replace(/^"|"$/g, '')));
      where.push(`t.${id(k)}::text = any($${args.length}::text[])`);
      continue;
    }
    args.push(val);
    const cmp = { gte: '>=', gt: '>', lte: '<=', lt: '<' }[op];
    // Comparisons let Postgres read the value as the column's own type (dates, numbers, timestamps).
    where.push(cmp ? `t.${id(k)} ${cmp} $${args.length}` : `t.${id(k)}::text ${op === 'eq' ? '=' : '<>'} $${args.length}`);
  }
  return where.length ? `where ${where.join(' and ')}` : '';
}

function ordering(order) {
  if (!order) return '';
  return 'order by ' + order.split(',').map((o) => {
    const [col, ...mods] = o.split('.');
    const dir = mods.includes('desc') ? 'desc' : 'asc';
    const nulls = mods.includes('nullsfirst') ? ' nulls first' : mods.includes('nullslast') ? ' nulls last' : '';
    return `t.${id(col)} ${dir}${nulls}`;
  }).join(', ');
}

async function rest(req, claims, path, params, body) {
  const table = path;
  const prefer = req.headers.prefer ?? '';
  const one = (req.headers.accept ?? '').includes('vnd.pgrst.object');
  const wantRows = prefer.includes('return=representation');
  const exists = await db.query(`select 1 from information_schema.tables where table_schema = 'public' and table_name = $1`, [table]);
  if (!exists.rows.length) throw fail(404, `Table not found: ${table}`, 'PGRST205');

  return asCaller(claims, async (tx) => {
    const args = [];
    let rows, count;
    if (req.method === 'GET' || req.method === 'HEAD') {
      const where = filters(params, args);
      const lim = params.get('limit') ? `limit ${Number(params.get('limit'))}` : '';
      const off = params.get('offset') ? `offset ${Number(params.get('offset'))}` : '';
      const sql = `select ${await columns(tx, table, params.get('select') ?? '*')} from public.${id(table)} t ${where} ${ordering(params.get('order'))} ${lim} ${off}`;
      rows = (await tx.query(`select coalesce(json_agg(_q), '[]'::json) as j from (${sql}) _q`, args)).rows[0].j;
      if (prefer.includes('count=exact')) count = (await tx.query(`select count(*)::int as n from public.${id(table)} t ${where}`, args)).rows[0].n;
    } else if (req.method === 'POST') {
      const list = Array.isArray(body) ? body : [body];
      const keys = [...new Set(list.flatMap(Object.keys))].map(id).join(', ');
      args.push(JSON.stringify(list));
      let upsert = '';
      if (prefer.includes('resolution=merge-duplicates')) {
        const pk = params.get('on_conflict')?.split(',').map(id) ?? (await tx.query(
          `select a.attname from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any (i.indkey)
           where i.indrelid = $1::regclass and i.indisprimary`, [`public.${table}`])).rows.map((r) => id(r.attname));
        const cols = keys.split(', ').filter((k) => !pk.includes(k));
        upsert = `on conflict (${pk.join(', ')}) do ${cols.length ? `update set ${cols.map((k) => `${k} = excluded.${k}`).join(', ')}` : 'nothing'}`;
      }
      const sql = `insert into public.${id(table)} as t (${keys}) select ${keys} from json_populate_recordset(null::public.${id(table)}, $1::json) ${upsert} returning t.*`;
      rows = (await tx.query(`with _w as (${sql}) select coalesce(json_agg(_w), '[]'::json) as j from _w`, args)).rows[0].j;
    } else if (req.method === 'PATCH') {
      args.push(JSON.stringify(body));
      const set = Object.keys(body).map((k) => `${id(k)} = _r.${id(k)}`).join(', ');
      const where = filters(params, args);
      if (!where) throw fail(400, 'Updates need a filter in local preview');
      const sql = `update public.${id(table)} as t set ${set} from json_populate_record(null::public.${id(table)}, $1::json) _r ${where} returning t.*`;
      rows = (await tx.query(`with _w as (${sql}) select coalesce(json_agg(_w), '[]'::json) as j from _w`, args)).rows[0].j;
    } else if (req.method === 'DELETE') {
      const where = filters(params, args);
      if (!where) throw fail(400, 'Deletes need a filter in local preview');
      rows = (await tx.query(`with _w as (delete from public.${id(table)} as t ${where} returning t.*) select coalesce(json_agg(_w), '[]'::json) as j from _w`, args)).rows[0].j;
    } else throw fail(405, 'Method not allowed');

    const headers = count === undefined ? {} : { 'content-range': `${rows.length ? `0-${rows.length - 1}` : '*'}/${count}` };
    if (req.method === 'HEAD') return { status: 200, headers };
    if (req.method !== 'GET' && !wantRows) return { status: req.method === 'POST' ? 201 : 204, headers };
    if (one) {
      if (rows.length !== 1) throw Object.assign(fail(406, 'JSON object requested, multiple (or no) rows returned', 'PGRST116'), { detail: `The result contains ${rows.length} rows` });
      return { status: 200, headers, body: rows[0] };
    }
    return { status: req.method === 'POST' ? 201 : 200, headers, body: rows };
  });
}

async function rpc(claims, name, body = {}) {
  const { rows: [fn] } = await db.query(
    `select p.proargnames as names, p.proretset as setof,
            array(select format_type(t, null) from unnest(p.proargtypes) t) as types
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = $1`, [name]);
  if (!fn) throw fail(404, `Function not found: ${name}`, 'PGRST202');
  const names = fn.names ?? [];
  const args = [];
  // Like PostgREST, arguments the caller leaves out use the function's defaults.
  const call = names.map((n, i) => (n in body ? [n, i] : null)).filter(Boolean).map(([n, i]) => {
    const v = body[n];
    args.push(v === undefined || v === null ? null : /json/.test(fn.types[i]) ? JSON.stringify(v) : String(v));
    return `${id(n)} => $${args.length}::${fn.types[i]}`;
  }).join(', ');
  const sql = fn.setof
    ? `select coalesce(json_agg(_x), '[]'::json) as j from public.${id(name)}(${call}) _x`
    : `select to_json(public.${id(name)}(${call})) as j`;
  return asCaller(claims, async (tx) => ({ status: 200, body: (await tx.query(sql, args)).rows[0].j }));
}

// ===== Login (the subset of Supabase Auth the site uses). Codes are printed, never emailed. =====
const codes = new Map();
const refreshTokens = new Map();
const now = () => Math.floor(Date.now() / 1000);
const userBy = async (col, val) => (await db.query(`select * from auth.users where ${col} = $1`, [val])).rows[0];
const authFail = (status, error_code, msg) => Object.assign(new Error(msg), { status, auth: { error_code, msg, code: status } });

const publicUser = (u) => ({
  id: u.id, aud: 'authenticated', role: 'authenticated', email: u.email, email_confirmed_at: u.email_confirmed_at,
  confirmed_at: u.email_confirmed_at, user_metadata: u.user_metadata, app_metadata: { provider: 'email', providers: ['email'] },
  identities: [], created_at: u.created_at, updated_at: u.created_at, is_anonymous: false,
});

function session(u, amr, sessionId = randomUUID()) {
  const iat = now();
  const access_token = sign({
    aud: 'authenticated', role: 'authenticated', sub: u.id, email: u.email, session_id: sessionId, amr, aal: 'aal1',
    user_metadata: u.user_metadata, app_metadata: { provider: 'email' }, iat, exp: iat + 3600,
  });
  const refresh_token = randomBytes(18).toString('base64url');
  refreshTokens.set(refresh_token, { userId: u.id, sessionId, amr });
  return { access_token, token_type: 'bearer', expires_in: 3600, expires_at: iat + 3600, refresh_token, user: publicUser(u) };
}

function issueCode(email, type, redirectTo) {
  const code = String(randomInt(0, 1e6)).padStart(6, '0');
  codes.set(email, { code, type, until: Date.now() + 10 * 60e3 });
  // Like Supabase's default email: a link (which signs in and returns to redirect_to) as well as the code.
  const kind = type === 'signup' || type === 'recovery' ? type : 'magiclink';
  const link = `http://localhost:${PORT}/auth/v1/verify?token=${code}&type=${kind}&redirect_to=${encodeURIComponent(redirectTo || SITE)}`;
  banner({ signup: 'SIGN-UP CODE (would be emailed)', recovery: 'PASSWORD RESET LINK (would be emailed)' }[kind] ?? 'LOGIN CODE (would be emailed)', [`To:   ${email}`, `Code: ${code}`, `Link: ${link}`]);
}

async function auth(req, claims, path, params, body) {
  const email = String(body?.email ?? '').trim().toLowerCase();
  const route = `${req.method} ${path}`;

  if (route === 'POST signup') {
    if (String(body.password ?? '').length < 8) throw authFail(422, 'weak_password', 'Password should be at least 8 characters.');
    let u = await userBy('email', email);
    if (!u) {
      u = (await db.query(`insert into auth.users (email, password_hash, user_metadata) values ($1, $2, $3) returning *`,
        [email, hash(body.password), JSON.stringify(body.data ?? {})])).rows[0];
    }
    if (!u.email_confirmed_at) issueCode(email, 'signup', params.get('redirect_to'));
    return { status: 200, body: publicUser(u) };
  }
  if (route === 'POST token' && params.get('grant_type') === 'password') {
    const u = await userBy('email', email);
    if (!u || !checkHash(String(body.password ?? ''), u.password_hash)) throw authFail(400, 'invalid_credentials', 'Invalid login credentials');
    if (!u.email_confirmed_at) throw authFail(400, 'email_not_confirmed', 'Email not confirmed');
    return { status: 200, body: session(u, [{ method: 'password', timestamp: now() }]) };
  }
  if (route === 'POST token' && params.get('grant_type') === 'refresh_token') {
    const r = refreshTokens.get(body.refresh_token);
    const u = r && (await userBy('id', r.userId));
    if (!u) throw authFail(400, 'refresh_token_not_found', 'Invalid Refresh Token: Refresh Token Not Found');
    refreshTokens.delete(body.refresh_token);
    return { status: 200, body: session(u, r.amr, r.sessionId) };
  }
  if (route === 'GET verify') { // the emailed link: sign in, then back to redirect_to with the session (or the error) after #
    const back = params.get('redirect_to') || SITE;
    const hit = [...codes].find(([, c]) => c.code === params.get('token'));
    if (!hit || Date.now() > hit[1].until) return { status: 303, headers: { location: `${back}#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired` } };
    codes.delete(hit[0]);
    const u = (await db.query(`update auth.users set email_confirmed_at = coalesce(email_confirmed_at, now()) where email = $1 returning *`, [hit[0]])).rows[0];
    const s = session(u, [{ method: 'otp', timestamp: now() }]);
    const kind = hit[1].type === 'signup' || hit[1].type === 'recovery' ? hit[1].type : 'magiclink';
    return { status: 303, headers: { location: `${back}#access_token=${s.access_token}&expires_at=${s.expires_at}&expires_in=3600&refresh_token=${s.refresh_token}&token_type=bearer&type=${kind}` } };
  }
  if (route === 'POST otp') {
    if (!(await userBy('email', email))) throw authFail(422, 'otp_disabled', 'Signups not allowed for otp');
    issueCode(email, 'email', params.get('redirect_to'));
    return { status: 200, body: {} };
  }
  if (route === 'POST verify') {
    const c = codes.get(email);
    const type = body.type === 'signup' ? 'signup' : 'email';
    if (!c || c.code !== String(body.token ?? '').trim() || c.type !== type || Date.now() > c.until) {
      throw authFail(403, 'otp_expired', 'Token has expired or is invalid');
    }
    codes.delete(email);
    const u = (await db.query(`update auth.users set email_confirmed_at = coalesce(email_confirmed_at, now()) where email = $1 returning *`, [email])).rows[0];
    return { status: 200, body: session(u, [{ method: 'otp', timestamp: now() }]) };
  }
  if (route === 'POST recover') { // like Supabase: the same answer whether or not the email has an account
    if (await userBy('email', email)) issueCode(email, 'recovery', params.get('redirect_to'));
    return { status: 200, body: {} };
  }
  if (route === 'POST resend') {
    const u = await userBy('email', email);
    if (u && !u.email_confirmed_at) issueCode(email, 'signup', params.get('redirect_to'));
    return { status: 200, body: {} };
  }
  if (path === 'user' && (req.method === 'GET' || req.method === 'PUT')) {
    if (!claims.sub) throw authFail(401, 'no_authorization', 'This endpoint requires a valid Bearer token');
    if (req.method === 'PUT') {
      if (body.password) await db.query(`update auth.users set password_hash = $2 where id = $1`, [claims.sub, hash(body.password)]);
      if (body.data) await db.query(`update auth.users set user_metadata = user_metadata || $2::jsonb where id = $1`, [claims.sub, JSON.stringify(body.data)]);
    }
    const u = await userBy('id', claims.sub);
    if (!u) throw authFail(403, 'user_not_found', 'User from sub claim in JWT does not exist');
    return { status: 200, body: publicUser(u) };
  }
  if (route === 'POST logout') { // scope=global ends every session of this person, as Supabase does
    const all = params.get('scope') === 'global';
    for (const [t, r] of refreshTokens) if (all ? r.userId === claims.sub : r.sessionId === claims.session_id) refreshTokens.delete(t);
    return { status: 204 };
  }
  if (path === 'admin/users' && req.method === 'POST') {
    if (claims.role !== 'service_role') throw authFail(403, 'not_admin', 'User not allowed');
    if (await userBy('email', email)) throw authFail(422, 'email_exists', 'A user with this email address has already been registered');
    const u = (await db.query(
      `insert into auth.users (email, password_hash, email_confirmed_at, user_metadata) values ($1, $2, $3, $4) returning *`,
      [email, hash(String(body.password ?? randomBytes(12).toString('hex'))), body.email_confirm ? new Date() : null, JSON.stringify(body.user_metadata ?? {})])).rows[0];
    return { status: 200, body: publicUser(u) };
  }
  if (path.startsWith('admin/users/') && req.method === 'DELETE') {
    if (claims.role !== 'service_role') throw authFail(403, 'not_admin', 'User not allowed');
    await db.query(`delete from auth.users where id = $1`, [path.split('/')[2]]);
    return { status: 200, body: {} };
  }
  if (route === 'GET authorize') {
    const back = params.get('redirect_to') ?? SITE;
    return { status: 200, html: `<!doctype html><meta charset="utf-8"><title>Local preview</title><body style="font-family:system-ui;max-width:36rem;margin:4rem auto;line-height:1.5"><h1>Google sign-in isn’t available in the local preview</h1><p>It needs the real Supabase and Google accounts. Use email and password instead.</p><p><a href="${back.replace(/"/g, '')}">Go back</a></p>` };
  }
  throw authFail(404, 'not_found', `Not available in the local preview: ${route}`);
}

// ===== Output =====
function banner(title, lines) {
  const bar = '─'.repeat(64);
  console.log(`\n\x1b[36m${bar}\n ${title}\n${bar}\x1b[0m\n${lines.map((l) => ` ${l}`).join('\n')}\n\x1b[36m${bar}\x1b[0m\n`);
}

// ===== Server =====
const send = (res, { status = 200, headers = {}, body, html }) => {
  if (html) { res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }); return res.end(html); }
  res.writeHead(status, { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers });
  res.end(body === undefined ? undefined : JSON.stringify(body));
};

createServer(async (req, res) => {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'GET,HEAD,POST,PATCH,PUT,DELETE,OPTIONS');
  res.setHeader('access-control-allow-headers', req.headers['access-control-request-headers'] ?? '*');
  res.setHeader('access-control-expose-headers', 'content-range');
  if (req.method === 'OPTIONS') return send(res, { status: 204 });

  const url = new URL(req.url, `http://localhost:${PORT}`);
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString();
  let body = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch { body = Object.fromEntries(new URLSearchParams(raw)); }

  try {
    if (url.pathname === '/mock/turnstile') return send(res, { body: { success: true } });
    if (url.pathname === '/mock/email') {
      const to = [].concat(body.to).join(', ');
      banner('EMAIL (would be sent by Resend)', [`From:    ${body.from}`, `To:      ${to}`, `Subject: ${body.subject}`, '', ...String(body.text).split('\n')]);
      return send(res, { body: { id: randomUUID() } });
    }
    if (url.pathname.startsWith('/storage/v1/')) throw fail(400, 'File uploads and downloads are not available in the local preview.');

    const key = verify(req.headers.apikey);
    const bearer = verify((req.headers.authorization ?? '').replace(/^Bearer /, ''));
    if (!key && url.pathname !== '/auth/v1/authorize' && url.pathname !== '/auth/v1/verify') return send(res, { status: 401, body: { message: 'Invalid API key' } });
    const claims = bearer ?? key ?? { role: 'anon' };

    const m = url.pathname.match(/^\/(rest|auth)\/v1\/(.*)$/);
    if (!m) throw fail(404, 'Not found');
    const [, kind, path] = m;
    if (kind === 'auth') return send(res, await auth(req, claims, path, url.searchParams, body));
    if (path.startsWith('rpc/')) return send(res, await rpc(claims, path.slice(4), body));
    return send(res, await rest(req, claims, path, url.searchParams, body));
  } catch (e) {
    if (e.auth) return send(res, { status: e.status, body: e.auth });
    const code = e.code ?? 'LOCAL';
    const status = e.status ?? { 42501: 403, 23505: 409, 23503: 409 }[code] ?? 400;
    return send(res, { status, body: { code, message: e.message, details: e.detail ?? null, hint: e.hint ?? null } });
  }
}).listen(PORT, () => {
  banner('LOCAL PREVIEW: Supabase, captcha and email stand-ins running', [
    `Stand-in: http://localhost:${PORT} (this computer only)`,
    `Test logins: .local/test-logins.txt`,
    `Login codes and emails will appear in this window.`,
    `Starting the site at ${SITE} …`,
  ]);
  // The site runs as the "local" environment, which reads .dev.vars.local (written here, git-ignored)
  // instead of .dev.vars, so real keys added later are never mixed with these stand-in values.
  const vars = {
    SUPABASE_URL: `http://localhost:${PORT}`, SUPABASE_ANON_KEY: ANON_KEY, SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
    LOCAL_MOCKS_URL: `http://localhost:${PORT}`, TURNSTILE_SITE_KEY: '', TURNSTILE_SECRET: 'local-preview',
    RESEND_API_KEY: 'local-preview', EMAIL_FROM: 'Protonics <hello@localhost>', IP_HASH_SALT: 'local-preview',
    BUSINESS_EMAIL: '', WHATSAPP_NUMBER: '', SOCIAL_LINKS: '',
  };
  writeFileSync(`${ROOT}.dev.vars.local`, '# Written by npm run local. Local stand-in values only, no real keys.\n'
    + Object.entries(vars).map(([k, v]) => `${k}="${v}"`).join('\n') + '\n');
  const site = spawn('npx astro dev --port 4321', { cwd: ROOT, env: { ...process.env, CLOUDFLARE_ENV: 'local' }, stdio: 'inherit', shell: true });
  site.on('exit', (code) => process.exit(code ?? 0));
});
