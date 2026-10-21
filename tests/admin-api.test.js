// Admin API endpoints (security pass, items 3 and 4). Whether someone is active staff is decided by the database
// (has_perm, is_staff); a customer or a deactivated employee gets "no" from it, exactly like a stranger.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as addStaff } from '../src/pages/api/admin/staff';
import { POST as preview } from '../src/pages/api/admin/preview';

const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
let calls, allowed;

beforeEach(() => {
  calls = []; allowed = false;
  vi.stubGlobal('fetch', async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    if (url.includes('/rpc/has_perm') || url.includes('/rpc/is_staff')) return reply(allowed);
    if (url.includes('/auth/v1/admin/users')) return reply({ user: { id: 'new' } });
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
