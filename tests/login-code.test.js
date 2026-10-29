// Sign-in and reset by 6-digit code (DECISIONS D133), with Supabase replaced by a fake.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '../src/pages/api/auth/reset';
import { cleanCode, codeError } from '../src/lib/login-code';

const reply = (body, status = 200, headers = {}) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const SESSION = { access_token: 'a.b.c', token_type: 'bearer', expires_in: 3600, expires_at: 9999999999, refresh_token: 'r', user: { id: 'u1', email: 'leela@example.com' } };
let calls, wrongSoFar, verify, saveUser;

beforeEach(() => {
  calls = []; wrongSoFar = 0; verify = () => reply(SESSION); saveUser = () => reply(SESSION.user);
  vi.stubGlobal('fetch', async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init.method ?? 'GET';
    calls.push({ url, method, body: typeof init.body === 'string' ? JSON.parse(init.body) : null });
    if (url.includes('/rest/v1/security_log') && method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-range': `*/${wrongSoFar}` } });
    if (url.includes('/rest/v1/security_log') && method === 'POST') return reply(null, 201);
    if (url.includes('/auth/v1/verify')) return verify();
    if (url.includes('/auth/v1/user')) return saveUser();
    if (url.includes('/auth/v1/logout')) return reply(null, 204);
    throw new Error(`unexpected fetch ${method} ${url}`);
  });
});

const reset = async (fields) => {
  const form = new FormData();
  for (const [k, v] of Object.entries({ email: 'Leela@Example.com', code: '123 456', password: 'a new password', again: 'a new password', ...fields })) form.append(k, v);
  const res = await POST({ request: new Request('https://protonics.test/api/auth/reset', { method: 'POST', body: form, headers: { 'cf-connecting-ip': '203.0.113.9' } }), locals: {} });
  return { status: res.status, out: await res.json() };
};
const find = (part, method) => calls.filter((c) => c.url.includes(part) && (!method || c.method === method));

describe('password reset by code', () => {
  it('checks the code with Supabase, saves the new password, then signs the account out everywhere', async () => {
    expect(await reset({})).toEqual({ status: 200, out: { ok: true } });
    expect(find('/auth/v1/verify')[0].body).toMatchObject({ email: 'leela@example.com', token: '123456', type: 'recovery' });
    expect(find('/auth/v1/user', 'PUT')[0].body).toMatchObject({ password: 'a new password' });
    expect(new URL(find('/auth/v1/logout')[0].url).searchParams.get('scope')).toBe('global');
  });

  it('refuses a bad code, a weak password or mismatched passwords before asking Supabase', async () => {
    expect((await reset({ code: '12345' })).out.errors.code).toBe('Enter the 6-digit code from the email.');
    expect((await reset({ password: 'short', again: 'short' })).out.errors.password).toBe('Use at least 8 characters.');
    expect((await reset({ again: 'something else' })).out.errors.password).toBe('The two passwords don’t match.');
    expect(find('/auth/v1/')).toEqual([]);
  });

  it('records a wrong code against the email (as a keyed hash, never the address)', async () => {
    verify = () => reply({ code: 403, error_code: 'otp_expired', msg: 'Token has expired or is invalid' }, 403);
    expect(await reset({})).toEqual({ status: 400, out: { errors: { code: 'That code isn’t right or has expired. Check the latest email, or ask for a new code.' } } });
    const logged = find('/rest/v1/security_log', 'POST')[0].body;
    expect(logged.path).toMatch(/^reset-code-wrong:[0-9a-f]{64}$/);
    expect(JSON.stringify(logged)).not.toContain('leela');
    expect(find('/auth/v1/user')).toEqual([]);
  });

  it('locks the email after 5 wrong codes in 15 minutes, without asking Supabase', async () => {
    wrongSoFar = 5;
    expect(await reset({})).toEqual({ status: 429, out: { error: 'Too many wrong codes. Please wait 15 minutes, then ask for a new code.' } });
    expect(find('/auth/v1/')).toEqual([]);
    const since = new Date(new URL(find('/rest/v1/security_log', 'HEAD')[0].url).searchParams.get('at').replace('gte.', ''));
    expect(Date.now() - since.getTime()).toBeCloseTo(15 * 60e3, -3);
  });

  it('does not count Supabase’s own rate limit as a wrong code', async () => {
    verify = () => reply({ code: 429, error_code: 'over_request_rate_limit', msg: 'Request rate limit reached' }, 429);
    expect(await reset({})).toEqual({ status: 429, out: { error: 'Too many tries right now. Please wait a few minutes and try again.' } });
    expect(find('/rest/v1/security_log', 'POST')).toEqual([]);
  });

  it('explains a refused password and ends the reset session', async () => {
    saveUser = () => reply({ code: 422, error_code: 'same_password', msg: 'New password should be different from the old password.' }, 422);
    expect(await reset({})).toEqual({ status: 400, out: { errors: { password: 'Choose a password you haven’t used here before. Then ask for a new code.' } } });
    expect(find('/auth/v1/logout')).toHaveLength(1);
  });
});

describe('the code box', () => {
  it('keeps only the digits of a pasted code', () => {
    expect(cleanCode(' 123 456 ')).toBe('123456');
    expect(cleanCode('123-456')).toBe('123456');
    expect(cleanCode('12345678')).toBe('123456');
  });
  it('tells a wrong code, an expired code and too many tries apart', () => {
    const sent = Date.parse('2026-10-29T10:00:00Z');
    expect(codeError({ status: 403 }, sent, sent + 60e3)).toBe('That code isn’t right. Check the latest email, or send a new code.');
    expect(codeError({ status: 403 }, sent, sent + 11 * 60e3)).toBe('That code has expired. Please send a new code.');
    expect(codeError({ status: 429 }, sent, sent + 60e3)).toBe('Too many tries. Please wait a few minutes, then send a new code.');
  });
});
