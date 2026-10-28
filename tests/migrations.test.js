// The Slice 3 migrations in the order Sai runs them, on a database that already holds old data (D93):
// 0011 and 0012 (expand) keep the old admin working; 0013 (contract) stops on duplicate customer emails, then remaps
// statuses without touching dates; both rollbacks bring the old state back.
import { describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';

const stub = readFileSync(new URL('./db.test.js', import.meta.url), 'utf8').match(/const SUPABASE_STUB = `([\s\S]*?)`;/)[1];
const dir = new URL('../supabase/migrations/', import.meta.url);
const sql = (f) => readFileSync(new URL(f, dir), 'utf8');
const rollback = (f) => readFileSync(new URL(`../supabase/rollbacks/${f}`, import.meta.url), 'utf8');

describe('Slice 3 migrations on old data (0011 expand, 0013 contract, rollbacks)', () => {
  it('runs in order, keeps old behaviour until 0013, remaps exactly, and rolls back', async () => {
    const db = new PGlite();
    await db.exec(stub);
    for (const f of readdirSync(dir).sort().filter((f) => f < '0011')) await db.exec(sql(f));

    // Old data, as the live admin makes it today: one customer per enquiry, so emails can repeat.
    await db.exec(`
      insert into customers (id, name, email) values
        ('c0000000-0000-0000-0000-000000000001', 'A', 'a@shop.test'), ('c0000000-0000-0000-0000-000000000002', 'A again', 'A@Shop.test');
      insert into projects (title, customer_id, status, started_on, design_approved_on, delivered_on, completed_on, rejected_on) values
        ('p-active', 'c0000000-0000-0000-0000-000000000001', 'active', '2026-01-01', null, null, null, null),
        ('p-design', 'c0000000-0000-0000-0000-000000000001', 'active', '2026-01-01', '2026-01-10', null, null, null),
        ('p-delivered', 'c0000000-0000-0000-0000-000000000001', 'delivered', '2026-01-01', '2026-01-10', '2026-02-01', null, null),
        ('p-done', 'c0000000-0000-0000-0000-000000000002', 'completed', '2025-06-01', '2025-06-10', '2025-07-01', '2025-08-01', null),
        ('p-rejected', 'c0000000-0000-0000-0000-000000000002', 'rejected', '2026-01-01', null, null, null, '2026-01-20'),
        ('p-cancelled', 'c0000000-0000-0000-0000-000000000002', 'cancelled', null, null, null, null, null),
        ('p-proposal', 'c0000000-0000-0000-0000-000000000002', 'proposal', null, null, null, null, null);`);
    const hasLegacy = async () => (await db.query(`select 1 from information_schema.columns where table_name = 'projects' and column_name = 'legacy_status'`)).rows.length > 0;
    const snapshot = async () => (await db.query(`select title, status, ${(await hasLegacy()) ? 'legacy_status' : 'null::text as legacy_status'}, started_on,
      design_approved_on, delivered_on, completed_on, rejected_on from projects order by title`)).rows;
    const before = await snapshot();

    // 0011 and 0012: the old admin's saves still work.
    await db.exec(sql('0011_enquiry_admin.sql'));
    await db.exec(sql('0012_leads_crm.sql'));
    await db.exec(`update projects set status = 'active' where title = 'p-proposal'; update projects set status = 'proposal' where title = 'p-proposal';`);
    await db.exec(`insert into customers (name, email) values ('A third time', 'a@shop.test')`);
    await db.exec(`delete from customers where name = 'A third time'`);
    expect(await snapshot()).toEqual(before);

    // 0013 refuses while an email is on two customers, and changes nothing.
    await expect(db.exec(sql('0013_enquiry_admin_contract.sql'))).rejects.toThrow(/1 email address\(es\) belong to more than one customer/);
    await db.exec('rollback').catch(() => {});
    expect(await snapshot()).toEqual(before);

    // After merging (docs/MERGE-CUSTOMERS.md): move the projects, delete the empty customer.
    await db.exec(`update projects set customer_id = 'c0000000-0000-0000-0000-000000000001' where customer_id = 'c0000000-0000-0000-0000-000000000002';
                   delete from customers where id = 'c0000000-0000-0000-0000-000000000002';`);
    await db.exec(sql('0013_enquiry_admin_contract.sql'));
    await db.exec(sql('0014_team.sql'));
    await db.exec(sql('0015_permission_grid.sql'));
    await db.exec(sql('0016_admin_fixes.sql'));
    await db.exec(sql('0017_customer_labels_private.sql'));
    await db.exec(sql('0018_no_definer_views.sql'));
    await db.exec(sql('0019_function_rights.sql'));
    await db.exec(sql('0020_server_only_tables.sql'));
    const after = await snapshot();
    expect(after.map((p) => [p.title, p.status, p.legacy_status])).toEqual([
      ['p-active', 'approved', 'active'], ['p-cancelled', 'refund_requested', 'cancelled'], ['p-delivered', 'trial', 'delivered'],
      ['p-design', 'design_approved', 'active'], ['p-done', 'successful', 'completed'], ['p-proposal', 'proposal', null],
      ['p-rejected', 'refund_requested', 'rejected']]);
    const dates = (rows) => rows.map(({ status, legacy_status, ...d }) => d);
    expect(dates(after)).toEqual(dates(before));   // no date was filled in or changed by the remap
    await expect(db.exec(`update projects set status = 'active' where title = 'p-active'`)).rejects.toThrow(/projects_status_check/);
    await expect(db.exec(`insert into customers (name, email) values ('Dup', 'A@SHOP.test')`)).rejects.toThrow(/customers_email/);

    // Rollbacks: 0013's, then 0011's, bring the old statuses and rules back.
    await db.exec(rollback('0020_server_only_tables_rollback.sql'));
    await db.exec(rollback('0019_function_rights_rollback.sql'));
    await db.exec(rollback('0018_no_definer_views_rollback.sql'));
    await db.exec(rollback('0017_customer_labels_private_rollback.sql'));
    await db.exec(rollback('0016_admin_fixes_rollback.sql'));
    await db.exec(rollback('0015_permission_grid_rollback.sql'));
    await db.exec(rollback('0014_team_rollback.sql'));
    await db.exec(rollback('0013_enquiry_admin_contract_rollback.sql'));
    expect((await snapshot()).map((p) => [p.title, p.status])).toEqual(before.map((p) => [p.title, p.status]));
    await db.exec(rollback('0012_leads_crm_rollback.sql'));
    await db.exec(rollback('0011_enquiry_admin_rollback.sql'));
    expect(await snapshot()).toEqual(before.map((p) => ({ ...p, legacy_status: null })));
    await db.exec(`update projects set status = 'completed' where title = 'p-active'`);   // the old admin works as before
    expect((await db.query(`select count(*)::int n from information_schema.columns where table_name = 'projects' and column_name = 'quoted_price'`)).rows[0].n).toBe(1);   // columns kept
  }, 60_000); // builds a database from every migration: slower than a unit test
});

describe('permission grid migration on old permissions (0015)', () => {
  it('Manage becomes Add, Edit and Delete; Money edit gains Approve; unknown boxes are dropped; nobody loses a right; rollback restores Manage', async () => {
    const db = new PGlite();
    await db.exec(stub);
    for (const f of readdirSync(dir).sort().filter((f) => f < '0015')) await db.exec(sql(f));
    await db.exec(`insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000a1', 'old@promote.test');
      insert into staff (user_id, role, name, perms) values ('00000000-0000-0000-0000-0000000000a1', 'employee', 'Old',
        '{employees:view,employees:manage,finance:view,finance:edit,catalog:publish,history:view}');`);
    const perms = async () => (await db.query(`select perms from staff where name = 'Old'`)).rows[0].perms.sort();
    await db.exec(sql('0015_permission_grid.sql'));
    expect(await perms()).toEqual(['employees:add', 'employees:delete', 'employees:edit', 'employees:view', 'finance:approve', 'finance:edit', 'finance:view', 'history:view']);
    await expect(db.exec(`update staff set perms = '{history:add}' where name = 'Old'`)).rejects.toThrow(/staff_perms_valid/);
    await db.exec(rollback('0015_permission_grid_rollback.sql'));
    expect(await perms()).toContain('employees:manage');
    await db.exec(`update staff set perms = '{history:add}' where name = 'Old'`);   // the old rules accept anything again
  });
});

describe('admin fixes migration on old data (0016)', () => {
  const upTo = async (last) => {
    const db = new PGlite();
    await db.exec(stub);
    for (const f of readdirSync(dir).sort().filter((f) => f <= last)) await db.exec(sql(f));
    return db;
  };
  it('keeps every right, converts phones and 20/30/50 terms, and rolls back', async () => {
    const db = await upTo('0015_permission_grid.sql');
    await db.exec(`insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000a2', 'old2@promote.test');
      insert into staff (user_id, role, name, perms) values ('00000000-0000-0000-0000-0000000000a2', 'employee', 'Old',
        '{enquiries:view,enquiries:edit,projects:add,projects:edit,clients:edit,work:edit,editor:edit,employees:edit}');
      insert into customers (id, name, phone) values ('c0000000-0000-0000-0000-0000000000c1', 'Old phone', '98400 11111');
      insert into projects (customer_id, title, terms) values ('c0000000-0000-0000-0000-0000000000c1', 'Old terms', '{"trial": true, "trialDays": 21, "balanceDays": 5}');`);
    await db.exec(sql('0016_admin_fixes.sql'));
    expect((await db.query(`select perms from staff where name = 'Old'`)).rows[0].perms.sort()).toEqual([
      'clients:approve', 'clients:edit', 'editor:add', 'editor:delete', 'editor:edit', 'employees:edit', 'employees:manage',
      'enquiries:approve', 'enquiries:edit', 'enquiries:manage', 'enquiries:view', 'projects:add', 'projects:approve', 'projects:edit', 'work:edit', 'work:manage']);
    expect((await db.query(`select phone from customers where name = 'Old phone'`)).rows[0].phone).toBe('+919840011111');
    expect((await db.query(`select terms from projects where title = 'Old terms'`)).rows[0].terms).toEqual({ service: true, trialDays: 21, balanceDays: 5 });
    await db.exec(rollback('0016_admin_fixes_rollback.sql'));
    expect((await db.query(`select terms from projects where title = 'Old terms'`)).rows[0].terms).toEqual({ trial: true, trialDays: 21, balanceDays: 5 });
    expect((await db.query(`select perms from staff where name = 'Old'`)).rows[0].perms).not.toContain('enquiries:manage');
  });
  it('stops, changing nothing, when a phone can’t be read as a number with a country code', async () => {
    const db = await upTo('0015_permission_grid.sql');
    await db.exec(`insert into customers (name, phone) values ('Short', '1234567')`);
    await db.exec('begin');
    await expect(db.exec(sql('0016_admin_fixes.sql'))).rejects.toThrow(/1 phone number/);
    await db.exec('rollback').catch(() => {});
    expect((await db.query(`select count(*)::int n from information_schema.columns where table_name = 'offerings' and column_name = 'enabled'`)).rows[0].n).toBe(0);
  });
});
