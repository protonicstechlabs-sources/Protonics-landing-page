// Admin API endpoints (security pass, items 3 and 4). Whether someone is active staff is decided by the database
// (has_perm, is_staff); a customer or a deactivated employee gets "no" from it, exactly like a stranger.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DELETE as removeStaff, POST as addStaff } from '../src/pages/api/admin/staff';
import { POST as preview } from '../src/pages/api/admin/preview';

const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
let calls, allowed, reqs, marked, loginGone;

beforeEach(() => {
  calls = []; reqs = []; allowed = false; marked = 'ok'; loginGone = 'ok';
  vi.stubGlobal('fetch', async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init.method ?? (input instanceof Request ? input.method : 'GET');
    calls.push(url);
    reqs.push({ url, method, body: typeof init.body === 'string' ? init.body : null, auth: new Headers(init.headers).get('authorization') });
    if (url.includes('/rpc/has_perm') || url.includes('/rpc/is_staff')) return reply(allowed);
    if (url.includes('/auth/v1/user')) return reply({ id: SELF, aud: 'authenticated' });
    if (url.includes('/auth/v1/admin/users') && method === 'DELETE') return loginGone === 'ok' ? reply({}) : reply({ msg: 'boom' }, 500);
    if (url.includes('/auth/v1/admin/users')) return reply({ user: { id: 'new' } });
    if (url.includes('/rest/v1/staff') && method === 'PATCH') {
      return marked === 'ok' ? reply([{ user_id: EMP }]) : marked === 'none' ? reply([]) : reply({ message: 'former_employee' }, 400);
    }
    if (url.includes('/rest/v1/staff')) return reply([], 201);
    throw new Error(`unexpected fetch ${url}`);
  });
});

const call = (handler, token, body = {}) => {
  const cookies = { set: vi.fn() };
  const request = new Request('https://protonics.test/api/admin/x', { method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } });
  return handler({ request, cookies }).then(async (res) => ({ status: res.status, out: await res.json(), cookies }));
};

describe('adding an employee', () => {
  it('is refused when signed out, as a customer, or as a deactivated employee, before any login is created', async () => {
    for (const token of [undefined, 'customer-token', 'deactivated-token']) {
      expect((await call(addStaff, token, { email: 'new@example.com', password: 'long enough', name: 'New' })).status).toBe(403);
    }
    expect(calls.some((u) => u.includes('/auth/v1/admin/users'))).toBe(false);
  });
  it('uses the same password rule as sign-up for the temporary password', async () => {
    allowed = true;
    const r = await call(addStaff, 'founder-token', { email: 'new@example.com', password: 'ä'.repeat(40), name: 'New' });
    expect([r.status, r.out.error]).toEqual([422, 'Use at most 72 characters.']);
    expect(calls.some((u) => u.includes('/auth/v1/admin/users'))).toBe(false);
  });
});

describe('adding an employee with a scope (Addendum 2)', () => {
  it('saves "only assigned" for Projects and Clients, and anything unknown as "all"', async () => {
    allowed = true;
    const r = await call(addStaff, 'founder-token', { email: 'new@example.com', password: 'a long enough password', name: 'New', perms: ['projects:view'],
      scopes: { projects: 'mine', clients: 'everything', finance: 'mine' } });
    expect(r.status).toBe(200);
    expect(JSON.parse(reqs.find((x) => x.url.includes('/rpc/has_perm')).body)).toEqual({ area: 'employees', action: 'add' });
    const insert = reqs.find((x) => x.url.includes('/rest/v1/staff') && x.method === 'POST');
    expect(JSON.parse(insert.body)).toMatchObject({ perms: ['projects:view'], scopes: { projects: 'mine', clients: 'all' } });
    expect(JSON.parse(insert.body).scopes).not.toHaveProperty('finance');
  });
});

describe('homepage draft preview', () => {
  it('is refused without an active staff session, and sets no cookie', async () => {
    for (const token of [undefined, 'customer-token']) {
      const r = await call(preview, token);
      expect(r.status).toBe(401);
      expect(r.cookies.set).not.toHaveBeenCalled();
    }
  });
  it('for staff, sets a short, HttpOnly, Secure, SameSite=Strict cookie', async () => {
    allowed = true;
    const r = await call(preview, 'staff-token');
    expect(r.status).toBe(200);
    expect(r.cookies.set).toHaveBeenCalledWith('pv', expect.stringMatching(/^\d+\.[0-9a-f]{64}$/),
      { path: '/', httpOnly: true, secure: true, sameSite: 'strict', maxAge: 600 });
  });
});

const EMP = '11111111-2222-4333-8444-555555555555', SELF = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const del = (token, body) => removeStaff({ request: new Request('https://protonics.test/api/admin/staff', { method: 'DELETE', body: JSON.stringify(body),
  headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } }) })
  .then(async (res) => ({ status: res.status, out: await res.json() }));

describe('deleting an employee (Addendum 2): the login goes, their past work stays as a former employee', () => {
  it('is refused without employees:delete, before anything changes', async () => {
    for (const token of [undefined, 'customer-token', 'employee-without-manage']) expect((await del(token, { user_id: EMP })).status).toBe(403);
    expect(reqs.some((r) => r.method === 'PATCH' || r.method === 'DELETE')).toBe(false);
    expect(JSON.parse(reqs.find((r) => r.url.includes('/rpc/has_perm')).body)).toEqual({ area: 'employees', action: 'delete' });
  });
  it('refuses a bad id and refuses deleting yourself', async () => {
    allowed = true;
    expect((await del('founder-token', { user_id: 'nope' })).status).toBe(422);
    expect(await del('founder-token', { user_id: SELF })).toEqual({ status: 422, out: { error: 'You can’t delete yourself.' } });
    expect(reqs.some((r) => r.method === 'PATCH' || r.method === 'DELETE')).toBe(false);
  });
  it('marks the employee deleted as the signed-in person (so History records who), then removes the login', async () => {
    allowed = true;
    expect(await del('founder-token', { user_id: EMP })).toEqual({ status: 200, out: { ok: true } });
    const patch = reqs.find((r) => r.method === 'PATCH');
    expect(patch.auth).toBe('Bearer founder-token');
    expect(patch.url).toContain(`user_id=eq.${EMP}`);
    expect(patch.url).toContain('role=eq.employee');                    // founders and co-founders are never deleted here
    expect(Object.keys(JSON.parse(patch.body))).toEqual(['deleted_at']);
    const gone = reqs.findIndex((r) => r.method === 'DELETE' && r.url.includes(`/auth/v1/admin/users/${EMP}`));
    expect(gone).toBeGreaterThan(reqs.indexOf(patch));
  });
  it('does nothing when the row isn’t an employee it may change', async () => {
    allowed = true; marked = 'none';
    expect((await del('founder-token', { user_id: EMP })).status).toBe(404);
    expect(reqs.some((r) => r.method === 'DELETE' && r.url.includes('/auth/v1/admin/'))).toBe(false);
  });
  it('a retry after the login removal failed finishes the job', async () => {
    allowed = true; loginGone = 'fail';
    expect((await del('founder-token', { user_id: EMP })).status).toBe(502);
    marked = 'already'; loginGone = 'ok';
    expect(await del('founder-token', { user_id: EMP })).toEqual({ status: 200, out: { ok: true } });
  });
});
