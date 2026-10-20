// The login endpoints (DECISIONS D60–D66) with Supabase, Turnstile and Resend replaced by fakes: checks the order of
// the checks, the generic answers, the urgent email, and that codes and IPs are only ever sent as hashes.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as password } from '../src/pages/api/auth/password';
import { POST as code } from '../src/pages/api/auth/code';

const USER = { id: '00000000-0000-0000-0000-000000000004', email: 'cust@example.com' };
let calls, state;
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const rpcs = () => calls.filter((c) => c.url.includes('/rpc/')).map((c) => c.url.split('/rpc/')[1]);
const rpc = (name) => calls.filter((c) => c.url.includes(`/rpc/${name}`)).map((c) => c.body);
const emails = () => calls.filter((c) => c.url.includes('api.resend.com')).map((c) => c.body);

beforeEach(() => {
  calls = [];
  state = { human: true, gate: { ip: 0, lock: 0 }, failed: { locked_minutes: 0, ip_blocked_now: false }, real: true, password: 'right-password',
    codeNew: { ok: true }, stored: null, take: true, used: true };
  vi.stubGlobal('fetch', async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const headers = new Headers(init.headers);
    calls.push({ url, body, auth: headers.get('authorization') });
    if (url.includes('turnstile')) return reply({ success: state.human });
    if (url.includes('/rpc/login_gate')) return reply(state.gate);
    if (url.includes('/rpc/login_failed')) return reply(state.failed);
    if (url.includes('/rpc/login_succeeded')) return reply(null);
    if (url.includes('/rpc/founder_emails')) return reply(['f@promote.test', 'c@promote.test']);
    if (url.includes('/rpc/login_code_new')) { state.stored = body.p_hash; return reply(state.codeNew); }
    if (url.includes('/rpc/login_code_take')) return reply(state.take && state.stored ? [{ id: 7, code_hash: state.stored }] : []);
    if (url.includes('/rpc/login_code_use')) return reply(state.used);
    if (url.includes('/auth/v1/token?grant_type=password')) {
      return state.real && body.password === state.password
        ? reply({ access_token: 'pw-token', refresh_token: 'pw-refresh', expires_in: 3600, token_type: 'bearer', user: { id: USER.id } })
        : reply({ code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials' }, 400);
    }
    if (url.endsWith('/auth/v1/user')) return headers.get('authorization') === 'Bearer pw-token' ? reply(USER) : reply({ msg: 'invalid JWT' }, 401);
    if (url.includes('/auth/v1/admin/generate_link')) return reply({ hashed_token: 'hashed-link', verification_type: 'magiclink' });
    if (url.includes('/auth/v1/verify')) return body.token_hash === 'hashed-link' ? reply({ access_token: 'code-token', refresh_token: 'code-refresh', expires_in: 3600, token_type: 'bearer' }) : reply({}, 403);
    if (url.includes('api.resend.com')) return reply({ id: 'x' });
    throw new Error(`unexpected fetch ${url}`);
  });
});

async function signIn(fields = {}) {
  const form = new FormData();
  for (const [k, v] of Object.entries({ email: 'cust@example.com', password: 'right-password', form: 'customer', 'cf-turnstile-response': 't', ...fields })) form.append(k, v);
  const pending = [];
  const res = await password({ request: new Request('https://protonics.co.in/api/auth/password', { method: 'POST', body: form, headers: { 'cf-connecting-ip': '203.0.113.9', 'user-agent': 'UA' } }),
    locals: { cfContext: { waitUntil: (p) => pending.push(p) } } });
  await Promise.all(pending);
  return { status: res.status, out: await res.json() };
}
async function codeCall(payload, token = 'pw-token') {
  const res = await code({ request: new Request('https://protonics.co.in/api/auth/code', { method: 'POST', body: JSON.stringify(payload),
    headers: { authorization: `Bearer ${token}`, 'cf-connecting-ip': '203.0.113.9', 'content-type': 'application/json' } }) });
  return { status: res.status, out: await res.json() };
}

describe('password step', () => {
  it('a right password returns the session and clears the email’s failure count', async () => {
    const r = await signIn();
    expect(r).toEqual({ status: 200, out: { session: { access_token: 'pw-token', refresh_token: 'pw-refresh', expires_in: 3600, token_type: 'bearer' } } });
    expect(rpcs()).toEqual(['login_gate', 'login_succeeded']);
  });
  it('a wrong password is logged and gets the generic answer', async () => {
    const r = await signIn({ password: 'nope' });
    expect(r).toEqual({ status: 401, out: { error: 'That email and password don’t match. Please try again.' } });
    expect(rpc('login_failed')[0]).toMatchObject({ p_email: 'cust@example.com', p_form: 'customer', p_reason: 'bad_password', p_ua: 'UA' });
  });
  it('an unknown email gets exactly the same answer as a real one', async () => {
    const real = await signIn({ password: 'nope' });
    state.real = false;
    const unknown = await signIn({ email: 'nobody@example.com', password: 'right-password' });
    expect(unknown).toEqual(real);
  });
  it('the try that locks the email says so; the next one is refused before Supabase is asked', async () => {
    state.failed = { locked_minutes: 15, ip_blocked_now: false };
    expect(await signIn({ password: 'nope' })).toEqual({ status: 429, out: { error: 'Too many attempts. Try again in 15 minutes.' } });
    calls = [];
    state.gate = { ip: 0, lock: 14 };
    expect(await signIn()).toEqual({ status: 429, out: { error: 'Too many attempts. Try again in 14 minutes.' } }); // even the right password
    expect(calls.some((c) => c.url.includes('/auth/v1/token'))).toBe(false);
    expect(rpc('login_failed')[0].p_reason).toBe('locked');
  });
  it('a blocked network is refused for every email, before Turnstile and Supabase', async () => {
    state.gate = { ip: 1440, lock: 0 };
    expect(await signIn({ email: 'other@example.com' })).toEqual({ status: 429, out: { error: 'Too many attempts. Try again in 1440 minutes.' } });
    expect(calls.some((c) => c.url.includes('turnstile') || c.url.includes('/auth/v1/'))).toBe(false);
    expect(rpc('login_failed')[0].p_reason).toBe('ip_blocked');
  });
  it('Turnstile is still required, and checked before Supabase', async () => {
    state.human = false;
    expect((await signIn()).status).toBe(400);
    expect(calls.some((c) => c.url.includes('/auth/v1/'))).toBe(false);
    expect(rpc('login_failed')[0].p_reason).toBe('human_check');
  });
  it('the failure that blocks a network sends the founders one urgent email, with no raw IP', async () => {
    state.failed = { locked_minutes: 0, ip_blocked_now: true };
    await signIn({ password: 'nope' });
    const mail = emails();
    expect(mail).toHaveLength(1);
    expect(mail[0].to).toEqual(['f@promote.test', 'c@promote.test']);
    expect(mail[0].subject).toMatch(/^URGENT/);
    expect(mail[0].text).not.toContain('203.0.113.9');
  });
  it('the IP address and the email key are only ever sent as hashes', async () => {
    await signIn({ password: 'nope' });
    const sent = JSON.stringify(calls.filter((c) => c.url.includes('/rpc/')).map((c) => c.body));
    expect(sent).not.toContain('203.0.113.9');
    expect(rpc('login_gate')[0].p_ip).toMatch(/^[0-9a-f]{64}$/);
    expect(rpc('login_gate')[0].p_key).toMatch(/^[0-9a-f]{64}$/);
    expect(sent).not.toContain('nope');
  });
  it('admin and employee logins are logged as the admin form', async () => {
    await signIn({ form: 'admin', password: 'nope' });
    expect(rpc('login_failed')[0].p_form).toBe('admin');
  });
});

describe('emailed code', () => {
  const codeIn = (mail) => mail.text.match(/\b(\d{6})\b/)[1];

  it('needs the password-step session', async () => {
    expect((await codeCall({ action: 'send' }, 'stolen')).status).toBe(401);
  });
  it('sends a 6-digit code by email; the database only ever sees its hash', async () => {
    expect(await codeCall({ action: 'send' })).toEqual({ status: 200, out: { ok: true } });
    const c = codeIn(emails()[0]);
    expect(emails()[0].to).toBe('cust@example.com');
    expect(rpc('login_code_new')[0]).toMatchObject({ p_user: USER.id });
    expect(state.stored).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(rpc('login_code_new'))).not.toContain(c);
  });
  it('too many code requests get the generic answer and are logged', async () => {
    state.codeNew = { ok: false, reason: 'code_limit', minutes: 12 };
    expect(await codeCall({ action: 'send' })).toEqual({ status: 429, out: { error: 'Too many attempts. Try again in 12 minutes.' } });
    expect(rpc('login_failed')[0].p_reason).toBe('code_limit');
    expect(emails()).toHaveLength(0);
  });
  it('the right code, once, returns a code-verified session (no email sent by Supabase)', async () => {
    await codeCall({ action: 'send' });
    const c = codeIn(emails()[0]);
    const r = await codeCall({ action: 'verify', code: c });
    expect(r).toEqual({ status: 200, out: { session: { access_token: 'code-token', refresh_token: 'code-refresh', expires_in: 3600, token_type: 'bearer' } } });
    expect(rpcs().slice(-3)).toEqual(['login_code_take', 'login_code_use', 'login_succeeded']);
    expect(calls.find((c2) => c2.url.includes('generate_link')).body).toEqual({ type: 'magiclink', email: 'cust@example.com' });
  });
  it('a wrong code uses up a try, is logged, and can lock the email', async () => {
    await codeCall({ action: 'send' });
    expect((await codeCall({ action: 'verify', code: '000000' === codeIn(emails()[0]) ? '111111' : '000000' })).status).toBe(400);
    expect(rpc('login_failed')[0].p_reason).toBe('bad_code');
    state.failed = { locked_minutes: 15 };
    expect(await codeCall({ action: 'verify', code: 'abc' })).toEqual({ status: 429, out: { error: 'Too many attempts. Try again in 15 minutes.' } });
  });
  it('an expired, used up or already-used code is refused', async () => {
    await codeCall({ action: 'send' });
    const c = codeIn(emails()[0]);
    state.take = false;
    expect((await codeCall({ action: 'verify', code: c })).out.error).toMatch(/expired/);
    state.take = true; state.used = false; // another request used it a moment earlier
    expect((await codeCall({ action: 'verify', code: c })).out.error).toMatch(/expired/);
    expect(calls.some((x) => x.url.includes('generate_link'))).toBe(false);
  });
  it('a locked email cannot even try a code', async () => {
    state.gate = { ip: 0, lock: 9 };
    expect(await codeCall({ action: 'verify', code: '123456' })).toEqual({ status: 429, out: { error: 'Too many attempts. Try again in 9 minutes.' } });
    expect(rpcs()).not.toContain('login_code_take');
  });
});
