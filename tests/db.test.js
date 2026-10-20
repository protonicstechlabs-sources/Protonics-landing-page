// Runs the real migrations in an in-process Postgres (PGlite) with Supabase's auth stand-ins,
// then checks the row-level security rules from REQUIREMENTS as each kind of user.
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';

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
  create table auth.users (id uuid primary key, email text, email_confirmed_at timestamptz, created_at timestamptz not null default now() - interval '1 day');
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
// The site's server verified one of our emailed codes for this person (what /api/auth/code does before a login can finish).
const ourCodeUsed = (who) => db.query(`insert into login_codes (user_id, code_hash, ip_hash, expires_at, used_at) values ($1, 'h', 'ip', now() + interval '10 minutes', now())`, [ids[who] ?? who]);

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
  `);
});

const enquiry = (extra = {}) => JSON.stringify({
  name: 'Meena', email: 'meena@example.com', phone: '+91 98765 43210', meeting_type: 'call',
  flexible_window: 'weekday evenings', offering_ids: ['10000000-0000-0000-0000-000000000001'], ...extra,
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
    const { rows, fields } = await as('anon', 'select * from public_reviews');
    expect(rows.map((r) => r.name)).toEqual(['Asha']);
    expect(fields.map((f) => f.name)).not.toContain('email');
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
    await db.query(`update staff set perms = perms || '{catalog:edit}' where user_id = $1`, [ids.employee]);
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
    expect(await ok('customer', 'finish_login()', { session_id: S(2), amr: amr('otp') })).toBe(false); // Supabase's own code is not enough
    await ourCodeUsed('customer');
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
    await ourCodeUsed('founder');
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
    await db.query(`update staff set perms = perms || '{work:add,work:edit,catalog:add}' where user_id = $1`, [ids.employee]);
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
  it('an employee given employees:manage still cannot change their own row', async () => {
    await db.query(`update staff set perms = perms || '{employees:manage}' where user_id = $1`, [ids.employee]);
    expect((await as('employee', `update staff set perms = '{history:view}' where user_id = $1 returning user_id`, [ids.employee])).rows).toHaveLength(0);
    await db.query(`update staff set perms = array_remove(perms, 'employees:manage') where user_id = $1`, [ids.employee]);
  });
  it('an employee without employees:manage cannot add staff', async () => {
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
    await as('founder', `insert into projects (id, customer_id, title, agreed_price, terms) values ($1, $2, 'Website', 2000000, '{"trial": true, "trialDays": 14, "balanceDays": 5}'),
      ($3, $2, 'Other job', 500000, '{"trial": false, "advancePct": 40, "balanceDays": 5}')`, [P, C, P2]);
    await as('founder', `insert into assignments (project_id, staff_id, fee) values ($1, $2, 300000)`, [P, ids.employee]);
  });

  it('founders record customers, projects and payments; visitors see nothing', async () => {
    const r = await as('founder', `insert into payments (project_id, amount, method, paid_on, reference) values ($1, 400000, 'upi', '2026-01-02', 'UTR123') returning created_by`, [P]);
    expect(r.rows[0].created_by).toBe(ids.founder);
    for (const t of ['customers', 'projects', 'payments', 'expenses', 'employee_payments', 'assignments', 'my_projects']) {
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
    const { rows, fields } = await as('employee', `select * from my_projects`);
    expect(rows.map((r) => r.title)).toEqual(['Website']);
    expect(fields.map((f) => f.name)).not.toContain('agreed_price');
    expect(fields.map((f) => f.name)).not.toContain('terms');
    expect((await as('employee', `select fee from assignments`)).rows).toEqual([{ fee: 300000 }]);
    expect((await as('customer', `select * from my_projects`)).rows).toHaveLength(0);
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
    await db.query(`update staff set perms = perms || '{finance:view}' where user_id = $1`, [ids.employee]);
    expect((await as('employee', `select * from projects`)).rows).toHaveLength(2);
    expect(await fails(as('employee', `insert into customers (name) values ('X')`))).toMatch(/row-level security/);
    await db.query(`update staff set perms = array_remove(perms, 'finance:view') where user_id = $1`, [ids.employee]);
  });
  it('only founders change a service’s payment policy; existing project terms never change with it', async () => {
    const live = (await db.query(`select id from offerings where slug = 'live-svc'`)).rows[0].id;
    await db.query(`update staff set perms = perms || '{catalog:edit}' where user_id = $1`, [ids.employee]);
    expect(await fails(as('employee', `insert into offering_policies (offering_id, policy) values ($1, '{"trial": false, "advancePct": 30}')`, [live]))).toMatch(/row-level security/);
    await as('cofounder', `insert into offering_policies (offering_id, policy) values ($1, '{"trial": true, "trialDays": 21, "balanceDays": 5}')`, [live]);
    expect((await as('founder', `select terms->>'trialDays' as d from projects where id = $1`, [P])).rows[0].d).toBe('14');
    expect(await fails(as('cofounder', `update offering_policies set policy = '{"trialDays": 900}' where offering_id = $1`, [live]))).toMatch(/check/);
    await db.query(`update staff set perms = array_remove(perms, 'catalog:edit') where user_id = $1`, [ids.employee]);
  });
  it('service payment terms are hidden from visitors and customers', async () => {
    expect(await fails(as('anon', `select payment_policy from offerings`))).toMatch(/does not exist/);
    expect(await fails(as('anon', `select * from offering_policies`))).toMatch(/permission denied/);
    expect((await as('customer', `select * from offering_policies`)).rows).toHaveLength(0);
    expect((await as('employee', `select * from offering_policies`)).rows).toHaveLength(1);
  });
  it('an employee with finance rights can’t set or change payment terms', async () => {
    await db.query(`update staff set perms = perms || '{finance:view,finance:add,finance:edit}' where user_id = $1`, [ids.employee]);
    const r = await as('employee', `insert into projects (customer_id, title, terms) values ($1, 'Sneaky', '{"trial": false, "advancePct": 1}') returning terms`, [C]);
    expect(r.rows[0].terms).toEqual({ trial: true, trialDays: 14, balanceDays: 5 });
    expect(await fails(as('employee', `update projects set terms = '{"trial": false, "advancePct": 1}' where id = $1`, [P]))).toMatch(/only_founders_change_policy/);
    expect((await as('employee', `update projects set notes = 'ok' where id = $1 returning id`, [P])).rows).toHaveLength(1);
    expect(await fails(as('founder', `update projects set terms = '{"trial": true, "trialDays": 0}' where id = $1`, [P]))).toMatch(/check/);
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
    const { rows } = await as('founder', `select id, verified, good_history from customer_labels where id in ($1, $2) order by id`, [C, C2]);
    expect(rows.map((r) => r.good_history)).toEqual([false, false]);
    expect(rows.every((r) => r.verified === false)).toBe(true);
    expect((await as('employee', `select * from customer_labels`)).rows).toHaveLength(0);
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
    await db.query(`update staff set perms = perms || '{employees:view,employees:manage}' where user_id = $1`, [ids.employee]);
    const other = '00000000-0000-0000-0000-000000000009';
    await Q(`insert into auth.users (id, email) values ($1, 'e2@promote.test')`, [other]);
    await Q(`insert into staff (user_id, role, name) values ($1, 'employee', 'E2')`, [other]);
    expect(await fails(as('employee', `update staff set report = 'complete' where user_id = $1`, [other]))).toMatch(/only_founders_set_reports/);
    await as('cofounder', `update staff set report = 'limited' where user_id = $1`, [other]);
    const rec = (await as('service', `select name, mode from report_recipients() order by name`)).rows;
    expect(rec).toEqual([{ name: 'C', mode: 'complete' }, { name: 'E2', mode: 'limited' }, { name: 'F', mode: 'complete' }]);
    await db.query(`update staff set perms = array_remove(array_remove(perms, 'employees:manage'), 'employees:view') where user_id = $1`, [ids.employee]);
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
      ($1, 'Shop site', 'delivered', '2026-05-10', '{}'), ($1, 'Refunded app', 'delivered', '2026-05-10', '{}'),
      ($1, 'Rejected bot', 'rejected', '2026-05-10', '{}'), ($1, 'Old site', 'completed', '2026-01-10', '{}')`, [C]);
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

describe('login protection (D60–D66)', () => {
  const svc = (sql, params) => as('service', sql, params).then((r) => r.rows);
  const one = async (sql, params) => (await svc(sql, params))[0];
  const fail = (email, key, ip = 'ip-a', reason = 'bad_password', form = 'customer') =>
    one(`select login_failed($1, $2, $3, 'test-agent', $4, $5) as r`, [email, key, ip, form, reason]).then((x) => x.r);
  const gate = (key, ip = 'ip-a') => one(`select login_gate($1, $2) as g`, [key, ip]).then((x) => x.g);
  // Moves a lock into the past (as if that many minutes went by).
  const age = (key, mins) => db.query(`update login_locks set locked_until = locked_until - $2 * interval '1 minute', last_lock_end = last_lock_end - $2 * interval '1 minute', window_start = window_start - $2 * interval '1 minute' where key_hash = $1`, [key, mins]);

  it('the 5th failed try in 15 minutes locks the email for 15 minutes; the 6th is refused at the gate', async () => {
    for (let i = 1; i <= 4; i++) expect((await fail('cust@example.com', 'k-real')).locked_minutes).toBe(0);
    expect(await gate('k-real')).toEqual({ ip: 0, lock: 0 });
    expect((await fail('cust@example.com', 'k-real')).locked_minutes).toBe(15);
    expect((await gate('k-real')).lock).toBe(15);
  });
  it('an unknown email behaves exactly like a real one, and its address is never stored', async () => {
    for (let i = 1; i <= 4; i++) expect((await fail('nobody@example.com', 'k-unknown', 'ip-u')).locked_minutes).toBe(0);
    expect((await fail('nobody@example.com', 'k-unknown', 'ip-u')).locked_minutes).toBe(15);
    expect(await gate('k-unknown', 'ip-u')).toEqual({ ip: 0, lock: 15 });
    const row = await one(`select email, email_hash, kind from login_failures where email_hash = 'k-unknown' limit 1`);
    expect(row).toEqual({ email: null, email_hash: 'k-unknown', kind: 'customer' });
  });
  it('failures spread over more than 15 minutes do not lock', async () => {
    for (let i = 0; i < 4; i++) await fail('slow@example.com', 'k-slow', 'ip-s');
    await db.query(`update login_locks set window_start = now() - interval '16 minutes' where key_hash = 'k-slow'`);
    expect((await fail('slow@example.com', 'k-slow', 'ip-s')).locked_minutes).toBe(0);
  });
  it('locks double each time (30, 60 … minutes) up to 24 hours, and expire on their own', async () => {
    const lockAgain = async () => { for (let i = 0; i < 5; i++) await fail('dbl@example.com', 'k-dbl', 'ip-d'); return (await gate('k-dbl', 'ip-d')).lock; };
    const seen = [];
    for (let n = 0; n < 9; n++) {
      seen.push(await lockAgain());
      await age('k-dbl', 1441); // this lock has ended …
      await db.query(`update login_locks set last_lock_end = now() - interval '1 minute' where key_hash = 'k-dbl'`); // … just now
    }
    expect(seen).toEqual([15, 30, 60, 120, 240, 480, 960, 1440, 1440]);
    expect((await gate('k-dbl', 'ip-d')).lock).toBe(0); // never permanent
  });
  it('the doubling starts again 24 hours after the last lock ended', async () => {
    await db.query(`update login_locks set last_lock_end = now() - interval '25 hours' where key_hash = 'k-dbl'`);
    for (let i = 0; i < 5; i++) await fail('dbl@example.com', 'k-dbl', 'ip-d');
    expect((await gate('k-dbl', 'ip-d')).lock).toBe(15);
  });
  it('a successful login clears the count and the lock level', async () => {
    await svc(`select login_succeeded('k-dbl')`);
    expect(await one(`select count(*)::int as n from login_locks where key_hash = 'k-dbl'`)).toEqual({ n: 0 });
  });
  it('failures are logged with the login type of the real account', async () => {
    await fail('f@promote.test', 'k-founder', 'ip-f', 'bad_password', 'admin');
    await fail('e@promote.test', 'k-emp', 'ip-f', 'bad_password', 'admin');
    expect(await svc(`select email, kind, reason, user_agent from login_failures where ip_hash = 'ip-f' order by id`)).toEqual([
      { email: 'f@promote.test', kind: 'admin', reason: 'bad_password', user_agent: 'test-agent' },
      { email: 'e@promote.test', kind: 'employee', reason: 'bad_password', user_agent: 'test-agent' },
    ]);
  });
  it('50 failures from one IP in an hour block it for 24 hours, reported exactly once', async () => {
    const results = await Promise.all(Array.from({ length: 55 }, (_, i) => fail(`x${i}@example.com`, `k-ip-${i}`, 'ip-attack')));
    expect(results.filter((r) => r.ip_blocked_now)).toHaveLength(1);
    expect(results.findIndex((r) => r.ip_blocked_now)).toBe(49);
    expect((await gate('k-anything', 'ip-attack')).ip).toBe(1440);
    expect((await gate('k-anything', 'ip-other')).ip).toBe(0);
  });
  it('parallel wrong tries cannot slip past the account limit', async () => {
    const r = await Promise.all(Array.from({ length: 12 }, () => fail('par@example.com', 'k-par', 'ip-par')));
    expect(r.filter((x) => x.locked_minutes > 0).map((x) => x.locked_minutes)).toEqual([15, 30]); // the 5th and the 10th
  });

  describe('emailed login codes', () => {
    const NEWC = '00000000-0000-0000-0000-0000000000c1';
    beforeAll(() => db.query(`insert into auth.users (id, email) values ('${NEWC}', 'code@example.com')`));
    const open = () => db.query(`insert into logins (user_id) values ($1)`, [NEWC]);
    const newCode = (hash = 'h1', ip = 'ip-c') => one(`select login_code_new($1, $2, $3) as r`, [NEWC, hash, ip]).then((x) => x.r);
    const take = () => svc(`select * from login_code_take($1)`, [NEWC]);
    const use = (id) => one(`select login_code_use($1) as ok`, [id]).then((x) => x.ok);
    const clear = () => db.query(`delete from login_codes where user_id = $1`, [NEWC]);

    it('needs the password step first', async () => {
      expect(await newCode()).toEqual({ ok: false, reason: 'no_login' });
    });
    it('a code dies after 5 wrong tries; a new one must be requested', async () => {
      await open();
      expect(await newCode('h-a')).toEqual({ ok: true });
      for (let i = 0; i < 5; i++) expect(await take()).toEqual([{ id: expect.any(Number), code_hash: 'h-a' }]);
      expect(await take()).toEqual([]);
    });
    it('a new code replaces the old one, is single use, and expires after 10 minutes', async () => {
      await clear();
      await newCode('h-old');
      expect(await newCode('h-new')).toEqual({ ok: true });
      const [{ id, code_hash }] = await take();
      expect(code_hash).toBe('h-new');
      expect(await use(id)).toBe(true);
      expect(await use(id)).toBe(false);
      expect(await take()).toEqual([]);
      await clear();
      await newCode('h-c');
      expect((await one(`select round(extract(epoch from expires_at - created_at))::int as s from login_codes where user_id = $1`, [NEWC])).s).toBe(600);
      await db.query(`update login_codes set expires_at = now() - interval '1 second' where user_id = $1`, [NEWC]);
      expect(await take()).toEqual([]);
    });
    it('at most 3 code requests per email in 15 minutes', async () => {
      await clear();
      for (let i = 0; i < 3; i++) expect((await newCode(`h${i}`)).ok).toBe(true);
      expect(await newCode('h4')).toEqual({ ok: false, reason: 'code_limit', minutes: 15 });
    });
    it('at most 10 code requests per IP in an hour', async () => {
      await clear();
      await db.query(`insert into login_codes (user_id, code_hash, ip_hash, expires_at, created_at) select $1, 'x', 'ip-many', now(), now() - interval '20 minutes' from generate_series(1, 10)`, [ids.customer]);
      expect(await newCode('h5', 'ip-many')).toEqual({ ok: false, reason: 'code_limit', minutes: 40 });
    });
    it('parallel tries on one code cannot exceed 5', async () => {
      await clear();
      expect((await newCode('h-par', 'ip-par2')).ok).toBe(true);
      const tries = await Promise.all(Array.from({ length: 9 }, () => take()));
      expect(tries.filter((t) => t.length)).toHaveLength(5);
    });
    it('nobody but the server can touch codes, locks or the log', async () => {
      for (const t of ['login_codes', 'login_locks', 'login_failures', 'login_ip_blocks']) {
        expect(await fails(as('founder', `select * from ${t}`))).toMatch(/permission denied/);
      }
      expect(await fails(as('customer', `select login_code_new($1, 'h', 'ip')`, [NEWC]))).toMatch(/permission denied/);
      expect(await fails(as('anon', `select login_gate('k', 'ip')`))).toMatch(/permission denied/);
    });
  });

  describe("the founder's Security page", () => {
    it('only the founder can open it', async () => {
      const o = (await as('founder', 'select security_overview() as o')).rows[0].o;
      expect(o.failures.length).toBeGreaterThan(0);
      expect(o.locks.map((l) => l.email)).toContain('cust@example.com');
      expect(o.blocks.map((b) => b.ip)).toContain('ip-attack');
      for (const who of ['cofounder', 'employee', 'customer']) expect(await fails(as(who, 'select security_overview()'))).toMatch(/not_allowed/);
    });
    it('unlock and unblock work and are written to History', async () => {
      expect((await as('founder', `select security_unlock('k-real') as ok`)).rows[0].ok).toBe(true);
      expect((await as('founder', `select security_unblock('ip-attack') as ok`)).rows[0].ok).toBe(true);
      expect(await gate('k-real', 'ip-attack')).toEqual({ ip: 0, lock: 0 });
      expect(await svc(`select actor, action, entity, detail from audit_log where entity in ('login_locks', 'login_ip_blocks') order by id`)).toEqual([
        { actor: ids.founder, action: 'unlock', entity: 'login_locks', detail: { email: 'cust@example.com' } },
        { actor: ids.founder, action: 'unblock', entity: 'login_ip_blocks', detail: null },
      ]);
      expect(await fails(as('cofounder', `select security_unlock('k-par')`))).toMatch(/not_allowed/);
    });
    it('the SQL Editor helper unlocks an email, and the site cannot call it', async () => {
      for (let i = 0; i < 5; i++) await fail('f@promote.test', 'k-founder2', 'ip-z', 'bad_password', 'admin');
      expect((await gate('k-founder2', 'ip-z')).lock).toBe(15);
      await db.query(`select security_unlock_email('F@promote.test')`);
      expect((await gate('k-founder2', 'ip-z')).lock).toBe(0);
      expect(await fails(as('founder', `select security_unlock_email('f@promote.test')`))).toMatch(/permission denied/);
    });
  });

  it('the daily tidy-up deletes log rows older than 90 days', async () => {
    await db.query(`update login_failures set at = now() - interval '91 days' where ip_hash = 'ip-f'`);
    const before = (await one(`select count(*)::int as n from login_failures`)).n;
    expect((await one(`select prune_login_log() as n`)).n).toBe(2);
    expect((await one(`select count(*)::int as n from login_failures`)).n).toBe(before - 2);
  });
});
