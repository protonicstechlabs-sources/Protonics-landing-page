// The lead import endpoint with Supabase and DNS replaced by fakes (Admin v2 addendum, D103).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '../src/pages/api/admin/leads';

let calls, rpcError;
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
beforeEach(() => {
  calls = []; rpcError = null;
  vi.stubGlobal('fetch', async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    calls.push({ url, body, auth: new Headers(init.headers).get('authorization') });
    if (url.includes('cloudflare-dns.com')) {
      const name = new URL(url).searchParams.get('name');
      return reply(name.startsWith('dead') ? { Status: 3 } : { Status: 0, Answer: [{ type: 15, data: `10 mx.${name}.` }] });
    }
    if (url.includes('/rpc/add_leads')) {
      if (rpcError) return reply({ message: rpcError }, 400);
      const rows = body.p_rows.map((r) => ({ status: r.email === 'dup@client.test' ? 'duplicate' : 'ok' }));
      return reply({ added: body.p_dry_run ? 0 : rows.filter((r) => r.status === 'ok').length, rows });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
});

const post = async (payload, token = 'staff-token') => {
  const res = await POST({ request: new Request('https://protonics.co.in/api/admin/leads', {
    method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(payload) }) });
  return { status: res.status, out: await res.json() };
};
const rows = [
  { row: 2, name: 'Priya', phone: '98400 11111' },
  { row: 3, name: 'Arun', email: 'arun@gmail.com' },
  { row: 4, name: 'Dead domain', email: 'x@dead-shop.example' },
  { row: 5, name: 'Throwaway', email: 'x@mailinator.com' },
  { row: 6, name: 'Already a client', email: 'dup@client.test' },
];

describe('lead import endpoint (Admin v2 addendum)', () => {
  it('checks every email again, sends only good rows to the database as the signed-in staff member, and answers per row', async () => {
    const { status, out } = await post({ rows, source: 'import', detail: 'leads.csv' });
    expect(status).toBe(200);
    expect(out).toEqual({ added: 2, rows: [
      { row: 2, status: 'ok' }, { row: 3, status: 'ok' }, { row: 4, status: 'bad_email' }, { row: 5, status: 'bad_email' }, { row: 6, status: 'duplicate' }] });
    const rpc = calls.find((c) => c.url.includes('add_leads'));
    expect(rpc.auth).toBe('Bearer staff-token');                       // the database checks this person's permission
    expect(rpc.body.p_rows.map((r) => r.name)).toEqual(['Priya', 'Arun', 'Already a client']);
    expect(rpc.body).toMatchObject({ p_source: 'import', p_detail: 'leads.csv', p_dry_run: false });
  });
  it('never looks up big providers, and only a limited number of other domains per request', async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ row: i + 2, name: `L${i}`, email: `l${i}@shop${i}.example` }));
    await post({ rows: [...many, { row: 99, name: 'G', email: 'g@gmail.com' }], source: 'import', dry_run: true });
    const lookups = calls.filter((c) => c.url.includes('cloudflare-dns.com')).map((c) => new URL(c.url).searchParams.get('name'));
    expect(new Set(lookups).size).toBe(12);
    expect(lookups).not.toContain('gmail.com');
  });
  it('a dry run passes through to the database as a dry run', async () => {
    const { out } = await post({ rows: rows.slice(0, 2), source: 'import', dry_run: true });
    expect(out.added).toBe(0);
    expect(calls.find((c) => c.url.includes('add_leads')).body.p_dry_run).toBe(true);
  });
  it('refuses without a sign-in, bad shapes, too many rows, and people without permission', async () => {
    expect((await post({ rows, source: 'import' }, '')).status).toBe(401);
    expect((await post({ rows: [{ row: 2, name: 'x'.repeat(121) }], source: 'import' })).status).toBe(422);
    expect((await post({ rows, source: 'website' })).status).toBe(422);
    const big = Array.from({ length: 2001 }, (_, i) => ({ row: i + 2, name: `L${i}`, phone: '98400 11111' }));
    expect((await post({ rows: big, source: 'import' })).status).toBe(422);
    rpcError = 'not_allowed';
    expect(await post({ rows: rows.slice(0, 1), source: 'manual' })).toEqual({ status: 403, out: { error: 'You don’t have permission to add leads.' } });
  });
});
