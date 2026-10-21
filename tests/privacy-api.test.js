// Privacy endpoints (DECISIONS D68–D74) with Supabase, Turnstile and Resend replaced by fakes.
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as review } from '../src/pages/api/review';
import { POST as consent } from '../src/pages/api/consent';
import { POST as deleteAccount } from '../src/pages/api/account/delete';
import { POST as request } from '../src/pages/api/privacy/request';
import { POST as confirm } from '../src/pages/api/privacy/confirm';

const sha = (t) => createHash('sha256').update(t).digest('hex');
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
let calls, human, rpc, user, ok;

beforeEach(() => {
  calls = []; human = true; rpc = {}; user = { id: 'u-1', email: 'leela@example.com', app_metadata: { provider: 'email' } }; ok = true;
  vi.stubGlobal('fetch', async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = init.body && typeof init.body === 'string' ? JSON.parse(init.body) : null;
    calls.push({ url, body });
    if (url.includes('turnstile')) return reply({ success: human });
    if (url.includes('/auth/v1/user')) return user ? reply(user) : reply({ message: 'bad token' }, 401);
    if (url.includes('/rpc/customer_ok')) return reply(ok);
    const name = url.split('/rpc/')[1];
    if (name) return rpc[name] ?? reply(null);
    if (url.includes('api.resend.com')) return reply({ id: 'x' });
    throw new Error(`unexpected fetch ${url}`);
  });
});

const post = (handler, path, { form, json, token } = {}) => {
  let body = json ? JSON.stringify(json) : undefined;
  if (form) { body = new FormData(); for (const [k, v] of Object.entries(form)) body.append(k, v); }
  const headers = { 'cf-connecting-ip': '203.0.113.9', ...(token ? { authorization: `Bearer ${token}` } : {}) };
  return handler({ request: new Request(`https://protonics.test${path}`, { method: 'POST', body, headers }), url: new URL(`https://protonics.test${path}`), locals: {} })
    .then(async (res) => ({ status: res.status, out: await res.json() }));
};
const called = (name) => calls.find((c) => c.url.includes(`/rpc/${name}`));
const emails = () => calls.filter((c) => c.url.includes('resend')).map((c) => c.body);

describe('review endpoint', () => {
  const fields = { name: 'Asha', email: 'a@b.in', rating: '5', body: 'Great', 'cf-turnstile-response': 't' };
  it('refuses an unticked box before the captcha or database', async () => {
    expect(await post(review, '/api/review', { form: fields })).toEqual({ status: 422, out: { errors: { consent: 'Please tick to agree to the Privacy Policy.' } } });
    expect(calls).toHaveLength(0);
  });
  it('passes the consent to the database function', async () => {
    rpc.submit_review = reply('r-1');
    expect((await post(review, '/api/review', { form: { ...fields, consent: 'on' } })).status).toBe(200);
    expect(called('submit_review').body.p.consent).toBe(true);
  });
});

describe('account consent (sign-up and Google)', () => {
  it('needs the tick and a finished login', async () => {
    expect((await post(consent, '/api/consent', { json: {}, token: 'tok' })).status).toBe(422);
    expect((await post(consent, '/api/consent', { json: { agree: true, adult: true } })).status).toBe(401);
    ok = false;
    expect((await post(consent, '/api/consent', { json: { agree: true, adult: true }, token: 'tok' })).status).toBe(401);
    expect(called('record_consent')).toBeUndefined();
  });
  it('needs "I am 18 or older" too (Terms §3)', async () => {
    expect(await post(consent, '/api/consent', { json: { agree: true }, token: 'tok' }))
      .toEqual({ status: 422, out: { errors: { adult: 'You need to be 18 or older to have an account.' } } });
    expect(called('record_consent')).toBeUndefined();
  });
  it('records it for the signed-in account, with a hashed IP', async () => {
    expect(await post(consent, '/api/consent', { json: { agree: true, adult: true, form: 'signup' }, token: 'tok' })).toEqual({ status: 200, out: { ok: true } });
    const b = called('record_consent').body;
    expect(b).toMatchObject({ p_user: 'u-1', p_email: 'leela@example.com', p_form: 'signup', p_adult: true });
    expect(b.p_ip_hash).toMatch(/^[0-9a-f]{64}$/);
  });
  it('a Google account is recorded as Google sign-up, whatever the browser says', async () => {
    user.app_metadata.provider = 'google';
    await post(consent, '/api/consent', { json: { agree: true, adult: true, form: 'signup' }, token: 'tok' });
    expect(called('record_consent').body.p_form).toBe('google');
  });
});

describe('withdraw consent and delete my account', () => {
  it('needs a finished login', async () => {
    ok = false;
    expect((await post(deleteAccount, '/api/account/delete', { token: 'tok' })).status).toBe(401);
    expect(called('privacy_delete_account')).toBeUndefined();
  });
  it('erases the signed-in account in one database call', async () => {
    rpc.privacy_delete_account = reply({ login_deleted: true });
    expect(await post(deleteAccount, '/api/account/delete', { token: 'tok' })).toEqual({ status: 200, out: { ok: true } });
    expect(called('privacy_delete_account').body.p_user).toBe('u-1');
  });
  it('refuses staff accounts', async () => {
    rpc.privacy_delete_account = reply({ message: 'staff_account' }, 400);
    expect((await post(deleteAccount, '/api/account/delete', { token: 'tok' })).status).toBe(403);
  });
});

describe('emailed data requests', () => {
  const form = { email: 'Guest@Example.com', kind: 'delete', 'cf-turnstile-response': 't' };
  it('stores only a hash of the link, and emails the link itself', async () => {
    expect(await post(request, '/api/privacy/request', { form })).toEqual({ status: 200, out: { ok: true } });
    const saved = called('privacy_request_new').body;
    expect(saved).toMatchObject({ p_email: 'guest@example.com', p_kind: 'delete' });
    const [mail] = emails();
    expect(mail.to).toBe('guest@example.com');
    const token = mail.text.match(/https:\/\/protonics\.test\/privacy\/confirm#t=([0-9a-f]{64})/)[1];
    expect(saved.p_token_hash).toBe(sha(token));
    expect(JSON.stringify(saved)).not.toContain(token);
    expect(mail.text).toMatch(/within 24 hours/);
  });
  it('needs the captcha and valid fields', async () => {
    expect((await post(request, '/api/privacy/request', { form: { ...form, kind: 'x' } })).status).toBe(422);
    human = false;
    expect((await post(request, '/api/privacy/request', { form })).status).toBe(400);
    expect(called('privacy_request_new')).toBeUndefined();
  });
  it('rate limits come from the database, and nothing is emailed', async () => {
    rpc.privacy_request_new = reply({ message: 'rate_limited' }, 400);
    expect((await post(request, '/api/privacy/request', { form })).status).toBe(429);
    expect(emails()).toEqual([]);
  });
  it('the confirm button sends the hash of the token; a used or expired link is refused', async () => {
    const token = 'a'.repeat(64);
    rpc.privacy_request_confirm = reply({ login_deleted: false });
    expect((await post(confirm, '/api/privacy/confirm', { json: { token } })).status).toBe(200);
    expect(called('privacy_request_confirm').body).toEqual({ p_token_hash: sha(token) });
    rpc.privacy_request_confirm = reply({ message: 'link_invalid' }, 400);
    expect((await post(confirm, '/api/privacy/confirm', { json: { token } })).status).toBe(410);
  });
  it('a malformed token never reaches the database', async () => {
    expect((await post(confirm, '/api/privacy/confirm', { json: { token: 'short' } })).status).toBe(410);
    expect(calls).toHaveLength(0);
  });
});

describe('security log (D80)', () => {
  it('records each API request with a hashed IP, never the address', async () => {
    const { logSecurity } = await import('../src/lib/db');
    const pending = [];
    logSecurity({ cfContext: { waitUntil: (p) => pending.push(p) } },
      new Request('https://protonics.test/api/enquiry', { method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.9', 'user-agent': 'UA' } }), '/api/enquiry', 429);
    await Promise.all(pending);
    const row = calls.find((c) => c.url.includes('/rest/v1/security_log')).body;
    expect(row).toMatchObject({ method: 'POST', path: '/api/enquiry', status: 429, user_agent: 'UA' });
    expect(row.ip_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain('203.0.113.9');
  });
});
