// Runs the real migrations in an in-process Postgres (PGlite) with Supabase's auth stand-ins,
// then checks the row-level security rules from REQUIREMENTS as each kind of user.
import { PGlite } from '@electric-sql/pglite';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PERMS } from '../src/lib/permissions';

const dir = new URL('../supabase/migrations/', import.meta.url);
const ids = {
  founder: '00000000-0000-0000-0000-000000000001',
  cofounder: '00000000-0000-0000-0000-000000000002',
  employee: '00000000-0000-0000-0000-000000000003',
  customer: '00000000-0000-0000-0000-000000000004',
};
let db;

// Mimic Supabase: anon/authenticated get table grants by default, so RLS must do the protecting.
const SUPABASE_STUB = `
  create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
  create schema auth;
  create table auth.users (id uuid primary key, email text, email_confirmed_at timestamptz, last_sign_in_at timestamptz, created_at timestamptz not null default now() - interval '1 day');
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

// Each test user has one signed-in session, verified with password + code (seeded in beforeAll).
const session = (who) => ids[who]?.replace(/^0/, '5');
const amr = (method, ago = 0) => [{ method, timestamp: Math.floor(Date.now() / 1000) - ago }];

async function as(who, sql, params, claims = {}) {
  const role = who === 'anon' ? 'anon' : who === 'service' ? 'service_role' : 'authenticated';
  const jwt = ids[who] ? JSON.stringify({ sub: ids[who], session_id: session(who), ...claims }) : '';
  return db.transaction(async (tx) => {
    await tx.exec(`set local role ${role}`);
    await tx.query(`select set_config('request.jwt.claims', $1, true)`, [jwt]);
    return tx.query(sql, params);
  });
}
const fails = (p) => p.then(() => { throw new Error('expected failure'); }, (e) => e.message);

beforeAll(async () => {
  db = new PGlite();
  await db.exec(SUPABASE_STUB);
  for (const f of readdirSync(dir).sort()) await db.exec(readFileSync(new URL(f, dir), 'utf8'));
  await db.exec(`
    insert into auth.users (id, email) values ('${ids.founder}', 'f@promote.test'), ('${ids.cofounder}', 'c@promote.test'),
      ('${ids.employee}', 'e@promote.test'), ('${ids.customer}', 'cust@example.com');
    insert into staff (user_id, role, name) values
      ('${ids.founder}', 'founder', 'F'), ('${ids.cofounder}', 'cofounder', 'C'), ('${ids.employee}', 'employee', 'E');
    insert into logins (user_id, session_id) select id, ('5' || substr(id::text, 2))::uuid from auth.users;
    insert into offerings (id, kind, slug, name, publish_at) values
      ('10000000-0000-0000-0000-000000000001', 'service', 'live-svc', 'Live', now() - interval '1 day'),
      ('10000000-0000-0000-0000-000000000002', 'service', 'draft-svc', 'Draft', null),
      ('10000000-0000-0000-0000-000000000003', 'service', 'later-svc', 'Scheduled', now() + interval '1 day');
    insert into offerings (id, kind, slug, name, product_type, action, publish_at) values
      ('10000000-0000-0000-0000-000000000004', 'product', 'cam', 'Camera kit', 'hardware', 'waitlist', now() - interval '1 day');
    insert into reviews (name, email, rating, body, status) values
      ('Asha', 'asha@example.com', 5, 'Good', 'approved'), ('Ravi', 'ravi@example.com', 4, 'Pending one', 'pending');
    insert into consents (user_id, form, policy_version, adult) values ('${ids.customer}', 'signup', 'test', true);
  `);
});

const enquiry = (extra = {}) => JSON.stringify({
  name: 'Meena', email: 'meena@example.com', phone: '+91 98765 43210', meeting_type: 'call',
  flexible_window: 'weekday evenings', offering_ids: ['10000000-0000-0000-0000-000000000001'], consent: true, ...extra,
});

describe('public visitor', () => {
  it('sees only live catalog rows (drafts and scheduled stay hidden)', async () => {
    const { rows } = await as('anon', 'select slug from offerings order by slug');
    expect(rows.map((r) => r.slug)).toEqual(['cam', 'live-svc']);
  });
  it('cannot read enquiries, reviews or history directly', async () => {
    for (const t of ['enquiries', 'reviews', 'audit_log', 'staff']) {
      expect(await fails(as('anon', `select * from ${t}`))).toMatch(/permission denied/);
    }
  });
  it('sees approved reviews only, and never an email address', async () => {
    const { rows, fields } = await as('anon', 'select * from public_reviews()');
    expect(rows.map((r) => r.name)).toEqual(['Asha']);
    expect(fields.map((f) => f.name)).not.toContain('email');
    expect((await as('customer', 'select name from public_reviews()')).rows.map((r) => r.name)).toEqual(['Asha']);
  });
  it('reaches staff-only lists through functions only: anon is refused, a customer gets nothing (0018)', async () => {
    for (const fn of ['my_projects()', 'project_team()']) {
      expect(await fails(as('anon', `select * from ${fn}`))).toMatch(/permission denied/);
      expect((await as('customer', `select * from ${fn}`)).rows).toHaveLength(0);
    }
    for (const sql of [`update reviews set body = 'x'`, 'delete from reviews', `insert into reviews (name, rating, body) values ('x', 1, 'x')`]) {
      expect(await fails(as('anon', sql))).toMatch(/permission denied/);
    }
  });
  it('no public view runs with its owner’s rights (Security Advisor: security_definer_view, 0018)', async () => {
    const views = await db.query(`select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('v', 'm') and not coalesce(c.reloptions @> '{security_invoker=true}', false)`);
    expect(views.rows).toEqual([]);
  });
  it('cannot call the submit functions (only the server can, after the captcha)', async () => {
    expect(await fails(as('anon', `select submit_enquiry($1, 'x')`, [enquiry()]))).toMatch(/permission denied/);
  });
});

describe('enquiry submission (server)', () => {
  it('stores a valid enquiry', async () => {
    const { rows } = await as('service', `select submit_enquiry($1, 'ip-a') as id`, [enquiry()]);
    expect(rows[0].id).toBeTruthy();
  });
  it('stores the urgent flag (off unless ticked)', async () => {
    const id = (await as('service', `select submit_enquiry($1, 'ip-u') as id`, [enquiry({ urgent: true })])).rows[0].id;
    const plain = (await as('service', `select submit_enquiry($1, 'ip-u') as id`, [enquiry()])).rows[0].id;
    const { rows } = await db.query(`select id, urgent from enquiries where id in ($1, $2)`, [id, plain]);
    expect(Object.fromEntries(rows.map((r) => [r.id, r.urgent]))).toEqual({ [id]: true, [plain]: false });
  });
  it('urgent alerts go to active founder and co-founder only, and only the server can look them up', async () => {
    const { rows } = await as('service', 'select founder_emails() as e');
    expect(rows.map((r) => r.e).sort()).toEqual(['c@promote.test', 'f@promote.test']);
    expect(await fails(as('anon', 'select founder_emails()'))).toMatch(/permission denied/);
    expect(await fails(as('founder', 'select founder_emails()'))).toMatch(/permission denied/);
  });
  it('rejects a call less than 24 hours away and in-person less than 36 hours away', async () => {
    const soon = new Date(Date.now() + 20 * 3600e3).toISOString();
    const mid = new Date(Date.now() + 30 * 3600e3).toISOString();
    expect(await fails(as('service', `select submit_enquiry($1, 'ip-b')`, [enquiry({ preferred_at: soon })]))).toMatch(/too_soon/);
    await as('service', `select submit_enquiry($1, 'ip-b')`, [enquiry({ preferred_at: mid })]);
    expect(await fails(as('service', `select submit_enquiry($1, 'ip-b')`, [enquiry({ preferred_at: mid, meeting_type: 'in_person' })]))).toMatch(/too_soon/);
  });
  it('rejects draft or unknown services', async () => {
    const e = enquiry({ offering_ids: ['10000000-0000-0000-0000-000000000002'] });
    expect(await fails(as('service', `select submit_enquiry($1, 'ip-c')`, [e]))).toMatch(/unknown_offering/);
  });
  it('rate-limits one address to 5 per hour', async () => {
    for (let i = 0; i < 5; i++) await as('service', `select submit_enquiry($1, 'ip-d')`, [enquiry()]);
    expect(await fails(as('service', `select submit_enquiry($1, 'ip-d')`, [enquiry()]))).toMatch(/rate_limited/);
  });
  it('rejects a bad email at the database too', async () => {
    expect(await fails(as('service', `select submit_enquiry($1, 'ip-e')`, [enquiry({ email: 'nope' })]))).toMatch(/check/);
  });
});

describe('staff permissions', () => {
  it('employee can moderate reviews by default, and it is recorded with who did it', async () => {
    const r = await as('employee', `update reviews set status = 'approved' where name = 'Ravi' returning moderated_by`);
    expect(r.rows[0].moderated_by).toBe(ids.employee);
    const { rows } = await as('founder', `select actor, detail from audit_log where entity = 'reviews' order by id desc limit 1`);
    expect(rows[0].actor).toBe(ids.employee);
    expect(rows[0].detail.status).toBe('approved');
  });
  it('employee cannot publish, see enquiries or read history', async () => {
    expect((await as('employee', `update offerings set publish_at = now() where slug = 'draft-svc' returning id`)).rows).toHaveLength(0);
    expect((await as('employee', 'select * from enquiries')).rows).toHaveLength(0);
    expect((await as('employee', 'select * from audit_log')).rows).toHaveLength(0);
  });
  it('employee with catalog:edit can edit a draft but still not publish it', async () => {
    await db.query(`update staff set perms = perms || '{catalog:view,catalog:edit}' where user_id = $1`, [ids.employee]);
    const r = await as('employee', `update offerings set summary = 'x' where slug = 'draft-svc' returning id`);
    expect(r.rows).toHaveLength(1);
    expect(await fails(as('employee', `update offerings set publish_at = now() where slug = 'draft-svc'`))).toMatch(/not_allowed_to_publish/);
  });
  it('co-founder can publish but cannot delete catalog items; founder can delete', async () => {
    await as('cofounder', `update offerings set publish_at = now() where slug = 'later-svc'`);
    expect((await as('cofounder', `delete from offerings where slug = 'draft-svc' returning id`)).rows).toHaveLength(0);
    expect((await as('founder', `delete from offerings where slug = 'draft-svc' returning id`)).rows).toHaveLength(1);
  });
  it('a deactivated employee loses access', async () => {
    await db.query(`update staff set active = false where user_id = $1`, [ids.employee]);
    expect((await as('employee', 'select * from reviews')).rows).toHaveLength(0);
    await db.query(`update staff set active = true where user_id = $1`, [ids.employee]);
  });
  it('a customer has no staff access', async () => {
    expect((await as('customer', 'select * from enquiries')).rows).toHaveLength(0);
    expect((await as('customer', `update offerings set name = 'x' returning id`)).rows).toHaveLength(0);
  });
});

describe('waitlist', () => {
  it('a signed-in customer can join a waitlist product, once', async () => {
    await as('customer', `insert into waitlist (offering_id) values ('10000000-0000-0000-0000-000000000004')`);
    expect(await fails(as('customer', `insert into waitlist (offering_id) values ('10000000-0000-0000-0000-000000000004')`))).toMatch(/duplicate/);
  });
  it('cannot join a service (no waitlist action) or sign someone else up', async () => {
    expect(await fails(as('customer', `insert into waitlist (offering_id) values ('10000000-0000-0000-0000-000000000001')`))).toMatch(/row-level security/);
    expect(await fails(as('customer', `insert into waitlist (user_id, offering_id) values ('${ids.founder}', '10000000-0000-0000-0000-000000000004')`))).toMatch(/row-level security/);
  });
  it('anonymous visitors cannot join', async () => {
    expect(await fails(as('anon', `insert into waitlist (offering_id) values ('10000000-0000-0000-0000-000000000004')`))).toMatch(/permission denied|row-level/);
  });
  it('a password-only customer session (code not entered) cannot join; a Google session can', async () => {
    await db.query(`delete from waitlist where user_id = $1`, [ids.customer]);
    const sql = `insert into waitlist (offering_id) values ('10000000-0000-0000-0000-000000000004')`;
    const other = '70000000-0000-0000-0000-000000000001';
    expect(await fails(as('customer', sql, [], { session_id: other, amr: amr('password') }))).toMatch(/row-level security/);
    await as('customer', sql, [], { session_id: other, amr: amr('oauth') });
  });
});

describe('customer sign-in (code on every login)', () => {
  const S = (n) => `80000000-0000-0000-0000-00000000000${n}`;
  const ok = (who, fn, claims) => as(who, `select ${fn} as ok`, [], claims).then((r) => r.rows[0].ok);
  const NEW = '00000000-0000-0000-0000-0000000000a1';
  beforeAll(() => db.query(`insert into auth.users (id, created_at) values ('${NEW}', now())`));

  it('password then code verifies the code session for customer actions', async () => {
    expect(await ok('customer', 'begin_login()', { session_id: S(1), amr: amr('password') })).toBe(true);
    expect(await ok('customer', 'finish_login()', { session_id: S(2), amr: amr('otp') })).toBe(true);
    expect(await ok('customer', 'customer_ok()', { session_id: S(2) })).toBe(true);
    expect(await ok('customer', 'customer_ok()', { session_id: S(1) })).toBe(false);
  });
  it('a code alone (no password first) does not log an existing customer in', async () => {
    expect(await ok('customer', 'finish_login()', { session_id: S(3), amr: amr('otp') })).toBe(false);
  });
  it('a brand-new sign-up is logged in by its sign-up code', async () => {
    const r = await db.transaction(async (tx) => {
      await tx.exec('set local role authenticated');
      await tx.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: NEW, session_id: S(4), amr: amr('otp') })]);
      const done = (await tx.query('select finish_login() as ok')).rows[0].ok;
      return { done, can: (await tx.query('select customer_ok() as c')).rows[0].c };
    });
    expect(r).toEqual({ done: true, can: true });
  });
  it('a customer verified session never gives staff rights', async () => {
    expect(await ok('customer', 'is_staff()', { session_id: S(2) })).toBe(false);
  });
});

describe('admin sign-in (password, then emailed code)', () => {
  const S1 = '60000000-0000-0000-0000-000000000001';
  const S2 = '60000000-0000-0000-0000-000000000002';
  const S3 = '60000000-0000-0000-0000-000000000003';
  const pw = (sid, ago) => ({ session_id: sid, amr: amr('password', ago) });
  const code = (sid) => ({ session_id: sid, amr: amr('otp') });
  const ok = (who, fn, claims) => as(who, `select ${fn} as ok`, [], claims).then((r) => r.rows[0].ok);

  it('a password-only session has no staff rights', async () => {
    expect((await as('founder', 'select * from enquiries', [], pw(S1))).rows).toHaveLength(0);
  });
  it('an emailed code without the password step first is refused', async () => {
    expect(await ok('founder', 'finish_admin_login()', code(S1))).toBe(false);
    expect(await ok('founder', `has_perm('enquiries', 'view')`, code(S1))).toBe(false);
  });
  it('password, then code within 10 minutes, unlocks only the code session, once', async () => {
    expect(await ok('founder', 'begin_admin_login()', pw(S2))).toBe(true);
    expect(await ok('founder', 'finish_admin_login()', code(S3))).toBe(true);
    expect(await ok('founder', `has_perm('enquiries', 'view')`, { session_id: S3 })).toBe(true);
    expect(await ok('founder', `has_perm('enquiries', 'view')`, { session_id: S2 })).toBe(false);
    expect(await ok('founder', 'finish_admin_login()', code(S1))).toBe(false);
  });
  it('a stale password login, a customer, or a deactivated employee cannot start', async () => {
    expect(await ok('founder', 'begin_admin_login()', pw(S1, 900))).toBe(false);
    expect(await ok('customer', 'begin_admin_login()', pw(S1))).toBe(false);
    await db.query(`update staff set active = false where user_id = $1`, [ids.employee]);
    expect(await ok('employee', 'begin_admin_login()', pw(S1))).toBe(false);
    await db.query(`update staff set active = true where user_id = $1`, [ids.employee]);
  });
  it('a verified session expires after 12 hours', async () => {
    await db.query(`update logins set at = now() - interval '13 hours' where session_id = $1`, [S3]);
    expect(await ok('founder', 'is_staff()', { session_id: S3 })).toBe(false);
  });
  it('nobody reads or writes the login table directly', async () => {
    expect(await fails(as('founder', 'select * from logins'))).toMatch(/permission denied/);
    expect(await fails(as('founder', `insert into logins (user_id, session_id) values ($1, $2)`, [ids.founder, S1]))).toMatch(/permission denied/);
  });
});

describe('admin portal rules', () => {
  const post = (slug) => as('founder', `insert into work_posts (slug, title, body) values ($1, 'T', 'B') returning id`, [slug]).then((r) => r.rows[0].id);

  it('employee cannot create a published or scheduled item, or open downloads', async () => {
    await db.query(`update staff set perms = perms || '{work:view,work:add,work:edit,catalog:add}' where user_id = $1`, [ids.employee]);
    expect(await fails(as('employee', `insert into work_posts (slug, title, body, publish_at) values ('e1', 'T', 'B', now() + interval '1 day')`))).toMatch(/row-level security|not_allowed/);
    expect(await fails(as('employee', `insert into offerings (kind, slug, name, product_type, action, downloads_at) values ('product', 'e2', 'P', 'software', 'download', now())`))).toMatch(/not_allowed_to_publish/);
    expect((await as('employee', `insert into work_posts (slug, title, body) values ('e3', 'T', 'B') returning id`)).rows).toHaveLength(1);
  });
  it('employee cannot edit a live or scheduled item (that would change the public site)', async () => {
    expect(await fails(as('employee', `update offerings set summary = 'x' where slug = 'live-svc'`))).toMatch(/not_allowed_to_publish/);
    await as('founder', `update offerings set publish_at = now() + interval '1 day' where slug = 'later-svc'`);
    expect(await fails(as('employee', `update offerings set summary = 'x' where slug = 'later-svc'`))).toMatch(/not_allowed_to_publish/);
  });
  it('employee with delete rights can delete a draft but not take down a live post', async () => {
    await db.query(`update staff set perms = perms || '{work:delete}' where user_id = $1`, [ids.employee]);
    const live = await post('live-post');
    await as('founder', `update work_posts set publish_at = now() where id = $1`, [live]);
    expect((await as('employee', `delete from work_posts where id = $1 returning id`, [live])).rows).toHaveLength(0);
    expect((await as('employee', `delete from work_posts where id = $1 returning id`, [await post('draft-post')])).rows).toHaveLength(1);
  });
  it('co-founder can schedule, open downloads and delete Our Work posts, but not catalog items', async () => {
    const r = await as('cofounder', `update offerings set action = 'download', product_type = 'software', downloads_at = now() + interval '2 days' where slug = 'cam' returning id`);
    expect(r.rows).toHaveLength(1);
    expect((await as('cofounder', `delete from work_posts where slug = 'live-post' returning id`)).rows).toHaveLength(1);
    expect((await as('cofounder', `delete from offerings where slug = 'cam' returning id`)).rows).toHaveLength(0);
  });
  it('enquiry status changes need enquiries:edit and are recorded in history', async () => {
    const { rows: [e] } = await as('service', `select id from enquiries limit 1`);
    expect((await as('employee', `update enquiries set status = 'contacted' where id = $1 returning id`, [e.id])).rows).toHaveLength(0);
    await as('cofounder', `update enquiries set status = 'contacted' where id = $1`, [e.id]);
    const { rows } = await as('founder', `select actor, detail from audit_log where entity = 'enquiries' order by id desc limit 1`);
    expect(rows[0]).toEqual({ actor: ids.cofounder, detail: { status: 'contacted' } });
  });
  it('review moderation sets status and label; without approve permission nothing changes', async () => {
    const r = await as('cofounder', `update reviews set status = 'rejected', label = 'client' where name = 'Asha' returning label`);
    expect(r.rows[0].label).toBe('client');
    await db.query(`update staff set perms = array_remove(perms, 'reviews:approve') where user_id = $1`, [ids.employee]);
    expect((await as('employee', `update reviews set status = 'approved' returning id`)).rows).toHaveLength(0);
    await db.query(`update staff set perms = perms || '{reviews:approve}' where user_id = $1`, [ids.employee]);
  });
});

describe('employees', () => {
  const E2 = '00000000-0000-0000-0000-000000000005';
  beforeAll(() => db.query(`insert into auth.users (id) values ('${E2}')`));

  it('co-founder adds an employee, sets permissions and deactivates them; it is in history', async () => {
    await as('cofounder', `insert into staff (user_id, role, name, perms) values ($1, 'employee', 'New', '{enquiries:view}')`, [E2]);
    await as('cofounder', `update staff set perms = '{enquiries:view,enquiries:edit}', active = false where user_id = $1`, [E2]);
    const { rows } = await as('founder', `select action, actor, detail from audit_log where entity = 'staff' and entity_id = $1 order by id`, [E2]);
    expect(rows.map((r) => [r.action, r.actor])).toEqual([['insert', ids.cofounder], ['update', ids.cofounder]]);
    expect(rows[1].detail).toEqual({ perms: ['enquiries:view', 'enquiries:edit'], active: false });
  });
  it('nobody can create a co-founder, change the founder, promote an employee or delete staff', async () => {
    expect(await fails(as('founder', `insert into staff (user_id, role, name) values ($1, 'cofounder', 'X')`, [ids.customer]))).toMatch(/row-level security/);
    expect((await as('cofounder', `update staff set active = false where user_id = $1 returning user_id`, [ids.founder])).rows).toHaveLength(0);
    expect(await fails(as('cofounder', `update staff set role = 'founder' where user_id = $1`, [E2]))).toMatch(/row-level security/);
    expect((await as('founder', `delete from staff where user_id = $1 returning user_id`, [E2])).rows).toHaveLength(0);
  });
  it('an employee given employees:edit still cannot change their own row', async () => {
    await db.query(`update staff set perms = perms || '{employees:edit}' where user_id = $1`, [ids.employee]);
    expect((await as('employee', `update staff set perms = '{history:view}' where user_id = $1 returning user_id`, [ids.employee])).rows).toHaveLength(0);
    await db.query(`update staff set perms = array_remove(perms, 'employees:edit') where user_id = $1`, [ids.employee]);
  });
  it('an employee without employees:add cannot add staff', async () => {
    expect(await fails(as('employee', `insert into staff (user_id, role, name) values ($1, 'employee', 'X')`, [ids.customer]))).toMatch(/row-level security/);
  });
});

describe('product files', () => {
  const upload = (who, name) => as(who, `insert into storage.objects (bucket_id, name) values ('downloads', $1) returning id`, [name]);

  it('the downloads bucket is created private', async () => {
    expect((await db.query(`select public from storage.buckets where id = 'downloads'`)).rows).toEqual([{ public: false }]);
  });
  it('staff with catalog:edit upload to the private bucket; customers and visitors cannot', async () => {
    expect((await upload('founder', 'p/a.zip')).rows).toHaveLength(1);
    expect(await fails(upload('customer', 'p/b.zip'))).toMatch(/row-level security/);
    expect(await fails(upload('anon', 'p/c.zip'))).toMatch(/row-level security/);
    expect((await as('customer', `select * from storage.objects`)).rows).toHaveLength(0);
  });
  it('employee can attach a file to a draft product but not to a live one', async () => {
    await db.query(`insert into offerings (id, kind, slug, name, product_type, action) values ('10000000-0000-0000-0000-000000000009', 'product', 'app', 'App', 'software', 'download')`);
    const add = (id, path) => as('employee', `insert into offering_files (offering_id, name, storage_path) values ($1, 'f.zip', $2) returning id`, [id, path]);
    expect((await add('10000000-0000-0000-0000-000000000009', 'p/1.zip')).rows).toHaveLength(1);
    expect(await fails(add('10000000-0000-0000-0000-000000000004', 'p/2.zip'))).toMatch(/row-level security/);
  });
});

describe('website editor (slice 9)', () => {
  const sections = (title) => JSON.stringify([{ id: 'a', style: 'hero', visible: true, fields: { title } }]);
  const publish = (who, title, at = 'now()') =>
    as(who, `insert into page_versions (page, sections, publish_at) values ('home', $1, ${at}) returning id, published_by`, [sections(title)]);
  const live = (who = 'anon') =>
    as(who, `select sections->0->'fields'->>'title' as t from page_versions where page = 'home' order by publish_at desc, id desc limit 1`).then((r) => r.rows[0]?.t);

  it('founder publishes; the version is stamped with who published it', async () => {
    const { rows } = await publish('founder', 'First');
    expect(rows[0].published_by).toBe(ids.founder);
    expect(await live()).toBe('First');
  });
  it('a scheduled version stays hidden from visitors until its time', async () => {
    await publish('founder', 'Later', `now() + interval '1 day'`);
    expect(await live()).toBe('First');
    expect((await as('founder', `select count(*)::int as n from page_versions where publish_at > now()`)).rows[0].n).toBe(1);
  });
  it('visitors cannot read drafts or publish', async () => {
    expect(await fails(as('anon', `select * from page_drafts`))).toMatch(/permission denied/);
    expect(await fails(publish('anon', 'Hack'))).toMatch(/permission denied|row-level/);
  });
  it('an employee with editor:edit saves drafts but can never publish', async () => {
    await db.query(`update staff set perms = perms || '{editor:view,editor:edit}' where user_id = $1`, [ids.employee]);
    const r = await as('employee', `insert into page_drafts (page, sections) values ('home', $1) returning updated_by`, [sections('Draft')]);
    expect(r.rows[0].updated_by).toBe(ids.employee);
    expect(await fails(publish('employee', 'Nope'))).toMatch(/row-level security/);
  });
  it('an employee without editor rights cannot touch drafts', async () => {
    await db.query(`update staff set perms = '{reviews:view,reviews:approve}' where user_id = $1`, [ids.employee]);
    expect((await as('employee', `update page_drafts set sections = '[]' returning page`)).rows).toHaveLength(0);
  });
  it('published versions can never be changed or deleted, even by the founder', async () => {
    expect((await as('founder', `update page_versions set sections = '[]' returning id`)).rows).toHaveLength(0);
    expect((await as('founder', `delete from page_versions returning id`)).rows).toHaveLength(0);
  });
  it('restore publishes a copy and leaves enquiries, reviews and staff untouched', async () => {
    const count = async () => (await db.query(`select (select count(*) from enquiries) e, (select count(*) from reviews) r,
      (select md5(string_agg(s::text, ',' order by user_id)) from staff s) st`)).rows[0];
    const before = await count();
    const old = (await db.query(`select id from page_versions order by id limit 1`)).rows[0].id;
    await as('founder', `insert into page_versions (page, sections, restored_from) select page, sections, id from page_versions where id = $1`, [old]);
    expect(await live()).toBe('First');
    expect(await count()).toEqual(before);
  });
  it('every editor change is in the history', async () => {
    const { rows } = await db.query(`select entity, count(*)::int n from audit_log where entity in ('page_drafts', 'page_versions') group by entity order by entity`);
    expect(rows.map((r) => r.entity)).toEqual(['page_drafts', 'page_versions']);
  });
  it('the site-media bucket is public and only editor staff upload to it', async () => {
    expect((await db.query(`select public, file_size_limit, allowed_mime_types from storage.buckets where id = 'site-media'`)).rows)
      .toEqual([{ public: true, file_size_limit: 5242880, allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp'] }]);
    expect(await fails(as('customer', `insert into storage.objects (bucket_id, name) values ('site-media', 'x.png')`))).toMatch(/row-level security/);
    expect((await as('founder', `insert into storage.objects (bucket_id, name) values ('site-media', 'y.png') returning id`)).rows).toHaveLength(1);
  });
});

describe('money (slice 10)', () => {
  const C = '30000000-0000-0000-0000-000000000001';
  const P = '30000000-0000-0000-0000-000000000002';
  const P2 = '30000000-0000-0000-0000-000000000003';
  beforeAll(async () => {
    await db.query(`update staff set perms = '{reviews:view,reviews:approve}' where user_id = $1`, [ids.employee]);
    await as('founder', `insert into customers (id, name, business, email) values ($1, 'Meena', 'Cafe', 'meena@example.com')`, [C]);
    await as('founder', `insert into projects (id, customer_id, title, agreed_price, terms) values ($1, $2, 'Website', 2000000, '{"service": true, "trialDays": 14, "balanceDays": 5}'),
      ($3, $2, 'Other job', 500000, '{"service": false, "advancePct": 40, "balanceDays": 5}')`, [P, C, P2]);
    await as('founder', `insert into assignments (project_id, staff_id, fee) values ($1, $2, 300000)`, [P, ids.employee]);
  });

  it('founders record customers, projects and payments; visitors see nothing', async () => {
    const r = await as('founder', `insert into payments (project_id, amount, method, paid_on, reference) values ($1, 400000, 'upi', '2026-01-02', 'UTR123') returning created_by`, [P]);
    expect(r.rows[0].created_by).toBe(ids.founder);
    for (const t of ['customers', 'projects', 'payments', 'expenses', 'employee_payments', 'assignments']) {
      expect(await fails(as('anon', `select * from ${t}`))).toMatch(/permission denied/);
    }
  });
  it('the same UPI/bank reference can’t be counted twice, typed or imported', async () => {
    expect(await fails(as('founder', `insert into payments (project_id, amount, method, paid_on, reference, source) values ($1, 400000, 'upi', '2026-01-02', 'utr123', 'import')`, [P]))).toMatch(/duplicate/);
  });
  it('an employee without finance access sees no money: no customers, prices or payments', async () => {
    for (const t of ['customers', 'projects', 'payments', 'expenses']) expect((await as('employee', `select * from ${t}`)).rows).toHaveLength(0);
  });
  it('an employee sees only assigned projects, without prices, and their own fee', async () => {
    const { rows, fields } = await as('employee', `select * from my_projects()`);
    expect(rows.map((r) => r.title)).toEqual(['Website']);
    expect(fields.map((f) => f.name)).not.toContain('agreed_price');
    expect(fields.map((f) => f.name)).not.toContain('terms');
    expect((await as('employee', `select fee from assignments`)).rows).toEqual([{ fee: 300000 }]);
    expect((await as('customer', `select * from my_projects()`)).rows).toHaveLength(0);
  });
  it('employee pay becomes an expense linked to the project and follows edits', async () => {
    const { rows } = await as('founder', `insert into employee_payments (staff_id, project_id, amount, paid_on) values ($1, $2, 100000, '2026-01-05') returning id`, [ids.employee, P]);
    await as('founder', `update employee_payments set amount = 150000 where id = $1`, [rows[0].id]);
    const ex = (await as('founder', `select category, amount, project_id from expenses where employee_payment_id = $1`, [rows[0].id])).rows;
    expect(ex).toEqual([{ category: 'Employee pay', amount: 150000, project_id: P }]);
  });
  it('the linked expense can’t be edited or deleted on its own', async () => {
    expect((await as('founder', `update expenses set amount = 1 where employee_payment_id is not null returning id`)).rows).toHaveLength(0);
    expect((await as('founder', `delete from expenses where employee_payment_id is not null returning id`)).rows).toHaveLength(0);
  });
  it('an employee sees only their own pay', async () => {
    await as('founder', `insert into employee_payments (staff_id, amount, paid_on) values ($1, 999, '2026-01-06')`, [ids.cofounder]);
    const own = (await as('employee', `select staff_id from employee_payments`)).rows;
    expect(own.every((r) => r.staff_id === ids.employee)).toBe(true);
    expect(own.length).toBeGreaterThan(0);
  });
  it('a finance:view grant lets an employee see company money (REQUIREMENTS §15 exception)', async () => {
    // Since 0014 projects are their own area (D106): company money plus seeing all projects.
    await db.query(`update staff set perms = perms || '{finance:view,projects:view}' where user_id = $1`, [ids.employee]);
    expect((await as('employee', `select * from projects`)).rows).toHaveLength(2);
    expect(await fails(as('employee', `insert into customers (name) values ('X')`))).toMatch(/row-level security/);
    await db.query(`update staff set perms = array_remove(array_remove(perms, 'finance:view'), 'projects:view') where user_id = $1`, [ids.employee]);
  });
  it('only Money Manage changes a service’s payment policy; existing project terms never change with it', async () => {
    const live = (await db.query(`select id from offerings where slug = 'live-svc'`)).rows[0].id;
    await db.query(`update staff set perms = perms || '{catalog:view,catalog:edit,finance:view,finance:edit}' where user_id = $1`, [ids.employee]);
    expect(await fails(as('employee', `insert into offering_policies (offering_id, policy) values ($1, '{"service": false, "advancePct": 30}')`, [live]))).toMatch(/row-level security/);
    await as('cofounder', `insert into offering_policies (offering_id, policy) values ($1, '{"service": true, "trialDays": 21, "balanceDays": 5}')`, [live]);
    expect((await as('founder', `select terms->>'trialDays' as d from projects where id = $1`, [P])).rows[0].d).toBe('14');
    expect(await fails(as('cofounder', `update offering_policies set policy = '{"trialDays": 900}' where offering_id = $1`, [live]))).toMatch(/check/);
    await db.query(`update staff set perms = perms || '{finance:manage}' where user_id = $1`, [ids.employee]);
    expect((await as('employee', `update offering_policies set policy = '{"service": true, "trialDays": 10, "balanceDays": 5}' where offering_id = $1 returning offering_id`, [live])).rows).toHaveLength(1);
    await db.query(`update staff set perms = '{reviews:view,reviews:approve,catalog:view}' where user_id = $1`, [ids.employee]);
  });
  it('service payment terms are hidden from visitors and customers', async () => {
    expect(await fails(as('anon', `select payment_policy from offerings`))).toMatch(/does not exist/);
    expect(await fails(as('anon', `select * from offering_policies`))).toMatch(/permission denied/);
    expect((await as('customer', `select * from offering_policies`)).rows).toHaveLength(0);
    expect((await as('employee', `select * from offering_policies`)).rows).toHaveLength(1);
  });
  it('without Money Manage nobody sets or changes payment terms; new projects get the service terms', async () => {
    await db.query(`update staff set perms = perms || '{finance:view,finance:add,finance:edit,projects:view,projects:add,projects:edit}' where user_id = $1`, [ids.employee]);
    const r = await as('employee', `insert into projects (customer_id, title, terms) values ($1, 'Sneaky', '{"service": false, "advancePct": 1}') returning terms`, [C]);
    expect(r.rows[0].terms).toEqual({ service: true, trialDays: 14, balanceDays: 5 });
    expect(await fails(as('employee', `update projects set terms = '{"service": false, "advancePct": 1}' where id = $1`, [P]))).toMatch(/not_allowed/);
    expect((await as('employee', `update projects set notes = 'ok' where id = $1 returning id`, [P])).rows).toHaveLength(1);
    expect(await fails(as('founder', `update projects set terms = '{"service": true, "trialDays": 0}' where id = $1`, [P]))).toMatch(/check/);
    await db.query(`update staff set perms = perms || '{finance:manage}' where user_id = $1`, [ids.employee]);
    expect((await as('employee', `update projects set terms = '{"service": true, "trialDays": 30, "balanceDays": 5}' where id = $1 returning id`, [P])).rows).toHaveLength(1);
    await db.query(`update staff set perms = '{reviews:view,reviews:approve}' where user_id = $1`, [ids.employee]);
  });
  it('every money change is in the history', async () => {
    const { rows } = await db.query(`select distinct entity from audit_log where entity in ('customers','projects','payments','employee_payments','assignments') order by entity`);
    expect(rows.map((r) => r.entity)).toEqual(['assignments', 'customers', 'employee_payments', 'payments', 'projects']);
  });
});

describe('recurring billing and overdue (slice 11)', () => {
  const C = '40000000-0000-0000-0000-000000000001';
  const S = '40000000-0000-0000-0000-000000000002';
  const C2 = '40000000-0000-0000-0000-000000000003';
  const S2 = '40000000-0000-0000-0000-000000000004';
  const tick = (day) => as('service', `select billing_tick($1::date) as r`, [day]).then((r) => r.rows[0].r);
  const queued = (subject) => db.query(`select to_email from email_queue where subject like $1`, [subject]).then((r) => r.rows);
  const status = () => db.query(`select status from subscriptions where id = $1`, [S]).then((r) => r.rows[0].status);
  beforeAll(async () => {
    await as('founder', `insert into customers (id, name, email) values ($1, 'Ravi', 'ravi@example.com'), ($2, 'Late Co', 'late@example.com')`, [C, C2]);
    await as('founder', `insert into subscriptions (id, customer_id, title, amount, interval, bill_timing, starts_on, grace_days)
      values ($1, $2, 'Chatbot care', 100000, 'monthly', 'before', '2026-01-01', 5)`, [S, C]);
  });

  it('creates the first due on its date; nothing is overdue yet', async () => {
    expect(await tick('2026-01-01')).toMatchObject({ dues_created: 1, overdue: 0 });
    const { rows } = await db.query(`select to_char(due_on, 'YYYY-MM-DD') d, to_char(period_end, 'YYYY-MM-DD') e from dues where subscription_id = $1`, [S]);
    expect(rows).toEqual([{ d: '2026-01-01', e: '2026-01-31' }]);
  });
  it('the day after the due date: customer emailed, team alerted, 5-day grace starts', async () => {
    expect(await tick('2026-01-02')).toMatchObject({ overdue: 1, suspension_tasks: 0 });
    expect(await queued('Payment overdue%')).toEqual([{ to_email: 'ravi@example.com' }]);
    const { rows } = await db.query(`select to_char(grace_ends_on, 'YYYY-MM-DD') g from dues where subscription_id = $1`, [S]);
    expect(rows[0].g).toBe('2026-01-06');
    expect((await db.query(`select kind from alerts where subscription_id = $1`, [S])).rows).toEqual([{ kind: 'overdue' }]);
  });
  it('grace over and unpaid: one suspension task, and the service is NOT suspended', async () => {
    expect(await tick('2026-01-07')).toMatchObject({ suspension_tasks: 1 });
    expect(await tick('2026-01-07')).toMatchObject({ suspension_tasks: 0 });
    expect(await status()).toBe('active');
  });
  it('nobody can mark a service suspended without confirming the task', async () => {
    expect(await fails(as('founder', `update subscriptions set status = 'suspended' where id = $1`, [S]))).toMatch(/confirm_task_first/);
    expect(await fails(as('founder', `update subscriptions set starts_on = '2026-01-15' where id = $1`, [S]))).toMatch(/schedule_fixed/);
    await as('founder', `update subscriptions set amount = 120000 where id = $1`, [S]);
    await as('founder', `update subscriptions set amount = 100000 where id = $1`, [S]);
    expect(await status()).toBe('active');
  });
  it('confirming the task suspends it and emails the customer that the service stopped', async () => {
    await as('founder', `update billing_tasks set status = 'done' where subscription_id = $1 and kind = 'suspend'`, [S]);
    expect(await status()).toBe('suspended');
    expect(await queued('Service stopped%')).toEqual([{ to_email: 'ravi@example.com' }]);
    expect((await db.query(`select done_by from billing_tasks where subscription_id = $1`, [S])).rows[0].done_by).toBe(ids.founder);
    expect(await fails(as('founder', `update billing_tasks set status = 'cancelled' where subscription_id = $1`, [S]))).toMatch(/task_already_closed/);
  });
  it('paying the due marks it paid and queues a receipt', async () => {
    const due = (await db.query(`select id from dues where subscription_id = $1`, [S])).rows[0].id;
    await as('founder', `insert into payments (due_id, amount, method, paid_on, reference) values ($1, 100000, 'upi', '2026-01-08', 'UTR-SUB1')`, [due]);
    expect((await db.query(`select to_char(paid_on, 'YYYY-MM-DD') p from dues where id = $1`, [due])).rows[0].p).toBe('2026-01-08');
    expect(await queued('Payment received%')).toEqual([{ to_email: 'ravi@example.com' }]);
  });
  it('all cleared while suspended: a reactivation task; active again only after confirming', async () => {
    expect(await tick('2026-01-09')).toMatchObject({ reactivation_tasks: 1 });
    expect(await status()).toBe('suspended');
    await as('founder', `update billing_tasks set status = 'done' where subscription_id = $1 and kind = 'reactivate'`, [S]);
    expect(await status()).toBe('active');
  });
  it('after reactivation, billing restarts from that day: stopped periods are not billed', async () => {
    const from = (await db.query(`select to_char(billing_from, 'YYYY-MM-DD') f from subscriptions where id = $1`, [S])).rows[0].f;
    const later = new Date(Date.parse(from) + 40 * 864e5).toISOString().slice(0, 10);
    expect((await tick(later)).dues_created).toBeGreaterThan(0);
    const { rows } = await db.query(`select to_char(period_start, 'YYYY-MM-DD') p from dues where subscription_id = $1 and period_start > '2026-01-01' order by 1`, [S]);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.p >= from)).toBe(true);
    expect((await tick(later)).dues_created).toBe(0);
  });
  it('late-payment flag after 3 missed due dates in 6 months; clears when all are paid', async () => {
    await as('founder', `insert into subscriptions (id, customer_id, title, amount, interval, bill_timing, starts_on, grace_days)
      values ($1, $2, 'Weekly posts', 50000, 'weekly', 'before', '2026-03-02', 0)`, [S2, C2]);
    await tick('2026-03-24');
    expect((await db.query(`select late_flag from customers where id = $1`, [C2])).rows[0].late_flag).toBe(true);
    for (const d of (await db.query(`select id from dues where subscription_id = $1 and paid_on is null`, [S2])).rows) {
      await as('founder', `insert into payments (due_id, amount, method, paid_on) values ($1, 50000, 'bank_transfer', '2026-03-24')`, [d.id]);
    }
    await tick('2026-03-25');
    expect((await db.query(`select late_flag from customers where id = $1`, [C2])).rows[0].late_flag).toBe(false);
  });
  it('several overdue dues on one plan raise one suspension task', async () => {
    const S3 = '40000000-0000-0000-0000-000000000005';
    await as('founder', `insert into subscriptions (id, customer_id, title, amount, interval, bill_timing, starts_on, grace_days)
      values ($1, $2, 'Hosting', 30000, 'monthly', 'before', '2026-05-01', 2)`, [S3, C2]);
    await tick('2026-06-20');
    expect((await db.query(`select count(*)::int n from billing_tasks where subscription_id = $1`, [S3])).rows[0].n).toBe(1);
    for (const d of (await db.query(`select id from dues where subscription_id = $1 and paid_on is null`, [S3])).rows) {
      await as('founder', `insert into payments (due_id, amount, method, paid_on) values ($1, 30000, 'upi', '2026-06-21')`, [d.id]);
    }
    await tick('2026-06-21');
    expect((await db.query(`select status from billing_tasks where subscription_id = $1`, [S3])).rows[0].status).toBe('cancelled');
  });
  it('dues change only through payments; deleting a payment makes its due unpaid again', async () => {
    const S3 = '40000000-0000-0000-0000-000000000005';
    const due = (await db.query(`select id from dues where subscription_id = $1 order by due_on limit 1`, [S3])).rows[0].id;
    expect((await as('founder', `update dues set paid_on = null where id = $1 returning id`, [due])).rows).toHaveLength(0);
    expect(await fails(as('founder', `update subscriptions set billing_from = '2027-01-01' where id = $1`, [S3]))).toMatch(/confirm_task_first/);
    await as('founder', `delete from payments where due_id = $1`, [due]);
    expect((await db.query(`select paid_on from dues where id = $1`, [due])).rows[0].paid_on).toBeNull();
  });
  it('labels: customers who missed a due date have no good history; only finance staff see labels', async () => {
    const { rows } = await as('founder', `select id, verified, good_history from customer_labels() where id in ($1, $2) order by id`, [C, C2]);
    expect(rows.map((r) => r.good_history)).toEqual([false, false]);
    expect(rows.every((r) => r.verified === false)).toBe(true);
    expect((await as('employee', `select * from customer_labels()`)).rows).toHaveLength(0);
  });
  it('labels are not exposed: anon is refused, a customer gets nothing, and no public view reads auth.users (0017)', async () => {
    expect(await fails(as('anon', `select * from customer_labels()`))).toMatch(/permission denied/);
    expect((await as('customer', `select * from customer_labels()`)).rows).toHaveLength(0);
    const views = await db.query(`select distinct v.relname from pg_depend d join pg_rewrite r on r.oid = d.objid
      join pg_class v on v.oid = r.ev_class join pg_namespace n on n.oid = v.relnamespace
      where d.refobjid = 'auth.users'::regclass and n.nspname = 'public'`);
    expect(views.rows).toEqual([]);
  });
  it('only the server can run the billing check or read the email queue', async () => {
    expect(await as('service', `select billing_tick(null) as r`).then((r) => r.rows[0].r)).toHaveProperty('dues_created');
    expect(await fails(as('anon', `select billing_tick()`))).toMatch(/permission denied/);
    expect(await fails(as('founder', `select billing_tick()`))).toMatch(/permission denied/);
    expect(await fails(as('anon', `select * from email_queue`))).toMatch(/permission denied/);
  });
});

describe('emails, reports and analytics (slice 12)', () => {
  const Q = (sql, p) => db.query(sql, p);
  const next = (n = 20) => as('service', `select id, to_email from next_emails($1)`, [n]).then((r) => r.rows);

  it('while customer emails are off, only the founder’s own address is sent; the rest waits', async () => {
    await Q(`delete from email_queue`);
    await Q(`insert into email_queue (to_email, subject, body) values ('f@promote.test', 'a', 'x'), ('someone@example.com', 'b', 'y')`);
    expect((await next()).map((r) => r.to_email)).toEqual(['f@promote.test']);
    await Q(`update app_settings set value = 'true' where key = 'customer_emails_live'`);
    expect((await next()).map((r) => r.to_email)).toEqual(['f@promote.test', 'someone@example.com']);
    await Q(`update app_settings set value = 'false' where key = 'customer_emails_live'`);
  });
  it('sends at most 80 a day, oldest first; old unsent emails expire', async () => {
    await Q(`delete from email_queue`);
    await Q(`insert into email_queue (to_email, subject, body, sent_at, status) select 'f@promote.test', 's', 'b', now(), 'sent' from generate_series(1, 78)`);
    await Q(`insert into email_queue (to_email, subject, body, created_at) select 'f@promote.test', 'q' || g, 'b', now() - g * interval '1 minute' from generate_series(1, 5) g`);
    await Q(`insert into email_queue (to_email, subject, body, created_at) values ('f@promote.test', 'stale', 'b', now() - interval '15 days')`);
    await Q(`insert into email_queue (to_email, subject, body, kind, created_at) values ('f@promote.test', 'old report', 'b', 'report', now() - interval '25 hours')`);
    const batch = await as('service', `select subject from next_emails(20)`).then((r) => r.rows.map((x) => x.subject));
    expect(batch).toEqual(['q5', 'q4']);
    expect((await Q(`select status from email_queue where subject = 'stale'`)).rows[0].status).toBe('expired');
    expect((await Q(`select status from email_queue where subject = 'old report'`)).rows[0].status).toBe('expired');
  });
  it('records results: sent, retried, failed after 3 tries', async () => {
    const id = (await Q(`select id from email_queue where subject = 'q5'`)).rows[0].id;
    const bad = (await Q(`select id from email_queue where subject = 'q4'`)).rows[0].id;
    await as('service', `select mark_email($1, true)`, [id]);
    for (let i = 0; i < 3; i++) await as('service', `select mark_email($1, false, 'Resend said no')`, [bad]);
    const { rows } = await Q(`select subject, status, attempts, sent_at is not null as sent from email_queue where id in ($1, $2) order by subject`, [id, bad]);
    expect(rows).toEqual([{ subject: 'q4', status: 'failed', attempts: 3, sent: false }, { subject: 'q5', status: 'sent', attempts: 1, sent: true }]);
    expect(await fails(as('founder', `update email_queue set to_email = 'x@evil.test' where id = $1`, [bad]))).toMatch(/permission denied/);
    expect((await as('employee', `update email_queue set status = 'queued' where id = $1 returning id`, [bad])).rows).toHaveLength(0);
    expect((await as('founder', `update email_queue set status = 'queued', attempts = 0 where id = $1 returning id`, [bad])).rows).toHaveLength(1);
    expect(await fails(as('founder', `select next_emails()`))).toMatch(/permission denied/);
    expect(await fails(as('anon', `select mark_email(1, true)`))).toMatch(/permission denied/);
    await Q(`delete from email_queue`);
  });

  it('employee reports are off by default and only the founders turn them on', async () => {
    expect((await Q(`select report from staff where user_id = $1`, [ids.employee])).rows[0].report).toBe('off');
    await db.query(`update staff set perms = perms || '{employees:view,employees:edit}' where user_id = $1`, [ids.employee]);
    const other = '00000000-0000-0000-0000-000000000009';
    await Q(`insert into auth.users (id, email) values ($1, 'e2@promote.test')`, [other]);
    await Q(`insert into staff (user_id, role, name) values ($1, 'employee', 'E2')`, [other]);
    expect(await fails(as('employee', `update staff set report = 'complete' where user_id = $1`, [other]))).toMatch(/not_allowed/);   // needs Employees Approve (0016)
    await as('cofounder', `update staff set report = 'limited' where user_id = $1`, [other]);
    const rec = (await as('service', `select name, mode from report_recipients() order by name`)).rows;
    expect(rec).toEqual([{ name: 'C', mode: 'complete' }, { name: 'E2', mode: 'limited' }, { name: 'F', mode: 'complete' }]);
    await db.query(`update staff set perms = array_remove(array_remove(perms, 'employees:edit'), 'employees:view') where user_id = $1`, [ids.employee]);
  });
  it('the daily report is built from records: founders and the server only', async () => {
    const day = (await Q(`select (now() at time zone 'Asia/Kolkata')::date::text d`)).rows[0].d;
    const r = (await as('founder', `select report_data($1::date) r`, [day])).rows[0].r;
    expect(r.today).toHaveProperty('enquiries');
    expect(r.today.changes.length).toBeGreaterThan(0);
    expect(r.week).toHaveProperty('received');
    expect(await fails(as('employee', `select report_data(current_date)`))).toMatch(/not_allowed/);
    expect(await fails(as('anon', `select report_data(current_date)`))).toMatch(/permission denied/);
    expect((await as('service', `select report_data(current_date) r`)).rows[0].r).toHaveProperty('today');
  });
  it('a limited report has assigned projects and permitted areas only, never money', async () => {
    const r = (await as('service', `select report_limited(current_date, $1) r`, [ids.employee])).rows[0].r;
    expect(Object.keys(r).sort()).toEqual(['day', 'enquiries', 'projects', 'reviews_pending', 'waitlist']);
    expect(JSON.stringify(r)).not.toMatch(/amount|received|price|fee/);
    expect(r.enquiries).toBeNull(); // no enquiries:view
    expect(typeof r.reviews_pending).toBe('number'); // reviews:view by default
  });

  it('review requests go out one month after delivery, once, and never after a refund or rejection', async () => {
    const C = '50000000-0000-0000-0000-000000000001';
    await as('founder', `insert into customers (id, name, email) values ($1, 'Kiran', 'kiran@example.com')`, [C]);
    await as('founder', `insert into projects (customer_id, title, status, delivered_on, offering_ids) values
      ($1, 'Shop site', 'trial', '2026-05-10', '{}'), ($1, 'Refunded app', 'trial', '2026-05-10', '{}'),
      ($1, 'Rejected bot', 'refund_requested', '2026-05-10', '{}'), ($1, 'Old site', 'successful', '2026-01-10', '{}')`, [C]);
    const refunded = (await Q(`select id from projects where title = 'Refunded app'`)).rows[0].id;
    await as('founder', `insert into payments (project_id, kind, amount, method, paid_on) values ($1, 'refund', 1000, 'upi', '2026-05-20')`, [refunded]);
    expect((await as('service', `select queue_review_requests('2026-06-09') n`)).rows[0].n).toBe(0);
    expect((await as('service', `select queue_review_requests('2026-06-10') n`)).rows[0].n).toBe(1);
    expect((await as('service', `select queue_review_requests('2026-06-11') n`)).rows[0].n).toBe(0);
    const { rows } = await Q(`select subject, body from email_queue where kind = 'review_request'`);
    expect(rows).toHaveLength(1);
    expect(rows[0].subject).toBe('How did we do? Shop site');
    expect(rows[0].body).toContain('https://protonics-web.protonicstechlabs.workers.dev/reviews');
  });
  it('waitlist release: emailed once when available; downloads only once they open; hardware gets no download link', async () => {
    const cam = '10000000-0000-0000-0000-000000000004';
    const app = '10000000-0000-0000-0000-0000000000a7';
    await Q(`insert into offerings (id, kind, slug, name, product_type, action, publish_at) values ($1, 'product', 'smart-app', 'Smart app', 'software', 'waitlist', now() - interval '1 day')`, [app]);
    await Q(`insert into waitlist (user_id, offering_id) values ($1, $2), ($1, $3) on conflict do nothing`, [ids.customer, cam, app]);
    expect((await as('service', `select release_waitlists() n`)).rows[0].n).toBe(0);
    await Q(`update offerings set action = 'enquiry', downloads_at = null where id = $1`, [cam]);
    await Q(`update offerings set action = 'download', downloads_at = now() + interval '1 day' where id = $1`, [app]);
    expect((await as('service', `select release_waitlists() n`)).rows[0].n).toBe(1);
    await Q(`update offerings set downloads_at = now() - interval '1 minute' where id = $1`, [app]);
    expect((await as('service', `select release_waitlists() n`)).rows[0].n).toBe(1);
    expect((await as('service', `select release_waitlists() n`)).rows[0].n).toBe(0);
    const mails = (await Q(`select subject, body from email_queue where kind = 'waitlist' order by subject`)).rows;
    expect(mails.map((m) => m.subject)).toEqual(['Camera kit is now available', 'Smart app is now available']);
    expect(mails[0].body).not.toMatch(/download/i);
    expect(mails[1].body).toMatch(/download/);
    expect(mails[1].body).toContain('/products/smart-app');
    await Q(`update offerings set action = 'waitlist', downloads_at = null where id = $1`, [cam]);
  });

  it('analytics: counts with date filters, only for staff with analytics:view', async () => {
    await Q(`insert into events (kind, path, visitor, at) values
      ('visit', '/', 'v1', '2026-07-01 10:00+05:30'), ('visit', '/services', 'v1', '2026-07-01 10:05+05:30'),
      ('visit', '/', 'v2', '2026-07-02 09:00+05:30'), ('enquiry', null, null, '2026-07-02 09:30+05:30'),
      ('visit', '/', 'v3', '2026-08-01 09:00+05:30')`);
    await Q(`insert into events (kind, offering_id, at) values ('view', '10000000-0000-0000-0000-000000000001', '2026-07-01 11:00+05:30'),
      ('view', '10000000-0000-0000-0000-000000000004', '2026-07-01 11:00+05:30'), ('waitlist', '10000000-0000-0000-0000-000000000004', '2026-07-01 11:01+05:30')`);
    const a = (await as('founder', `select analytics('2026-07-01', '2026-07-31') a`)).rows[0].a;
    expect(a.totals).toEqual({ visits: 3, visitors: 2, views: 2, enquiries: 1, waitlist: 1, downloads: 0 });
    expect(a.days).toEqual([{ day: '2026-07-01', visits: 2, visitors: 1, enquiries: 0 }, { day: '2026-07-02', visits: 1, visitors: 1, enquiries: 1 }]);
    expect(a.services).toEqual([{ name: 'Live', views: 1 }]);
    expect(a.products).toEqual([{ name: 'Camera kit', views: 1, waitlist: 1, downloads: 0 }]);
    expect(a.pages[0]).toEqual({ path: '/', visits: 2 });
    expect(await fails(as('employee', `select analytics('2026-07-01', '2026-07-31')`))).toMatch(/not_allowed/);
    expect(await fails(as('founder', `select analytics('2026-07-01', '2028-07-31')`))).toMatch(/bad_dates/);
    expect(await fails(as('anon', `select analytics('2026-07-01', '2026-07-31')`))).toMatch(/permission denied/);
  });
  it('site address setting must be an https address', async () => {
    expect(await fails(as('founder', `update app_settings set value = '"http://evil.example"' where key = 'site_url'`))).toMatch(/app_settings_site_url/);
  });
});

describe('privacy consent and data rights (D68–D74)', () => {
  const Q = (sql, params) => db.query(sql, params);
  const svc = (sql, params) => as('service', sql, params).then((r) => r.rows);
  const one = async (sql, params) => (await svc(sql, params))[0];
  const sha = (t) => createHash('sha256').update(t).digest('hex');
  const review = (email, extra = {}) => JSON.stringify({ name: 'Kavya', email, rating: 5, body: 'Lovely work', consent: true, ...extra });
  const CAM = '10000000-0000-0000-0000-000000000004';
  ids.gnew = '00000000-0000-0000-0000-0000000000b1';
  ids.leaver = '00000000-0000-0000-0000-0000000000b2';
  beforeAll(() => db.exec(`
    insert into auth.users (id, email) values ('${ids.gnew}', 'gnew@example.com'), ('${ids.leaver}', 'leaver@example.com');
    insert into logins (user_id, session_id) select id, ('5' || substr(id::text, 2))::uuid from auth.users where id in ('${ids.gnew}', '${ids.leaver}');
  `));

  it('enquiries and reviews are refused without the tick, by the database too', async () => {
    expect(await fails(svc(`select submit_enquiry($1, 'ip-pc1')`, [enquiry({ consent: false })]))).toMatch(/consent_required/);
    expect(await fails(svc(`select submit_enquiry($1, 'ip-pc1')`, [enquiry({ consent: undefined })]))).toMatch(/consent_required/);
    expect(await fails(svc(`select submit_review($1, 'ip-pc1')`, [review('k@example.com', { consent: undefined })]))).toMatch(/consent_required/);
    expect((await one(`select count(*)::int n from enquiries where ip_hash = 'ip-pc1'`)).n).toBe(0);
  });
  it('a ticked form saves its consent with the current policy version, and no readable email', async () => {
    await as('founder', `update app_settings set value = '"v-2026-11"' where key = 'privacy_policy_version'`);
    await svc(`select submit_enquiry($1, 'ip-pc2')`, [enquiry({ email: 'Nila@Example.com' })]);
    await svc(`select submit_review($1, 'ip-pc2')`, [review('nila@example.com')]);
    const rows = await svc(`select * from consents where ip_hash = 'ip-pc2' order by id`);
    expect(rows.map((r) => [r.form, r.action, r.policy_version, r.email_hash, r.user_id])).toEqual([
      ['enquiry', 'given', 'v-2026-11', sha('nila@example.com'), null],
      ['review', 'given', 'v-2026-11', sha('nila@example.com'), null],
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/@/);
  });
  it('the policy version is a founder setting with a checked format', async () => {
    expect(await fails(as('founder', `update app_settings set value = '"has spaces"' where key = 'privacy_policy_version'`))).toMatch(/app_settings_policy_version/);
    expect((await as('employee', `update app_settings set value = '"x"' where key = 'privacy_policy_version' returning key`)).rows).toEqual([]);
  });
  it('consent rows are never changed or deleted, and only the server touches them', async () => {
    expect(await fails(Q(`update consents set policy_version = 'x'`))).toMatch(/consents_are_permanent/);
    expect(await fails(Q(`delete from consents`))).toMatch(/consents_are_permanent/);
    expect(await fails(as('founder', `select * from consents`))).toMatch(/permission denied/);
    expect(await fails(as('customer', `select record_consent($1, 'x@y.z', 'signup', 'ip')`, [ids.customer]))).toMatch(/permission denied/);
  });

  it('Google sign-up: the new account can do nothing until its consent is recorded, then it is recorded once', async () => {
    const google = { amr: amr('oauth') };
    const join = () => as('gnew', `insert into waitlist (offering_id) values ('${CAM}')`, [], google);
    expect((await as('gnew', 'select customer_ok() ok, customer_ready() ready, has_consent() c', [], google)).rows[0]).toEqual({ ok: true, ready: false, c: false });
    expect(await fails(join())).toMatch(/row-level security/);
    expect((await one(`select record_consent($1, 'gnew@example.com', 'google', 'ip-g', 'given', true) r`, [ids.gnew])).r).toBe(true);
    expect((await one(`select record_consent($1, 'gnew@example.com', 'google', 'ip-g', 'given', true) r`, [ids.gnew])).r).toBe(null);
    await join();
    expect(await svc(`select form, policy_version from consents where user_id = $1`, [ids.gnew])).toEqual([{ form: 'google', policy_version: 'v-2026-11' }]);
  });

  describe('withdraw consent and delete my account', () => {
    let enqId, revId, res;
    beforeAll(async () => {
      await Q(`insert into consents (user_id, form, policy_version, adult) values ($1, 'signup', 'v1', true)`, [ids.leaver]);
      await as('leaver', `insert into waitlist (offering_id) values ('${CAM}')`);
      enqId = (await one(`select submit_enquiry($1, 'ip-l') id`, [enquiry({ email: 'Leaver@example.com', name: 'Leela', phone: '+91 90000 11111' })])).id;
      revId = (await one(`select submit_review($1, 'ip-l') id`, [review('leaver@example.com', { name: 'Leela R' })])).id;
      await as('founder', `update enquiries set status = 'contacted' where id = $1`, [enqId]);
      await as('founder', `update reviews set status = 'approved' where id = $1`, [revId]);
      await Q(`insert into customers (id, name, email, phone, enquiry_id) values ('c0000000-0000-0000-0000-0000000000b2', 'Leela', 'leaver@example.com', '+91 90000 11111', $1)`, [enqId]);
      await Q(`insert into projects (id, customer_id, title) values ('d0000000-0000-0000-0000-0000000000b2', 'c0000000-0000-0000-0000-0000000000b2', 'Leela site')`);
      await Q(`insert into payments (project_id, amount, method, paid_on, reference) values ('d0000000-0000-0000-0000-0000000000b2', 50000, 'upi', '2026-10-01', 'LEELA-1')`);
      await Q(`insert into email_queue (to_email, subject, body, kind) values ('leaver@example.com', 'How did we do?', 'Hi Leela', 'review_request')`);
      res = (await one(`select privacy_delete_account($1, 'ip-l') r`, [ids.leaver])).r;
    });

    it('deletes the login, its sessions and waitlists', async () => {
      expect((await Q(`select count(*)::int n from auth.users where id = $1`, [ids.leaver])).rows[0].n).toBe(0);
      expect((await one(`select count(*)::int n from logins where user_id = $1`, [ids.leaver])).n).toBe(0);
      expect((await one(`select count(*)::int n from waitlist where user_id = $1`, [ids.leaver])).n).toBe(0);
      expect(res).toMatchObject({ login_deleted: true, waitlists_left: 1, enquiries_erased: 1, reviews_anonymised: 1, customer_records_kept: 1 });
    });
    it('erases enquiries and queued emails, and anonymises reviews', async () => {
      expect((await one(`select count(*)::int n from enquiries where lower(email) = 'leaver@example.com'`)).n).toBe(0);
      expect(await one(`select name, email, ip_hash, rating, body from reviews where id = $1`, [revId]))
        .toEqual({ name: 'Former customer', email: null, ip_hash: null, rating: 5, body: 'Lovely work' });
      expect(await svc(`select kind, subject from email_queue where to_email = 'leaver@example.com'`)).toEqual([{ kind: 'privacy', subject: 'Your request is done' }]);
    });
    it('keeps the legal records (customer, project, payment), which were never linked to the login', async () => {
      expect(await one(`select name, email, enquiry_id from customers where id = 'c0000000-0000-0000-0000-0000000000b2'`))
        .toEqual({ name: 'Leela', email: 'leaver@example.com', enquiry_id: null });
      expect((await one(`select count(*)::int n from payments where reference = 'LEELA-1'`)).n).toBe(1);
    });
    it('History keeps what happened but no copy of the erased details', async () => {
      const hist = await svc(`select action, entity, detail from audit_log where entity_id in ($1, $2) order by id`, [enqId, revId]);
      expect(hist.map((x) => [x.action, x.entity])).toEqual([['update', 'enquiries'], ['update', 'reviews'], ['delete', 'enquiries'], ['update', 'reviews']]);
      expect(JSON.stringify(hist)).not.toMatch(/Leela|leaver/);
      const entry = await one(`select detail from audit_log where entity = 'privacy_requests' and action = 'erase' order by id desc limit 1`);
      expect(entry.detail.title).toBe('Delete my data (from their account): 1 enquiries erased, 1 reviews anonymised, 1 waitlists left, login deleted');
      expect(JSON.stringify(entry)).not.toMatch(/@|Leela/);
    });
    it('adds a withdrawal row and keeps the original consent unchanged', async () => {
      expect(await svc(`select form, action, policy_version from consents where user_id = $1 order by id`, [ids.leaver])).toEqual([
        { form: 'signup', action: 'given', policy_version: 'v1' },
        { form: 'account', action: 'withdrawn', policy_version: 'v-2026-11' },
      ]);
    });
    it('staff logins cannot be deleted this way', async () => {
      expect(await fails(svc(`select privacy_delete_account($1, 'ip')`, [ids.founder]))).toMatch(/staff_account/);
    });
  });

  describe('emailed requests (no account)', () => {
    const ask = (email, hash, ip = 'ip-q') => svc(`select privacy_request_new($1, 'delete', $2, $3)`, [email, hash, ip]);
    const confirm = (hash) => svc(`select privacy_request_confirm($1) r`, [hash]).then((r) => r[0].r);

    it('the link works once', async () => {
      await svc(`select submit_review($1, 'ip-q1')`, [review('guest@example.com', { name: 'Guest G' })]);
      await ask('Guest@Example.com', sha('tok-1'));
      expect(await fails(confirm(sha('wrong')))).toMatch(/link_invalid/);
      expect(await confirm(sha('tok-1'))).toMatchObject({ reviews_anonymised: 1, login_deleted: false });
      expect(await fails(confirm(sha('tok-1')))).toMatch(/link_invalid/);
      expect((await one(`select count(*)::int n from reviews where lower(email) = 'guest@example.com'`)).n).toBe(0);
      expect(await svc(`select user_id, form, action from consents where email_hash = $1 and action = 'withdrawn'`, [sha('guest@example.com')]))
        .toEqual([{ user_id: null, form: 'request', action: 'withdrawn' }]);
    });
    it('the link expires after 24 hours', async () => {
      await ask('late@example.com', sha('tok-2'));
      await Q(`update privacy_requests set expires_at = now() - interval '1 second' where token_hash = $1`, [sha('tok-2')]);
      expect(await fails(confirm(sha('tok-2')))).toMatch(/link_invalid/);
    });
    it('an emailed request also deletes a customer login with that address', async () => {
      await ask('gnew@example.com', sha('tok-3'));
      expect(await confirm(sha('tok-3'))).toMatchObject({ login_deleted: true, waitlists_left: 1 });
      expect((await Q(`select count(*)::int n from auth.users where id = $1`, [ids.gnew])).rows[0].n).toBe(0);
    });
    it('limits: 5 requests per IP an hour, 3 per email a day', async () => {
      for (let i = 0; i < 5; i++) await ask(`ip${i}@example.com`, sha(`ip-${i}`), 'ip-flood');
      expect(await fails(ask('ip9@example.com', sha('ip-9'), 'ip-flood'))).toMatch(/rate_limited/);
      for (let i = 0; i < 3; i++) await ask('same@example.com', sha(`same-${i}`), `ip-s${i}`);
      expect(await fails(ask('SAME@example.com', sha('same-9'), 'ip-s9'))).toMatch(/rate_limited/);
    });
    it('only the server can make or confirm a request', async () => {
      expect(await fails(as('anon', `select privacy_request_new('a@b.c', 'delete', 'h', 'ip')`))).toMatch(/permission denied/);
      expect(await fails(as('customer', `select privacy_request_confirm('h')`))).toMatch(/permission denied/);
    });
  });

  describe("the founders' Privacy requests page", () => {
    it('shows carried-out requests to the founders only, never unconfirmed ones', async () => {
      const seen = (await as('founder', `select status, email from privacy_requests`)).rows;
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((r) => r.status === 'open')).toBe(true);
      expect((await as('cofounder', `select id from privacy_requests`)).rows.length).toBe(seen.length);
      for (const who of ['employee', 'customer']) expect((await as(who, `select id from privacy_requests`)).rows).toEqual([]);
      expect(await fails(as('anon', `select id from privacy_requests`))).toMatch(/permission denied/);
    });
    it('Done clears the stored email and is written to History', async () => {
      const { id } = (await as('founder', `select id from privacy_requests where email = 'leaver@example.com'`)).rows[0];
      expect(await fails(as('employee', `select privacy_request_done($1)`, [id]))).toMatch(/not_allowed/);
      expect((await as('founder', `select privacy_request_done($1) ok`, [id])).rows[0].ok).toBe(true);
      expect((await as('founder', `select privacy_request_done($1) ok`, [id])).rows[0].ok).toBe(false);
      expect(await one(`select status, email, done_by from privacy_requests where id = $1`, [id])).toEqual({ status: 'done', email: null, done_by: ids.founder });
      expect(await one(`select actor, action from audit_log where entity = 'privacy_requests' and entity_id = $1 and action = 'done'`, [id]))
        .toEqual({ actor: ids.founder, action: 'done' });
    });
  });
});

describe('retention clean-up (Privacy Policy §6, D78)', () => {
  const Q = (sql, params) => db.query(sql, params);
  const tick = (live) => as('service', `select retention_tick(${live === undefined ? '' : live}) r`).then((x) => x.rows[0].r);
  const has = async (table, col, val) => (await Q(`select count(*)::int n from ${table} where ${col} = $1`, [val])).rows[0].n > 0;
  const counts = () => Q(`select (select count(*) from enquiries) e, (select count(*) from waitlist) w, (select count(*) from auth.users) u, (select count(*) from email_queue) q`).then((x) => x.rows[0]);
  const OLD = 'e0000000-0000-0000-0000-0000000000e1', TALKED = 'e0000000-0000-0000-0000-0000000000e2', CLIENT = 'e0000000-0000-0000-0000-0000000000e3';
  const IDLE = '00000000-0000-0000-0000-0000000000c1', BACK = '00000000-0000-0000-0000-0000000000c2', CAM = '10000000-0000-0000-0000-000000000004';
  beforeAll(() => db.exec(`
    insert into enquiries (id, name, email, phone, meeting_type, flexible_window, created_at) values
      ('${OLD}', 'Old', 'old@example.com', '+91 90000 00001', 'call', 'any', now() - interval '13 months'),
      ('${TALKED}', 'Talked', 'talked@example.com', '+91 90000 00002', 'call', 'any', now() - interval '13 months'),
      ('${CLIENT}', 'Client', 'client@example.com', '+91 90000 00003', 'call', 'any', now() - interval '13 months');
    insert into audit_log (action, entity, entity_id, detail, at) values
      ('update', 'enquiries', '${TALKED}', '{"status": "contacted"}', now() - interval '2 months'),
      ('update', 'enquiries', '${OLD}', '{"status": "closed", "name": "Old"}', now() - interval '13 months');
    insert into customers (name, email, enquiry_id, created_at) values ('Client', 'client@example.com', '${CLIENT}', now() - interval '9 years');
    insert into auth.users (id, email, last_sign_in_at, created_at) values
      ('${IDLE}', 'idle@example.com', now() - interval '3 years 1 day', now() - interval '4 years'),
      ('${BACK}', 'back@example.com', now() - interval '3 years 1 day', now() - interval '4 years');
    update auth.users set last_sign_in_at = now() - interval '5 years' where id = '${ids.founder}';
    insert into waitlist (user_id, offering_id) values ('${IDLE}', '${CAM}');
  `));

  it('is a dry run by default: it reports and deletes nothing', async () => {
    const before = await counts();
    expect(await tick()).toMatchObject({ live: false, enquiries_deleted: 1, accounts_inactive_3_years: 2, account_notices_sent: 2,
      accounts_deleted: 0, client_records_past_8_years_kept: 1 });
    expect(await counts()).toEqual(before);
    expect((await Q(`select count(*)::int n from audit_log where entity = 'retention'`)).rows[0].n).toBe(0);
  });
  it('live: deletes enquiries 12 months after the last contact, unless they became client work', async () => {
    await tick(true);
    expect(await has('enquiries', 'id', OLD)).toBe(false);
    expect(await has('enquiries', 'id', TALKED)).toBe(true); // contacted 2 months ago
    expect(await has('enquiries', 'id', CLIENT)).toBe(true); // became a customer
    expect((await Q(`select detail from audit_log where entity_id = $1`, [OLD])).rows.every((x) => x.detail === null)).toBe(true);
  });
  it('deletes waitlist records once the person has been told of the release, and keeps client records', async () => {
    expect((await Q(`select count(*)::int n from waitlist where notified_at is not null`)).rows[0].n).toBe(0);
    expect(await has('waitlist', 'user_id', IDLE)).toBe(true); // not released yet
    expect(await has('customers', 'enquiry_id', CLIENT)).toBe(true); // 9 years old: counted, never deleted here
  });
  it('inactive accounts get a notice first, never staff, and nothing is deleted while it is unsent', async () => {
    expect((await Q(`select to_email, kind from email_queue where subject = 'Your Protonics account will be deleted' order by to_email`)).rows)
      .toEqual([{ to_email: 'back@example.com', kind: 'privacy' }, { to_email: 'idle@example.com', kind: 'privacy' }]);
    expect(await tick(true)).toMatchObject({ account_notices_sent: 0, accounts_deleted: 0 });
    expect(await has('auth.users', 'id', IDLE)).toBe(true);
  });
  it('an account is deleted only 48 hours after its notice was sent, unless the person signs in again', async () => {
    await Q(`update email_queue set status = 'sent', sent_at = now() - interval '47 hours' where subject = 'Your Protonics account will be deleted'`);
    expect(await tick(true)).toMatchObject({ accounts_deleted: 0 });
    await Q(`update email_queue set sent_at = now() - interval '49 hours' where subject = 'Your Protonics account will be deleted'`);
    await Q(`update auth.users set last_sign_in_at = now() where id = $1`, [BACK]);
    expect(await tick(true)).toMatchObject({ accounts_deleted: 1 });
    expect(await has('auth.users', 'id', IDLE)).toBe(false);
    expect(await has('waitlist', 'user_id', IDLE)).toBe(false);
    expect(await has('auth.users', 'id', BACK)).toBe(true);
    expect(await has('retention_notices', 'user_id', BACK)).toBe(false);
    expect(await has('auth.users', 'id', ids.founder)).toBe(true);
  });
  it('a notice that expired unsent is sent again', async () => {
    await Q(`update auth.users set last_sign_in_at = now() - interval '3 years 1 day' where id = $1`, [BACK]);
    await tick(true);
    await Q(`update email_queue set status = 'expired' where to_email = 'back@example.com' and subject like 'Your Protonics account%' and status = 'queued'`);
    expect(await tick(true)).toMatchObject({ account_notices_sent: 1, accounts_deleted: 0 });
    expect((await Q(`select status from email_queue where to_email = 'back@example.com' and subject like 'Your Protonics account%' order by id`)).rows
      .map((x) => x.status)).toEqual(['sent', 'expired', 'queued']);
  });
  it('History gets counts only, and only the server can run it', async () => {
    const h = (await Q(`select detail from audit_log where entity = 'retention' order by id`)).rows;
    expect(h[0].detail.title).toMatch(/^1 enquiries deleted, \d+ released waitlist records deleted, 2 account notices sent, 0 accounts deleted, \d+ security records deleted$/);
    expect(JSON.stringify(h)).not.toMatch(/@/);
    expect(await fails(as('founder', `select retention_tick(true)`))).toMatch(/permission denied/);
  });
});

describe('launch decisions (D79–D80)', () => {
  const Q = (sql, params) => db.query(sql, params);
  const one = async (sql, params) => (await as('service', sql, params)).rows[0];
  const KID = '00000000-0000-0000-0000-0000000000d1';
  beforeAll(() => db.exec(`
    insert into auth.users (id, email) values ('${KID}', 'kid@example.com');
    insert into logins (user_id, session_id) values ('${KID}', '50000000-0000-0000-0000-0000000000d1');
  `));
  ids.kid = KID;

  it('an account is ready only once its consent also confirms 18 or older', async () => {
    const ready = () => as('kid', 'select customer_ready() r').then((x) => x.rows[0].r);
    await Q(`insert into consents (user_id, form, policy_version) values ($1, 'signup', 'old')`, [KID]); // consent without the 18+ tick
    expect(await ready()).toBe(false);
    expect((await one(`select record_consent($1, 'kid@example.com', 'account', 'ip-k', 'given', true) r`, [KID])).r).toBe(true);
    expect(await ready()).toBe(true);
    expect((await one(`select record_consent($1, 'kid@example.com', 'account', 'ip-k', 'given', true) r`, [KID])).r).toBe(null); // once
    expect((await Q(`select adult from consents where user_id = $1 order by id`, [KID])).rows.map((r) => r.adult)).toEqual([false, true]);
  });
  it('the security log is written by the server only and read by founders only', async () => {
    await as('service', `insert into security_log (method, path, status, ip_hash) values ('POST', '/api/enquiry', 200, 'h1')`);
    expect((await as('founder', `select path from security_log`)).rows.map((r) => r.path)).toContain('/api/enquiry');
    for (const who of ['employee', 'customer']) expect((await as(who, `select * from security_log`)).rows).toEqual([]);
    expect(await fails(as('anon', `select * from security_log`))).toMatch(/permission denied/);
    expect(await fails(as('founder', `insert into security_log (method, path, status) values ('GET', '/x', 200)`))).toMatch(/permission denied|row-level/);
  });
  it('security records are deleted after 180 days by the live clean-up, and only counted in a dry run', async () => {
    await Q(`insert into security_log (method, path, status, at) values ('POST', '/api/old', 200, now() - interval '181 days'), ('POST', '/api/recent', 200, now() - interval '179 days')`);
    await Q(`update logins set at = now() - interval '181 days' where user_id = $1`, [KID]);
    const dry = (await one(`select retention_tick(false) r`)).r;
    expect(dry.security_records_deleted).toBe(2);
    expect((await Q(`select count(*)::int n from security_log where path = '/api/old'`)).rows[0].n).toBe(1);
    await one(`select retention_tick(true) r`);
    expect((await Q(`select path from security_log where path like '/api/%' order by path`)).rows.map((r) => r.path)).toEqual(['/api/enquiry', '/api/recent']);
    expect((await Q(`select count(*)::int n from logins where user_id = $1`, [KID])).rows[0].n).toBe(0);
  });
});

describe('enquiry form v2 (Admin v2 Slice 2, migration 0010)', () => {
  const h = (n) => new Date(Date.now() + n * 3600e3).toISOString();
  const v2 = (extra = {}) => enquiry({ flexible_window: '', requirements: 'A WhatsApp bot for table bookings', preferred_at: h(48), ...extra });
  const row = async (id) => (await db.query(`select requirements, call_slot_at, meeting_type, preferred_at from enquiries where id = $1`, [id])).rows[0];

  it('the old form (no requirements field) still works while the old code is live', async () => {
    const { rows } = await as('service', `select submit_enquiry($1, 'ip-v1') as id`, [enquiry()]);
    expect(rows[0].id).toBeTruthy();
  });
  it('stores requirements and the exact time from the new form', async () => {
    const id = (await as('service', `select submit_enquiry($1, 'ip-v2a') as id`, [v2()])).rows[0].id;
    expect(await row(id)).toMatchObject({ requirements: 'A WhatsApp bot for table bookings', meeting_type: 'call', call_slot_at: null });
  });
  it('the new form needs requirements and an exact time', async () => {
    expect(await fails(as('service', `select submit_enquiry($1, 'ip-v2b')`, [v2({ requirements: '  ' })]))).toMatch(/requirements_required/);
    expect(await fails(as('service', `select submit_enquiry($1, 'ip-v2b')`, [v2({ preferred_at: '' })]))).toMatch(/time_required/);
  });
  it('accepts online meetings with 24 hours notice', async () => {
    const id = (await as('service', `select submit_enquiry($1, 'ip-v2c') as id`, [v2({ meeting_type: 'online', preferred_at: h(30) })])).rows[0].id;
    expect((await row(id)).meeting_type).toBe('online');
    expect(await fails(as('service', `select submit_enquiry($1, 'ip-v2c')`, [v2({ meeting_type: 'online', preferred_at: h(20) })]))).toMatch(/too_soon/);
  });
  it('in person needs a call slot at least 24 hours away and before the meeting', async () => {
    const base = { meeting_type: 'in_person', preferred_at: h(72) };
    expect(await fails(as('service', `select submit_enquiry($1, 'ip-v2d')`, [v2(base)]))).toMatch(/call_slot_required/);
    expect(await fails(as('service', `select submit_enquiry($1, 'ip-v2d')`, [v2({ ...base, call_slot_at: h(20) })]))).toMatch(/too_soon/);
    expect(await fails(as('service', `select submit_enquiry($1, 'ip-v2d')`, [v2({ ...base, call_slot_at: h(80) })]))).toMatch(/call_after_meeting/);
    const id = (await as('service', `select submit_enquiry($1, 'ip-v2e') as id`, [v2({ ...base, call_slot_at: h(30) })])).rows[0].id;
    expect((await row(id)).call_slot_at).toBeTruthy();
  });
  it('a call slot sent with a call or online meeting is ignored', async () => {
    const id = (await as('service', `select submit_enquiry($1, 'ip-v2f') as id`, [v2({ call_slot_at: h(30) })])).rows[0].id;
    expect((await row(id)).call_slot_at).toBeNull();
  });
  it('the database refuses unknown meeting types', async () => {
    expect(await fails(as('service', `select submit_enquiry($1, 'ip-v2g')`, [v2({ meeting_type: 'video' })]))).toMatch(/check constraint/);
  });
});

describe('admin enquiries, conversion and client portal (Admin v2 Slice 3, migration 0011)', () => {
  const Q = (sql, p) => db.query(sql, p);
  const h = (n) => new Date(Date.now() + n * 3600e3).toISOString();
  const newEnquiry = async (ip, extra = {}) => (await as('service', `select submit_enquiry($1, $2) as id`,
    [enquiry({ flexible_window: '', requirements: 'Booking bot', preferred_at: h(48), ...extra }), ip])).rows[0].id;
  const C2 = '00000000-0000-0000-0000-0000000000d2', C3 = '00000000-0000-0000-0000-0000000000d3';
  beforeAll(async () => {
    ids.client2 = C2; ids.client3 = C3;
    await Q(`insert into auth.users (id, email, email_confirmed_at) values ($1, 'two@client.test', now()), ($2, 'three@client.test', now())`, [C2, C3]);
    await Q(`insert into logins (user_id, session_id) values ($1, $2), ($3, $4)`, [C2, session('client2'), C3, session('client3')]);
    await Q(`insert into consents (user_id, form, policy_version, adult) values ($1, 'signup', 't', true), ($2, 'signup', 't', true)`, [C2, C3]);
  });

  it('notes: staff with edit add them under their own name; they can never be changed or deleted', async () => {
    const id = await newEnquiry('ip-s3a');
    await as('founder', `insert into enquiry_notes (enquiry_id, body) values ($1, 'Called, no answer')`, [id]);
    const { rows } = await as('founder', `select author, body from enquiry_notes where enquiry_id = $1`, [id]);
    expect(rows).toEqual([{ author: ids.founder, body: 'Called, no answer' }]);
    expect(await fails(as('founder', `insert into enquiry_notes (enquiry_id, body, author) values ($1, 'x', $2)`, [id, ids.cofounder]))).toMatch(/row-level security/);
    expect(await fails(as('founder', `update enquiry_notes set body = 'y'`))).toMatch(/permission denied/);
    expect(await fails(as('founder', `delete from enquiry_notes`))).toMatch(/permission denied/);
    expect((await as('employee', `select * from enquiry_notes`)).rows).toHaveLength(0); // no enquiries permission
    expect(await fails(as('anon', `select * from enquiry_notes`))).toMatch(/permission denied/);
  });

  it('staff change an enquiry status directly, but nothing else', async () => {
    const id = await newEnquiry('ip-s3b');
    await as('founder', `update enquiries set status = 'contacted' where id = $1`, [id]);
    expect(await fails(as('founder', `update enquiries set deleted_at = now() where id = $1`, [id]))).toMatch(/permission denied/);
    expect(await fails(as('founder', `update enquiries set email = 'x@y.z' where id = $1`, [id]))).toMatch(/permission denied/);
  });

  it('reschedule changes the type and time, sets Re-scheduled, and keeps the old time in a note', async () => {
    const id = await newEnquiry('ip-s3c', { preferred_at: '2030-03-08T09:30:00Z' });
    await as('founder', `select reschedule_enquiry($1, 'online', '2030-03-09T05:30:00Z')`, [id]);
    expect((await Q(`select meeting_type, status from enquiries where id = $1`, [id])).rows[0]).toEqual({ meeting_type: 'online', status: 'rescheduled' });
    expect((await Q(`select body from enquiry_notes where enquiry_id = $1`, [id])).rows[0].body)
      .toBe('Rescheduled from Call, Fri 08 Mar, 03:00 PM IST to Online meeting, Sat 09 Mar, 11:00 AM IST.');
    expect(await fails(as('employee', `select reschedule_enquiry($1, 'call', now())`, [id]))).toMatch(/not_allowed/);
  });

  it('one more meeting is added to the enquiry list', async () => {
    const id = await newEnquiry('ip-s3d');
    await as('founder', `insert into enquiry_meetings (enquiry_id, type, at) values ($1, 'in_person', $2)`, [id, h(100)]);
    expect((await as('founder', `select type, created_by from enquiry_meetings where enquiry_id = $1`, [id])).rows)
      .toEqual([{ type: 'in_person', created_by: ids.founder }]);
    expect(await fails(as('founder', `insert into enquiry_meetings (enquiry_id, type, at) values ($1, 'video', now())`, [id]))).toMatch(/check constraint/);
  });

  it('delete as spam needs a reason, hides the enquiry, and can be undone for 30 days', async () => {
    const id = await newEnquiry('ip-s3e');
    expect(await fails(as('founder', `select delete_enquiry($1, '  ')`, [id]))).toMatch(/reason_required/);
    expect(await fails(as('employee', `select delete_enquiry($1, 'spam')`, [id]))).toMatch(/not_allowed/);
    await as('founder', `select delete_enquiry($1, 'Spam: crypto offer')`, [id]);
    expect((await Q(`select deleted_by, deleted_reason from enquiries where id = $1`, [id])).rows[0]).toEqual({ deleted_by: ids.founder, deleted_reason: 'Spam: crypto offer' });
    await as('founder', `select restore_enquiry($1)`, [id]);
    expect((await Q(`select deleted_at from enquiries where id = $1`, [id])).rows[0].deleted_at).toBeNull();
    await as('founder', `select delete_enquiry($1, 'Spam again')`, [id]);
    await Q(`update enquiries set deleted_at = now() - interval '31 days' where id = $1`, [id]);
    expect(await fails(as('founder', `select restore_enquiry($1)`, [id]))).toMatch(/not_found/);
  });

  const setup = (enquiryId, extra = {}) => JSON.stringify({ enquiry_id: enquiryId, match: 'new', title: 'Booking bot', description: 'They miss bookings',
    requirements: 'Bot on WhatsApp', quoted_price: 1000000, discount_pct: 12.5, deliverables: ['Bot', ' ', 'Admin guide'],
    approval_contact: { name: 'Meena', phone: '+91 98765 43210' }, extra: { gst: '33ABCDE1234F1Z5' }, notes: 'Internal: friend of Ravi',
    team: [{ staff_id: ids.employee, fee: 200000, lead: true }], ...extra });

  it('Start project makes the customer and the project in one step, with the final amount after discount', async () => {
    const enq = await newEnquiry('ip-s3f', { email: 'two@client.test' });
    const pid = (await as('founder', `select convert_enquiry($1) as id`, [setup(enq)])).rows[0].id;
    const p = (await Q(`select p.*, c.email from projects p join customers c on c.id = p.customer_id where p.id = $1`, [pid])).rows[0];
    expect(p).toMatchObject({ enquiry_id: enq, status: 'proposal', email: 'two@client.test', deliverables: ['Bot', 'Admin guide'], code_owner: 'client' });
    expect([Number(p.quoted_price), Number(p.agreed_price)]).toEqual([1000000, 875000]);
    expect((await Q(`select status from enquiries where id = $1`, [enq])).rows[0].status).toBe('converted');
    const team = (await Q(`select staff_id, fee, is_lead from assignments where project_id = $1`, [pid])).rows;
    expect(team.map((t) => [t.staff_id, Number(t.fee), t.is_lead])).toEqual([[ids.employee, 200000, true]]);
    // Saving again creates nothing new
    expect((await as('founder', `select convert_enquiry($1) as id`, [setup(enq)])).rows[0].id).toBe(pid);
    expect((await Q(`select count(*)::int n from projects where enquiry_id = $1`, [enq])).rows[0].n).toBe(1);
    // A converted enquiry can't be deleted as spam
    expect(await fails(as('founder', `select delete_enquiry($1, 'x')`, [enq]))).toMatch(/converted/);
  });

  it('a returning email must be confirmed: same client, or a different person saved without that email', async () => {
    const enq = await newEnquiry('ip-s3g', { email: 'Two@Client.test' });
    expect(await fails(as('founder', `select convert_enquiry($1)`, [setup(enq)]))).toMatch(/customer_exists/);
    const [{ id: cust }] = (await Q(`select id from customers where lower(email) = 'two@client.test'`)).rows;
    const pid = (await as('founder', `select convert_enquiry($1) as id`, [setup(enq, { match: 'existing', customer_id: cust, title: 'Second project' })])).rows[0].id;
    expect((await Q(`select customer_id from projects where id = $1`, [pid])).rows[0].customer_id).toBe(cust);
    const enq2 = await newEnquiry('ip-s3h', { email: 'two@client.test' });
    const pid2 = (await as('founder', `select convert_enquiry($1) as id`, [setup(enq2, { match: 'different_person', title: 'Stranger' })])).rows[0].id;
    expect((await Q(`select c.email, c.notes from projects p join customers c on c.id = p.customer_id where p.id = $1`, [pid2])).rows[0])
      .toMatchObject({ email: null, notes: expect.stringMatching(/different person/) });
  });

  it('only staff who can add money records can start a project', async () => {
    const enq = await newEnquiry('ip-s3i');
    const before = (await Q(`select perms from staff where user_id = $1`, [ids.employee])).rows[0].perms;
    await Q(`update staff set perms = '{enquiries:view,enquiries:edit}' where user_id = $1`, [ids.employee]);
    expect(await fails(as('employee', `select convert_enquiry($1)`, [setup(enq)]))).toMatch(/not_allowed/);
    expect(await fails(as('anon', `select convert_enquiry($1)`, [setup(enq)]))).toMatch(/permission denied/);
    await Q(`update staff set perms = $2 where user_id = $1`, [ids.employee, before]);
  });

  it('the final amount always matches the quote and discount', async () => {
    const [{ id }] = (await Q(`select id from projects where title = 'Booking bot' limit 1`)).rows;
    expect(await fails(Q(`update projects set agreed_price = 1 where id = $1`, [id]))).toMatch(/projects_final_price/);
  });

  it('status changes fill in the dates the payment schedule uses; Delivered starts the trial', async () => {
    const [{ id }] = (await Q(`select id from projects where title = 'Booking bot' limit 1`)).rows;
    await as('founder', `update projects set status = 'approved' where id = $1`, [id]);
    await as('founder', `update projects set status = 'trial' where id = $1`, [id]);
    const p = (await Q(`select started_on, design_approved_on, delivered_on, completed_on from projects where id = $1`, [id])).rows[0];
    expect(p.started_on && p.design_approved_on && p.delivered_on).toBeTruthy();
    expect(p.completed_on).toBeNull();
    await as('founder', `update projects set status = 'successful' where id = $1`, [id]);
    expect((await Q(`select completed_on from projects where id = $1`, [id])).rows[0].completed_on).toBeTruthy();
  });

  it('after 0012 only the new statuses are accepted, and one customer per email', async () => {
    const [{ id }] = (await Q(`select id from projects where title = 'Second project' limit 1`)).rows;
    expect(await fails(as('founder', `update projects set status = 'active' where id = $1`, [id]))).toMatch(/projects_status_check/);
    expect(await fails(Q(`insert into customers (name, email) values ('Dup', 'TWO@client.test')`))).toMatch(/customers_email/);
  });

  it('client portal: a client sees only their own projects, and never internal fields', async () => {
    const mine = (await as('client2', 'select client_projects() as j')).rows[0].j;
    expect(mine.map((p) => p.title).sort()).toEqual(['Booking bot', 'Second project']);
    const keys = Object.keys(mine[0]);
    for (const hidden of ['notes', 'extra', 'approval_contact', 'customer_id', 'enquiry_id']) expect(keys).not.toContain(hidden);
    expect(mine.find((p) => p.title === 'Booking bot')).toMatchObject({ agreed_price: 875000, requirements: 'Bot on WhatsApp' });
    // The other client sees nothing, and can't read the tables directly
    expect((await as('client3', 'select client_projects() as j')).rows[0].j).toEqual([]);
    expect((await as('client3', 'select * from projects')).rows).toHaveLength(0);
    expect((await as('client3', 'select * from customers')).rows).toHaveLength(0);
    expect((await as('client3', 'select * from payments')).rows).toHaveLength(0);
    // The stranger saved without the email isn't visible to the real client either
    expect(mine.map((p) => p.title)).not.toContain('Stranger');
  });

  it('client portal: nothing without a finished sign-in, consent, or a confirmed email', async () => {
    expect((await as('client2', 'select client_projects() as j', [], { session_id: '99999999-9999-9999-9999-999999999999' })).rows[0].j).toEqual([]);
    await Q(`update auth.users set email_confirmed_at = null where id = $1`, [C2]);
    expect((await as('client2', 'select client_projects() as j')).rows[0].j).toEqual([]);
    await Q(`update auth.users set email_confirmed_at = now() where id = $1`, [C2]);
    expect(await fails(as('anon', 'select client_projects()'))).toMatch(/permission denied/);
  });

  it('retention keeps converted enquiries and erases spam 30 days after deletion', async () => {
    const spam = await newEnquiry('ip-s3j');
    await as('founder', `select delete_enquiry($1, 'Spam')`, [spam]);
    await Q(`update enquiries set deleted_at = now() - interval '31 days' where id = $1`, [spam]);
    const converted = (await Q(`select count(*)::int n from enquiries where status = 'converted'`)).rows[0].n;
    await Q(`update enquiries set created_at = now() - interval '2 years' where status = 'converted'`);
    await Q(`update audit_log set at = now() - interval '2 years' where entity = 'enquiries'`);
    await as('service', `select retention_tick(true)`);
    expect((await Q(`select count(*)::int n from enquiries where id = $1`, [spam])).rows[0].n).toBe(0);
    expect((await Q(`select count(*)::int n from enquiries where status = 'converted'`)).rows[0].n).toBe(converted);
  });

  it('a privacy erase still works for an enquiry with notes, meetings and a project', async () => {
    const enq = await newEnquiry('ip-s3k', { email: 'erase.me@client.test' });
    await as('founder', `insert into enquiry_notes (enquiry_id, body) values ($1, 'note')`, [enq]);
    await as('founder', `insert into enquiry_meetings (enquiry_id, type, at) values ($1, 'call', now())`, [enq]);
    const pid = (await as('founder', `select convert_enquiry($1) as id`, [setup(enq)])).rows[0].id;
    await Q(`delete from enquiries where id = $1`, [enq]);
    expect((await Q(`select enquiry_id from projects where id = $1`, [pid])).rows[0].enquiry_id).toBeNull();
    expect((await Q(`select count(*)::int n from enquiry_notes where enquiry_id = $1`, [enq])).rows[0].n).toBe(0);
  });
});

describe('leads like a CRM: canvas, call log, adding and importing (Admin v2 addendum, migration 0012)', () => {
  const Q = (sql, p) => db.query(sql, p);
  const add = (who, rows, source = 'import', detail = 'leads.csv', dry = false) =>
    as(who, `select add_leads($1, $2, $3, $4) as r`, [JSON.stringify(rows), source, detail, dry]).then((x) => x.rows[0].r);

  it('website enquiries keep their rules: email, phone, meeting type and a time are still required', async () => {
    const bad = (extra) => Q(`insert into enquiries (name, email, phone, meeting_type, preferred_at) values ('W', $1, $2, $3, $4)`,
      ['email' in extra ? extra.email : 'w@x.test', '+91 98765 43210', 'type' in extra ? extra.type : 'call', 'at' in extra ? extra.at : new Date().toISOString()]);
    expect(await fails(bad({ email: null }))).toMatch(/enquiries_contact/);
    expect(await fails(bad({ type: null }))).toMatch(/enquiries_contact/);
    expect(await fails(bad({ at: null }))).toMatch(/enquiries_website_when/);
  });

  it('a dry run says what would happen to each row and writes nothing', async () => {
    const before = (await Q(`select count(*)::int n from enquiries`)).rows[0].n;
    const r = await add('founder', [{ name: 'Priya', phone: '98400 11111' }, { name: '', phone: '98400 22222' }], 'import', 'leads.csv', true);
    expect(r).toEqual({ added: 1, rows: [{ row: 1, status: 'ok' }, { row: 2, status: 'name_missing' }] });
    expect((await Q(`select count(*)::int n from enquiries`)).rows[0].n).toBe(before);
  });

  it('imports good rows, skips bad ones and duplicates, keeps notes in the canvas, and logs one History entry', async () => {
    await Q(`insert into customers (name, email, phone) values ('Old client', 'old@client.test', '+91 99999 00000')`);
    const r = await add('founder', [
      { name: 'Priya', phone: '98400 11111', business: 'Priya Cafe', notes: 'Met at expo', referral: 'JustDial' },
      { name: 'Arun', email: 'ARUN@shop.test' },
      { name: 'Same phone', phone: '+91-98400-11111' },          // same last 10 digits as Priya, in the same file
      { name: 'Client again', email: 'old@client.test' },       // already a customer
      { name: 'Client phone', phone: '099999 00000' },          // a customer's phone
      { name: 'No contact' },
      { name: 'Bad email', email: 'not-an-email' },
      { name: 'Bad phone', phone: 'call me' },
      { name: 'x'.repeat(121), phone: '98400 33333' },
    ]);
    expect(r.added).toBe(2);
    expect(r.rows.map((x) => x.status)).toEqual(['ok', 'ok', 'duplicate', 'duplicate', 'duplicate', 'contact_missing', 'bad_email', 'bad_phone', 'too_long']);
    const rows = (await Q(`select e.name, e.email, e.source, e.source_detail, e.status, e.referral, c.body from enquiries e
      left join lead_canvas c on c.enquiry_id = e.id where e.source = 'import' order by e.name`)).rows;
    expect(rows).toEqual([
      { name: 'Arun', email: 'arun@shop.test', source: 'import', source_detail: 'leads.csv', status: 'new', referral: null, body: null },
      { name: 'Priya', email: null, source: 'import', source_detail: 'leads.csv', status: 'new', referral: 'JustDial', body: 'Met at expo' },
    ]);
    const log = (await Q(`select actor, detail from audit_log where action = 'import' order by id desc limit 1`)).rows[0];
    expect(log).toMatchObject({ actor: ids.founder, detail: { title: '2 lead(s) added from the file leads.csv', added: 2 } });
    // Importing the same file again adds nothing
    expect((await add('founder', [{ name: 'Priya', phone: '98400 11111' }, { name: 'Arun', email: 'arun@shop.test' }])).added).toBe(0);
  });

  it('only staff with enquiries:add can add leads; visitors can’t call it at all', async () => {
    expect(await fails(add('employee', [{ name: 'E', phone: '98400 44444' }]))).toMatch(/not_allowed/);
    expect(await fails(add('anon', [{ name: 'A', phone: '98400 44444' }]))).toMatch(/permission denied/);
    expect(await fails(add('founder', [{ name: 'S', phone: '98400 44444' }], 'website'))).toMatch(/bad_source/);
  });

  it('at most 2,000 rows per call', async () => {
    const many = Array.from({ length: 2001 }, (_, i) => ({ name: `L${i}`, phone: `98400 ${String(50000 + i)}` }));
    expect(await fails(add('founder', many, 'import', 'big.csv', true))).toMatch(/too_many_rows/);
  });

  it('notes canvas: one per lead, staff with edit write it under their own name, nobody deletes it', async () => {
    const [{ id }] = (await Q(`select id from enquiries where name = 'Priya' and source = 'import'`)).rows;
    await as('founder', `update lead_canvas set body = 'Met at expo. Wants a booking bot.', updated_by = $2 where enquiry_id = $1`, [id, ids.founder]);
    expect((await Q(`select body from lead_canvas where enquiry_id = $1`, [id])).rows[0].body).toBe('Met at expo. Wants a booking bot.');
    expect(await fails(as('founder', `delete from lead_canvas where enquiry_id = $1`, [id]))).toMatch(/permission denied/);
    expect((await as('employee', `select * from lead_canvas`)).rows).toHaveLength(0);
    const [{ id: arun }] = (await Q(`select id from enquiries where name = 'Arun'`)).rows;
    await as('founder', `insert into lead_canvas (enquiry_id, body, updated_by) values ($1, 'First note', $2)`, [arun, ids.founder]);
    expect(await fails(as('founder', `insert into lead_canvas (enquiry_id, body, updated_by) values ($1, 'x', $2)`, [arun, ids.cofounder]))).toMatch(/row-level security|duplicate/);
  });

  it('call log: dated entries with what they said and what I said; empty calls are refused', async () => {
    const [{ id }] = (await Q(`select id from enquiries where name = 'Arun'`)).rows;
    await as('founder', `insert into enquiry_notes (enquiry_id, kind, call_at, they_said, i_said) values ($1, 'call', now(), 'Wants a quote', 'Sending by Friday')`, [id]);
    expect(await fails(as('founder', `insert into enquiry_notes (enquiry_id, kind, call_at) values ($1, 'call', now())`, [id]))).toMatch(/enquiry_notes_content/);
    expect(await fails(as('founder', `insert into enquiry_notes (enquiry_id, kind, they_said) values ($1, 'call', 'x')`, [id]))).toMatch(/enquiry_notes_content/);
    expect(await fails(as('founder', `insert into enquiry_notes (enquiry_id, body) values ($1, '  ')`, [id]))).toMatch(/enquiry_notes_content/);
  });

  it('daily reports count website enquiries only', async () => {
    const today = (await Q(`select (now() at time zone 'Asia/Kolkata')::date as d`)).rows[0].d;
    const website = (await Q(`select count(*)::int n from enquiries where source = 'website' and created_at >= (now() at time zone 'Asia/Kolkata')::date::timestamp at time zone 'Asia/Kolkata'`)).rows[0].n;
    const r = (await Q(`select report_data($1) as r`, [today])).rows[0].r;
    expect(r.today.enquiries).toBe(website);
  });
});

describe('team permissions, scopes and employees (Admin v2 Addendum 2, migration 0014)', () => {
  const Q = (sql, p) => db.query(sql, p);
  const perms = (list, scopes = {}) => Q(`update staff set perms = $2, scopes = $3 where user_id = $1`, [ids.employee, list, JSON.stringify(scopes)]);
  const count = async (who, table) => (await as(who, `select count(*)::int n from ${table}`)).rows[0].n;
  let mineP, otherP, mineC, otherC;
  beforeAll(async () => {
    mineC = (await Q(`insert into customers (name, email) values ('Scope Mine', 'scope.mine@client.test') returning id`)).rows[0].id;
    otherC = (await Q(`insert into customers (name, email) values ('Scope Other', 'scope.other@client.test') returning id`)).rows[0].id;
    mineP = (await Q(`insert into projects (customer_id, title) values ($1, 'Scope mine') returning id`, [mineC])).rows[0].id;
    otherP = (await Q(`insert into projects (customer_id, title) values ($1, 'Scope other') returning id`, [otherC])).rows[0].id;
    await Q(`insert into assignments (project_id, staff_id, fee) values ($1, $2, 5000)`, [mineP, ids.employee]);
  });
  afterAll(() => perms('{reviews:view,reviews:approve}'));

  it('projects: "all" shows every project, "mine" only assigned ones, and removing the permission shows none at once', async () => {
    const total = (await Q(`select count(*)::int n from projects`)).rows[0].n;
    await perms('{projects:view}');
    expect(await count('employee', 'projects')).toBe(total);
    await perms('{projects:view}', { projects: 'mine' });
    const mine = (await as('employee', `select id from projects`)).rows.map((r) => r.id);
    expect(mine).toContain(mineP);
    expect(mine).not.toContain(otherP);
    expect(mine.length).toBe((await Q(`select count(distinct project_id)::int n from assignments where staff_id = $1`, [ids.employee])).rows[0].n);
    await perms('{}');
    expect(await count('employee', 'projects')).toBe(0);
  });

  it('editing follows the same rules: no edit permission, or not mine, changes nothing', async () => {
    await perms('{projects:view,projects:edit}', { projects: 'mine' });
    expect((await as('employee', `update projects set notes = 'mine ok' where id = $1 returning id`, [mineP])).rows).toHaveLength(1);
    expect((await as('employee', `update projects set notes = 'not mine' where id = $1 returning id`, [otherP])).rows).toHaveLength(0);
    await perms('{projects:view}', { projects: 'mine' });   // edit removed
    expect((await as('employee', `update projects set notes = 'blocked' where id = $1 returning id`, [mineP])).rows).toHaveLength(0);
    expect((await Q(`select notes from projects where id = $1`, [mineP])).rows[0].notes).toBe('mine ok');
    expect(await fails(as('employee', `insert into projects (customer_id, title) values ($1, 'No add')`, [mineC]))).toMatch(/row-level security/);
  });

  it('clients: "mine" means clients of my projects; removing the permission hides all', async () => {
    await perms('{clients:view}', { clients: 'mine' });
    const names = (await as('employee', `select name from customers`)).rows.map((r) => r.name);
    expect(names).toContain('Scope Mine');
    expect(names).not.toContain('Scope Other');
    await perms('{clients:view}');
    expect(await count('employee', 'customers')).toBeGreaterThanOrEqual(2);
    await perms('{projects:view}');   // projects without clients: no client details
    expect(await count('employee', 'customers')).toBe(0);
  });

  it('the project team (without fees) is visible with the project; fees stay Money-only', async () => {
    await perms('{projects:view}', { projects: 'mine' });
    const team = (await as('employee', `select project_id, name, is_lead from project_team()`)).rows;
    expect(team).toContainEqual({ project_id: mineP, name: 'E', is_lead: false });
    expect(team.some((t) => t.project_id === otherP)).toBe(false);
    expect((await as('employee', `select distinct staff_id from assignments`)).rows).toEqual([{ staff_id: ids.employee }]);   // only their own rows, as before (My work)
    expect((await as('employee', `select * from project_team()`)).fields.map((f) => f.name)).not.toContain('fee');
  });

  it('leads: removing view hides them, removing edit blocks status changes', async () => {
    const id = (await as('service', `select submit_enquiry($1, 'ip-s4l') as id`, [enquiry({ flexible_window: '', requirements: 'x', preferred_at: new Date(Date.now() + 48 * 3600e3).toISOString() })])).rows[0].id;
    await perms('{enquiries:view,enquiries:edit}');
    expect(await count('employee', 'enquiries')).toBeGreaterThan(0);
    expect((await as('employee', `update enquiries set status = 'reviewing' where id = $1 returning id`, [id])).rows).toHaveLength(1);
    await perms('{enquiries:view}');
    expect((await as('employee', `update enquiries set status = 'contacted' where id = $1 returning id`, [id])).rows).toHaveLength(0);
    await perms('{}');
    expect(await count('employee', 'enquiries')).toBe(0);
  });

  it('Money stays separate: projects:view does not show payments', async () => {
    await perms('{projects:view}');
    expect(await count('employee', 'payments')).toBe(0);
  });

  it('Start project needs Leads Approve (0016; before that Projects add, and Money before that)', async () => {
    const enq = (await as('service', `select submit_enquiry($1, 'ip-s4a') as id`, [enquiry({ flexible_window: '', requirements: 'x', preferred_at: new Date(Date.now() + 48 * 3600e3).toISOString() })])).rows[0].id;
    const payload = JSON.stringify({ enquiry_id: enq, match: 'different_person', title: 'S4', quoted_price: 1000, discount_pct: 0 });
    await perms('{enquiries:view,enquiries:edit,finance:add}');
    expect(await fails(as('employee', `select convert_enquiry($1)`, [payload]))).toMatch(/not_allowed/);
    await perms('{enquiries:view,enquiries:edit,projects:add}');
    expect(await fails(as('employee', `select convert_enquiry($1)`, [payload]))).toMatch(/not_allowed/);
    await perms('{enquiries:view,enquiries:edit,enquiries:approve}');
    expect((await as('employee', `select convert_enquiry($1) as id`, [payload])).rows[0].id).toBeTruthy();
  });

  it('a deactivated employee can do nothing, at once; reactivating restores access', async () => {
    await perms('{projects:view}');
    await Q(`update staff set active = false where user_id = $1`, [ids.employee]);
    expect(await count('employee', 'projects')).toBe(0);
    await Q(`update staff set active = true where user_id = $1`, [ids.employee]);
    expect(await count('employee', 'projects')).toBeGreaterThan(0);
  });

  it('the employee profile: projects, on-time rate and contributions from real records; History only with permission', async () => {
    await Q(`update projects set target_on = '2026-10-10', delivered_on = '2026-10-08', status = 'trial' where id = $1`, [mineP]);
    const p = (await as('founder', `select employee_profile($1) as p`, [ids.employee])).rows[0].p;
    expect(p).toMatchObject({ name: 'E', role: 'employee', active: true, deleted_at: null, on_time: { delivered: 1, on_time: 1 } });
    expect(p.projects.map((x) => [x.title, x.fee])).toContainEqual(['Scope mine', 5000]);
    expect(Array.isArray(p.history)).toBe(true);
    await perms('{employees:view}');
    const limited = (await as('employee', `select employee_profile($1) as p`, [ids.founder])).rows[0].p;
    expect(limited.history).toBeNull();                       // no History permission
    expect(limited.projects.every((x) => x.fee === null)).toBe(true);   // no Money permission
    await perms('{}');
    expect(await fails(as('employee', `select employee_profile($1)`, [ids.founder]))).toMatch(/not_allowed/);
  });

  it('deleting an employee removes the login but keeps their work as a former employee, for good', async () => {
    const X = '00000000-0000-0000-0000-0000000000e9';
    await Q(`insert into auth.users (id, email) values ($1, 'leaver@promote.test')`, [X]);
    await Q(`insert into staff (user_id, role, name) values ($1, 'employee', 'Leaver')`, [X]);
    await Q(`insert into assignments (project_id, staff_id, fee) values ($1, $2, 100)`, [mineP, X]);
    await as('founder', `update staff set deleted_at = now() where user_id = $1`, [X]);   // the endpoint does this, then removes the login
    await Q(`delete from auth.users where id = $1`, [X]);
    expect((await Q(`select active, deleted_at is not null as gone from staff where user_id = $1`, [X])).rows[0]).toEqual({ active: false, gone: true });
    expect((await as('founder', `select name, former from project_team() where staff_id = $1`, [X])).rows).toEqual([{ name: 'Leaver', former: true }]);
    expect(await fails(as('founder', `update staff set active = true where user_id = $1`, [X]))).toMatch(/former_employee/);
    expect((await as('founder', `select employee_profile($1) as p`, [X])).rows[0].p).toMatchObject({ email: null, deleted_at: expect.any(String) });
  });

  it('founders keep every right whatever the scopes say', async () => {
    await Q(`update staff set scopes = '{"projects": "mine", "clients": "mine"}' where user_id = $1`, [ids.founder]);
    expect(await count('founder', 'projects')).toBe((await Q(`select count(*)::int n from projects`)).rows[0].n);
    await Q(`update staff set scopes = '{}' where user_id = $1`, [ids.founder]);
  });
});

describe('every box in the permission grid is checked by the database (migration 0015)', () => {
  const Q = (sql, p) => db.query(sql, p);
  const set = (list, scopes = {}) => Q(`update staff set perms = $2, scopes = $3 where user_id = $1`, [ids.employee, list, JSON.stringify(scopes)]);
  // Allowed = the statement ran and returned something (a count above 0, a changed row, or a function result).
  const ok = (sql, p) => as('employee', sql, p).then((r) => r.rows.length > 0 && r.rows[0].n !== 0, () => false);
  const runs = (sql, p) => as('employee', sql, p).then(() => true, () => false);   // for inserts the person can't read back
  const id = async (sql, p) => (await Q(sql, p)).rows[0].id;
  let n = 0;
  const slug = () => `grid-probe-${++n}`;
  const newStaff = async () => {
    const u = `00000000-0000-0000-0000-${String(700000000000 + ++n)}`;
    await Q(`insert into auth.users (id, email) values ($1, $2)`, [u, `${slug()}@promote.test`]);
    return u;
  };
  let lead, cust, proj, offering, post, version, expense, sub, event, other;
  beforeAll(async () => {
    lead = await id(`insert into enquiries (name, phone, source) values ('Grid lead', '98400 70001', 'manual') returning id`);
    cust = await id(`insert into customers (name) values ('Grid client') returning id`);
    proj = await id(`insert into projects (customer_id, title) values ($1, 'Grid project') returning id`, [cust]);
    offering = await id(`insert into offerings (kind, slug, name) values ('service', 'grid-draft', 'Grid draft') returning id`);
    post = await id(`insert into work_posts (slug, title, body) values ('grid-post', 'Grid post', '') returning id`);
    version = await id(`insert into page_versions (page, sections, publish_at) values ('home', '[]', now() + interval '7 days') returning id`);
    await Q(`insert into page_drafts (page, sections) values ('home', '[]') on conflict do nothing`);
    expense = await id(`insert into expenses (category, amount, spent_on) values ('Grid', 100, '2026-10-01') returning id`);
    sub = await id(`insert into subscriptions (customer_id, title, amount, interval, bill_timing, starts_on, grace_days) values ($1, 'Grid plan', 100, 'monthly', 'before', '2026-10-01', 5) returning id`, [cust]);
    event = await id(`insert into events (kind) values ('view') returning id`);
    other = await newStaff();
    await Q(`insert into staff (user_id, role, name) values ($1, 'employee', 'Grid other')`, [other]);
    await Q(`insert into offering_policies (offering_id, policy) values ($1, '{"service": true, "trialDays": 14, "balanceDays": 5}')`, [offering]);
  });
  const freshLead = () => id(`insert into enquiries (name, phone, source) values ('Probe', '98400 70004', 'manual') returning id`);
  const freshReview = () => id(`insert into reviews (name, rating, body) values ('Probe', 5, 'Probe') returning id`);
  const flip = (col) => `${col} = not ${col}`;
  afterAll(() => set('{reviews:view,reviews:approve}'));

  // [boxes always given (to see the row), the action] for every box the grid offers.
  const probes = {
    'enquiries:view': [[], () => ok(`select count(*)::int n from enquiries where id = $1`, [lead])],
    'enquiries:add': [[], () => ok(`select add_leads('[{"name": "Probe", "phone": "98400 70002"}]', 'manual', '', true)`)],
    'enquiries:edit': [['enquiries:view'], () => ok(`update enquiries set status = 'reviewing' where id = $1 returning id`, [lead])],
    'enquiries:delete': [['enquiries:view'], async () => ok(`select delete_enquiry($1, 'probe')`,
      [await id(`insert into enquiries (name, phone, source) values ('Probe', '98400 70003', 'manual') returning id`)])],
    'projects:view': [[], () => ok(`select count(*)::int n from projects where id = $1`, [proj])],
    'projects:add': [['projects:view'], () => ok(`insert into projects (customer_id, title) values ($1, 'Probe') returning id`, [cust])],
    'projects:edit': [['projects:view'], () => ok(`update projects set notes = 'probe' where id = $1 returning id`, [proj])],
    'projects:delete': [['projects:view'], async () => ok(`delete from projects where id = $1 returning id`,
      [await id(`insert into projects (customer_id, title) values ($1, 'Probe') returning id`, [cust])])],
    'clients:view': [[], () => ok(`select count(*)::int n from customers where id = $1`, [cust])],
    'clients:add': [['clients:view'], () => ok(`insert into customers (name) values ('Probe') returning id`)],
    'clients:edit': [['clients:view'], () => ok(`update customers set notes = 'probe' where id = $1 returning id`, [cust])],
    'clients:delete': [['clients:view'], async () => ok(`delete from customers where id = $1 returning id`, [await id(`insert into customers (name) values ('Probe') returning id`)])],
    'reviews:view': [[], () => ok(`select count(*)::int n from reviews`)],
    'reviews:approve': [['reviews:view'], async () => ok(`update reviews set status = 'approved' where id = $1 returning id`,
      [await id(`insert into reviews (name, email, rating, body) values ('Probe', 'probe@example.com', 5, 'Probe') returning id`)])],
    'reviews:delete': [['reviews:view'], async () => ok(`delete from reviews where id = $1 returning id`,
      [await id(`insert into reviews (name, email, rating, body) values ('Probe', 'probe@example.com', 5, 'Probe') returning id`)])],
    'catalog:view': [[], () => ok(`select count(*)::int n from offerings where id = $1`, [offering])],
    'catalog:add': [['catalog:view'], () => ok(`insert into offerings (kind, slug, name) values ('service', $1, 'Probe') returning id`, [slug()])],
    'catalog:edit': [['catalog:view'], () => ok(`update offerings set name = 'Grid draft' where id = $1 returning id`, [offering])],
    'catalog:delete': [['catalog:view'], async () => ok(`delete from offerings where id = $1 returning id`,
      [await id(`insert into offerings (kind, slug, name) values ('service', $1, 'Probe') returning id`, [slug()])])],
    'work:view': [[], () => ok(`select count(*)::int n from work_posts where id = $1`, [post])],
    'work:add': [['work:view'], () => ok(`insert into work_posts (slug, title, body) values ($1, 'Probe', '') returning id`, [slug()])],
    'work:edit': [['work:view'], () => ok(`update work_posts set title = 'Grid post' where id = $1 returning id`, [post])],
    'work:delete': [['work:view'], async () => ok(`delete from work_posts where id = $1 returning id`,
      [await id(`insert into work_posts (slug, title, body) values ($1, 'Probe', '') returning id`, [slug()])])],
    'editor:view': [[], () => ok(`select count(*)::int n from page_versions where id = $1`, [version])],
    'editor:edit': [['editor:view'], () => ok(`update page_drafts set sections = sections where page = 'home' returning page`)],
    'finance:view': [[], () => ok(`select count(*)::int n from expenses where id = $1`, [expense])],
    'finance:add': [['finance:view'], () => ok(`insert into expenses (category, amount, spent_on) values ('Probe', 100, '2026-10-01') returning id`)],
    'finance:edit': [['finance:view'], () => ok(`update expenses set note = 'probe' where id = $1 returning id`, [expense])],
    'finance:delete': [['finance:view'], async () => ok(`delete from expenses where id = $1 returning id`,
      [await id(`insert into expenses (category, amount, spent_on) values ('Probe', 100, '2026-10-01') returning id`)])],
    'finance:approve': [['finance:view'], async () => ok(`update billing_tasks set status = 'cancelled' where id = $1 returning id`,
      [await id(`insert into billing_tasks (kind, subscription_id) values ('suspend', $1) returning id`, [sub])])],
    'analytics:view': [[], () => ok(`select count(*)::int n from events where id = $1`, [event])],
    'employees:view': [[], () => ok(`select count(*)::int n from staff where user_id = $1`, [other])],
    'employees:add': [['employees:view'], async () => ok(`insert into staff (user_id, role, name) values ($1, 'employee', 'Probe') returning user_id`, [await newStaff()])],
    'employees:edit': [['employees:view'], () => ok(`update staff set name = 'Grid other' where user_id = $1 returning user_id`, [other])],
    'employees:delete': [['employees:view'], async () => {
      const u = await newStaff();
      await Q(`insert into staff (user_id, role, name) values ($1, 'employee', 'Probe')`, [u]);
      return ok(`update staff set deleted_at = now() where user_id = $1 returning user_id`, [u]);
    }],
    'history:view': [[], () => ok(`select count(*)::int n from audit_log`)],
    // New in 0016: every box has a meaning (DECISIONS D114).
    'enquiries:approve': [['enquiries:view', 'enquiries:edit'], async () => ok(`select convert_enquiry($1) as id`,
      [JSON.stringify({ enquiry_id: await freshLead(), match: 'different_person', title: 'Probe', quoted_price: 1000, discount_pct: 0 })])],
    'enquiries:manage': [['enquiries:view', 'enquiries:edit'], () => ok(`update enquiries set assigned_to = case when assigned_to is null then $2::uuid end where id = $1 returning id`, [lead, ids.founder])],
    'projects:approve': [['projects:view'], () => ok(`update projects set status = case when status = 'proposal' then 'approved' else 'proposal' end where id = $1 returning id`, [proj])],
    'projects:manage': [['projects:view'], async () => runs(`insert into assignments (project_id, staff_id, fee) values ($1, $2, 0)`,
      [await id(`insert into projects (customer_id, title) values ($1, 'Probe team') returning id`, [cust]), other])],
    'clients:approve': [['clients:view'], () => ok(`update customers set ${flip('late_flag')} where id = $1 returning id`, [cust])],
    'clients:manage': [['clients:view'], () => ok(`update customers set ${flip('portal_off')} where id = $1 returning id`, [cust])],
    'reviews:add': [['reviews:view'], () => ok(`insert into reviews (name, rating, body) values ('Offline', 5, 'Told us on WhatsApp') returning id`)],
    'reviews:edit': [['reviews:view'], async () => ok(`update reviews set body = 'Fixed spelling' where id = $1 returning id`, [await freshReview()])],
    'reviews:manage': [['reviews:view'], async () => ok(`update reviews set ${flip('featured')} where id = $1 returning id`, [await freshReview()])],
    'catalog:approve': [['catalog:view', 'catalog:edit'], async () => ok(`update offerings set publish_at = now() where id = $1 returning id`,
      [await id(`insert into offerings (kind, slug, name) values ('service', $1, 'Probe') returning id`, [slug()])])],
    'catalog:manage': [['catalog:view'], () => ok(`update offerings set ${flip('enabled')} where id = $1 returning id`, [offering])],
    'work:approve': [['work:view', 'work:edit'], async () => ok(`update work_posts set publish_at = now() where id = $1 returning id`,
      [await id(`insert into work_posts (slug, title, body) values ($1, 'Probe', '') returning id`, [slug()])])],
    'work:manage': [['work:view'], () => ok(`update work_posts set ${flip('featured')} where id = $1 returning id`, [post])],
    'editor:add': [['editor:view', 'editor:edit'], () => ok(`update page_drafts set sections = sections || jsonb_build_array(jsonb_build_object('id', $1::text)) where page = 'home' returning page`, [slug()])],
    'editor:delete': [['editor:view', 'editor:edit'], async () => {
      const gone = slug();
      await Q(`update page_drafts set sections = sections || jsonb_build_array(jsonb_build_object('id', $1::text)) where page = 'home'`, [gone]);
      return ok(`update page_drafts set sections = (select coalesce(jsonb_agg(x), '[]') from jsonb_array_elements(sections) x where x ->> 'id' <> $1) where page = 'home' returning page`, [gone]);
    }],
    'editor:approve': [['editor:view'], () => ok(`insert into page_versions (page, sections) values ('home', '[]') returning id`)],
    'editor:manage': [['editor:view'], () => ok(`insert into page_versions (page, sections, restored_from) values ('home', '[]', $1) returning id`, [version])],
    'finance:manage': [['finance:view'], () => ok(`update offering_policies set policy = jsonb_set(policy, '{trialDays}', to_jsonb((policy ->> 'trialDays')::int % 30 + 1)) where offering_id = $1 returning offering_id`, [offering])],
    'employees:approve': [['employees:view'], () => ok(`update staff set report = case when report = 'off' then 'limited' else 'off' end where user_id = $1 returning user_id`, [other])],
    'employees:manage': [['employees:view'], () => ok(`update staff set perms = case when perms = '{}' then '{history:view}'::text[] else '{}' end where user_id = $1 returning user_id`, [other])],
  };

  it('the grid, the database and these checks list exactly the same boxes', async () => {
    const inDb = (await Q(`select unnest(valid_perms()) p`)).rows.map((r) => r.p).sort();
    expect([...PERMS].sort()).toEqual(inDb);
    expect(Object.keys(probes).sort()).toEqual(inDb);
  });

  it.each(PERMS)('%s: ticked allows it; unticked blocks it in the database', async (perm) => {
    const [base, run] = probes[perm];
    await set([...base, perm]);
    expect(await run()).toBe(true);
    await set(base);
    expect(await run()).toBe(false);
  });

  it('only real boxes can be stored; publishing needs Approve', async () => {
    for (const bad of ['{history:add}', '{analytics:edit}', '{catalog:publish}', '{nothing:view}']) {
      expect(await fails(set(bad))).toMatch(/staff_perms_valid/);
    }
    await set('{catalog:view,catalog:edit}');
    expect(await fails(as('employee', `update offerings set publish_at = now() where id = $1`, [offering]))).toMatch(/not_allowed_to_publish/);
  });

  it('employees: Edit can’t delete, and Delete can’t edit anything else', async () => {
    const u = await newStaff();
    await Q(`insert into staff (user_id, role, name) values ($1, 'employee', 'Split')`, [u]);
    await set('{employees:view,employees:edit}');
    expect(await fails(as('employee', `update staff set deleted_at = now() where user_id = $1`, [u]))).toMatch(/not_allowed/);
    await set('{employees:view,employees:delete}');
    expect(await fails(as('employee', `update staff set name = 'Renamed' where user_id = $1`, [u]))).toMatch(/not_allowed/);
    expect((await as('employee', `update staff set deleted_at = now() where user_id = $1 returning user_id`, [u])).rows).toHaveLength(1);
  });

  it('leads, "only assigned to them": sees, changes and works on only their leads; a lead they add is theirs', async () => {
    const mine = await id(`insert into enquiries (name, phone, source, assigned_to) values ('Mine', '98400 70011', 'manual', $1) returning id`, [ids.employee]);
    const notMine = await id(`insert into enquiries (name, phone, source) values ('Not mine', '98400 70012', 'manual') returning id`);
    await set('{enquiries:view,enquiries:add,enquiries:edit}', { enquiries: 'mine' });
    const seen = (await as('employee', `select id from enquiries`)).rows.map((r) => r.id);
    expect(seen).toContain(mine);
    expect(seen).not.toContain(notMine);
    expect((await as('employee', `update enquiries set status = 'contacted' where id = $1 returning id`, [notMine])).rows).toHaveLength(0);
    expect((await as('employee', `update enquiries set status = 'contacted' where id = $1 returning id`, [mine])).rows).toHaveLength(1);
    const later = new Date(Date.now() + 72 * 3600e3).toISOString();
    expect(await fails(as('employee', `select reschedule_enquiry($1, 'call', $2)`, [notMine, later]))).toMatch(/not_allowed/);
    expect(await fails(as('employee', `insert into enquiry_notes (enquiry_id, body) values ($1, 'x')`, [notMine]))).toMatch(/not_allowed/);
    await set('{enquiries:view,enquiries:add,enquiries:edit,enquiries:delete}', { enquiries: 'mine' });
    expect(await fails(as('employee', `select delete_enquiry($1, 'not mine')`, [notMine]))).toMatch(/not_allowed/);   // functions too
    await as('employee', `insert into enquiry_notes (enquiry_id, body) values ($1, 'called')`, [mine]);
    await Q(`insert into enquiry_notes (enquiry_id, body) values ($1, 'founder note')`, [notMine]);
    expect((await as('employee', `select count(*)::int n from enquiry_notes where enquiry_id = $1`, [notMine])).rows[0].n).toBe(0);

    await as('employee', `select add_leads('[{"name": "Added by me", "phone": "98400 70013"}]', 'manual', '', false)`);
    expect((await Q(`select assigned_to from enquiries where name = 'Added by me'`)).rows[0].assigned_to).toBe(ids.employee);

    // Handing a lead to someone else is for people who see all leads (the row would vanish from their own view).
    await set('{enquiries:view,enquiries:edit,enquiries:manage}', { enquiries: 'mine' });
    expect(await fails(as('employee', `update enquiries set assigned_to = $2 where id = $1`, [mine, ids.founder]))).toMatch(/row-level security/);
    await set('{enquiries:view,enquiries:edit,enquiries:manage}');
    expect((await as('employee', `update enquiries set assigned_to = $2 where id = $1 returning id`, [notMine, ids.employee])).rows).toHaveLength(1);

    await set('{enquiries:view}');   // "All", without edit
    expect((await as('employee', `select count(*)::int n from enquiries where id = any ($1)`, [[mine, notMine]])).rows[0].n).toBe(2);
    expect((await as('employee', `update enquiries set assigned_to = $2 where id = $1 returning id`, [notMine, ids.founder])).rows).toHaveLength(0);
  });

  it('leads: the limited daily report counts only the leads someone may see', async () => {
    await as('service', `select submit_enquiry($1, 'ip-grid') as id`, [enquiry({ flexible_window: '', requirements: 'x', preferred_at: new Date(Date.now() + 48 * 3600e3).toISOString() })]);
    const today = `select report_limited((now() at time zone 'Asia/Kolkata')::date, $1) r`;
    await set('{enquiries:view}', { enquiries: 'mine' });
    expect((await as('service', today, [ids.employee])).rows[0].r.enquiries).toBe(0);
    await set('{enquiries:view}');
    expect((await as('service', today, [ids.employee])).rows[0].r.enquiries).toBeGreaterThan(0);
  });
});

describe('admin fixes (migration 0016): Whose on Money and History, Enable/Disable, portal access, phones, service quotes', () => {
  const Q = (sql, p) => db.query(sql, p);
  const set = (list, scopes = {}) => Q(`update staff set perms = $2, scopes = $3 where user_id = $1`, [ids.employee, list, JSON.stringify(scopes)]);
  const id = async (sql, p) => (await Q(sql, p)).rows[0].id;
  afterAll(() => set('{reviews:view,reviews:approve}'));

  it('Money, "only assigned to them": payments, fees and expenses of their projects only; nothing without a project', async () => {
    const c = await id(`insert into customers (name) values ('Money scope') returning id`);
    const mine = await id(`insert into projects (customer_id, title) values ($1, 'Money mine') returning id`, [c]);
    const theirs = await id(`insert into projects (customer_id, title) values ($1, 'Money theirs') returning id`, [c]);
    await Q(`insert into assignments (project_id, staff_id, fee) values ($1, $2, 100), ($3, $4, 200)`, [mine, ids.employee, theirs, ids.cofounder]);
    await Q(`insert into payments (project_id, amount, method, paid_on) values ($1, 111, 'upi', '2026-10-01'), ($2, 222, 'upi', '2026-10-01')`, [mine, theirs]);
    await Q(`insert into expenses (category, amount, spent_on, project_id) values ('Mine', 1, '2026-10-01', $1), ('Theirs', 2, '2026-10-01', $2), ('Office', 3, '2026-10-01', null)`, [mine, theirs]);
    await set('{finance:view}', { finance: 'mine' });
    const seen = async (table, col) => (await as('employee', `select ${col} v from ${table} where project_id = any ($1)`, [[mine, theirs]])).rows.map((r) => String(r.v)).sort();
    const office = async () => (await as('employee', `select count(*)::int n from expenses where category = 'Office'`)).rows[0].n;
    expect(await seen('payments', 'amount')).toEqual(['111']);
    expect(await seen('assignments', 'fee')).toEqual(['100']);
    expect(await seen('expenses', 'category')).toEqual(['Mine']);
    expect(await office()).toBe(0);
    expect((await as('employee', `select count(*)::int n from subscriptions`)).rows[0].n).toBe(0);
    await set('{finance:view}');
    expect(await seen('payments', 'amount')).toEqual(['111', '222']);
    expect(await seen('expenses', 'category')).toEqual(['Mine', 'Theirs']);
    expect(await office()).toBe(1);
  });

  it('History, "only assigned to them": only their own changes', async () => {
    await set('{history:view,clients:view,clients:add}');
    await as('employee', `insert into customers (name) values ('Made by E') returning id`);
    await set('{history:view}', { history: 'mine' });
    const actors = (await as('employee', `select distinct actor from audit_log`)).rows.map((r) => r.actor);
    expect(actors).toEqual([ids.employee]);
    await set('{history:view,employees:view}', { history: 'mine' });   // the employee page follows the same rule
    expect((await as('employee', 'select employee_profile($1) as p', [ids.founder])).rows[0].p.history).toBeNull();
    expect(Array.isArray((await as('employee', 'select employee_profile($1) as p', [ids.employee])).rows[0].p.history)).toBe(true);
    await set('{history:view}');
    expect((await as('employee', `select count(distinct actor)::int n from audit_log`)).rows[0].n).toBeGreaterThan(1);
  });

  it('a disabled service or product is hidden from the site but kept in the admin', async () => {
    const o = await id(`insert into offerings (kind, slug, name, publish_at) values ('service', 'disable-me', 'Disable me', now() - interval '1 day') returning id`);
    expect((await as('anon', `select count(*)::int n from offerings where id = $1`, [o])).rows[0].n).toBe(1);
    await as('founder', `update offerings set enabled = false where id = $1`, [o]);
    expect((await as('anon', `select count(*)::int n from offerings where id = $1`, [o])).rows[0].n).toBe(0);
    expect((await as('founder', `select enabled from offerings where id = $1`, [o])).rows).toEqual([{ enabled: false }]);
    expect(await fails(as('service', `select submit_enquiry($1, 'ip-dis') as id`, [enquiry({ offering_ids: [o] })]))).toMatch(/offering/);
  });

  it('a client whose portal access is off sees no projects in their account', async () => {
    const titles = async () => (await as('client2', 'select client_projects() as j')).rows[0].j.map((x) => x.title);
    expect(await titles()).toContain('Booking bot');
    await as('founder', `update customers set portal_off = true where lower(email) = 'two@client.test'`);
    expect(await titles()).toEqual([]);
    await as('founder', `update customers set portal_off = false where lower(email) = 'two@client.test'`);
    expect(await titles()).toContain('Booking bot');
  });

  it('phones are saved in E.164 form: other ways of writing them are converted, anything else is refused', async () => {
    const c = await id(`insert into customers (name, phone) values ('Phone', '098400 55555') returning id`);
    expect((await Q(`select phone from customers where id = $1`, [c])).rows[0].phone).toBe('+919840055555');
    expect(await fails(Q(`update customers set phone = 'call me' where id = $1`, [c]))).toMatch(/customers_phone/);
    expect(await fails(Q(`update customers set phone = '+91 98400 5555' where id = $1`, [c]))).toMatch(/customers_phone/);
    await Q(`update customers set phone = '+44 7911 123456' where id = $1`, [c]);
    expect((await Q(`select phone from customers where id = $1`, [c])).rows[0].phone).toBe('+447911123456');
    const e = (await as('service', `select submit_enquiry($1, 'ip-ph') as id`, [enquiry({ phone: '+91 98765 43210' })])).rows[0].id;
    expect((await Q(`select phone from enquiries where id = $1`, [e])).rows[0].phone).toBe('+919876543210');
  });

  it('a service quote is Resources + Wages + Maintenance; Resources and the 5% must fit in the final amount', async () => {
    const c = await id(`insert into customers (name) values ('Quote') returning id`);
    const p = await id(`insert into projects (customer_id, title, resources_price, wages_price, maintenance_price, quoted_price, discount_pct, agreed_price)
      values ($1, 'Quote', 600000, 1200000, 200000, 2000000, 10, 1800000) returning id`, [c]);
    expect((await Q(`select terms from projects where id = $1`, [p])).rows[0].terms).toEqual({ service: true, trialDays: 14, balanceDays: 5 });
    expect(await fails(Q(`update projects set wages_price = 1 where id = $1`, [p]))).toMatch(/projects_quote_parts/);
    expect(await fails(Q(`update projects set resources_price = 1750000, wages_price = 50000 where id = $1`, [p]))).toMatch(/projects_quote_fits/);
    const enq = (await as('service', `select submit_enquiry($1, 'ip-q') as id`, [enquiry({ email: 'quote@client.test' })])).rows[0].id;
    const pid = (await as('founder', `select convert_enquiry($1) as id`, [JSON.stringify({ enquiry_id: enq, match: 'new', title: 'Parts',
      resources_price: 300000, wages_price: 600000, maintenance_price: 100000, discount_pct: 0 })])).rows[0].id;
    expect((await Q(`select resources_price, quoted_price, agreed_price from projects where id = $1`, [pid])).rows[0])
      .toEqual({ resources_price: 300000, quoted_price: 1000000, agreed_price: 1000000 });
  });
});

describe('function rights (Security Advisor warnings, migration 0019)', () => {
  const callable = async (role, definerOnly = false) => (await db.query(`select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and has_function_privilege($1, p.oid, 'execute') ${definerOnly ? 'and p.prosecdef' : ''}
    order by 1`, [role])).rows.map((r) => r.proname);

  it('every function has a fixed search_path', async () => {
    const { rows } = await db.query(`select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and not coalesce(array_to_string(p.proconfig, ',') like '%search_path=%', false)`);
    expect(rows).toEqual([]);
  });
  it('trigger functions can only run as triggers', async () => {
    const { rows } = await db.query(`select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.prorettype = 'trigger'::regtype
        and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))`);
    expect(rows).toEqual([]);
  });
  it('a visitor can call only the public reviews and the two checks inside the public tables’ policies', async () => {
    expect(await callable('anon')).toEqual(['has_perm', 'is_live', 'public_reviews']);
  });
  it('signed-in users can call only what the admin, customer pages and policies use; each checks who is calling', async () => {
    const definers = await callable('authenticated', true);
    expect(definers).toEqual(['add_leads', 'analytics', 'begin_admin_login', 'begin_login', 'client_projects', 'convert_enquiry',
      'customer_labels', 'delete_enquiry', 'employee_profile', 'finish_admin_login', 'finish_login', 'has_consent', 'has_perm',
      'is_founder', 'is_staff', 'my_projects', 'privacy_request_done', 'project_team', 'public_reviews', 'report_data',
      'reschedule_enquiry', 'restore_enquiry', 'scope_all', 'sees_client', 'sees_money', 'sees_project', 'verified_session']);
    const { rows } = await db.query(`select proname, prosrc from pg_proc where proname = any($1) and proname <> 'public_reviews'`, [definers]);
    const unchecked = rows.filter((r) => !/auth\.uid\(\)|auth\.jwt\(\)|has_perm\(|is_founder\(\)|is_staff\(\)|scope_all\(|sees_project\(|customer_ready\(\)|staff_session\(\)|finish_login\(\)/.test(r.prosrc));
    expect(unchecked.map((r) => r.proname)).toEqual([]);
    expect(await callable('authenticated')).toEqual([...definers, 'customer_ok', 'customer_ready', 'is_live', 'to_e164', 'used_method', 'valid_perms'].sort());
  });
  it('site images can’t be listed through the API (their public addresses still work)', async () => {
    await db.query(`insert into storage.objects (bucket_id, name) values ('site-media', 'hero.jpg')`);
    expect((await as('anon', `select name from storage.objects where bucket_id = 'site-media'`)).rows).toEqual([]);
    expect((await as('customer', `select name from storage.objects where bucket_id = 'site-media'`)).rows).toEqual([]);
    expect((await as('founder', `select name from storage.objects where bucket_id = 'site-media' and name = 'hero.jpg'`)).rows).toHaveLength(1);
    expect((await db.query(`select public from storage.buckets where id = 'site-media'`)).rows).toEqual([{ public: true }]);
  });
});

describe('server-only tables (Security Advisor rls_enabled_no_policy, migration 0020)', () => {
  it('every table with row-level security has a policy', async () => {
    const { rows } = await db.query(`select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity and not exists (select 1 from pg_policy p where p.polrelid = c.oid)`);
    expect(rows).toEqual([]);
  });
  it('consents, logins and retention notices deny visitors and signed-in users outright', async () => {
    const { rows } = await db.query(`select tablename, cmd, roles::text[] roles, qual, with_check from pg_policies
      where tablename in ('consents', 'logins', 'retention_notices') order by tablename`);
    expect(rows).toEqual(['consents', 'logins', 'retention_notices'].map((tablename) =>
      ({ tablename, cmd: 'ALL', roles: ['anon', 'authenticated'], qual: 'false', with_check: 'false' })));
    for (const t of ['consents', 'logins', 'retention_notices']) {
      expect(await fails(as('anon', `select * from ${t}`))).toMatch(/permission denied/);
      expect(await fails(as('customer', `select * from ${t}`))).toMatch(/permission denied/);
    }
  });
  it('the live-only login tables (left from 0006) get the same policy, and 0020 can run again', async () => {
    await db.exec(`create table login_locks (key_hash text primary key); alter table login_locks enable row level security;`);
    await db.exec(readFileSync(new URL('0020_server_only_tables.sql', dir), 'utf8'));
    expect((await db.query(`select tablename from pg_policies where policyname like '%_server_only' order by 1`)).rows.map((r) => r.tablename))
      .toEqual(['consents', 'login_locks', 'logins', 'retention_notices']);
    await db.exec('drop table login_locks');
  });
});
