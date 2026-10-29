// Forgot password (DECISIONS D83), with Supabase and Turnstile replaced by fakes.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '../src/pages/api/auth/forgot';
import { POST as resetPost } from '../src/pages/api/auth/reset';
import { POST as enquiryPost } from '../src/pages/api/enquiry';
import { POST as reviewPost } from '../src/pages/api/review';
import { POST as privacyPost } from '../src/pages/api/privacy/request';
import { passwordProblem } from '../src/lib/password';

const reply = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
let calls, human, recentFromIp, recover;

beforeEach(() => {
  calls = []; human = true; recentFromIp = 0; recover = () => reply({});
  vi.stubGlobal('fetch', async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, method: init.method ?? 'GET', body: typeof init.body === 'string' ? JSON.parse(init.body) : null });
    if (url.includes('turnstile')) return reply({ success: human });
    if (url.includes('/rest/v1/security_log')) return new Response(null, { status: 200, headers: { 'content-range': `*/${recentFromIp}` } });
    if (url.includes('/auth/v1/recover')) return recover();
    throw new Error(`unexpected fetch ${url}`);
  });
});

const ask = async (fields) => {
  const form = new FormData();
  for (const [k, v] of Object.entries({ 'cf-turnstile-response': 't', ...fields })) form.append(k, v);
  const res = await POST({ request: new Request('https://protonics.test/api/auth/forgot', { method: 'POST', body: form, headers: { 'cf-connecting-ip': '203.0.113.9' } }),
    url: new URL('https://protonics.test/api/auth/forgot') });
  return { status: res.status, out: await res.json() };
};
const recoverCall = () => calls.find((c) => c.url.includes('/auth/v1/recover'));

describe('forgot password', () => {
  it('asks Supabase to email a reset code, with no link back to the site (D133)', async () => {
    expect(await ask({ email: 'Leela@Example.com' })).toEqual({ status: 200, out: { ok: true } });
    expect(recoverCall().body.email).toBe('leela@example.com');
    expect(new URL(recoverCall().url).searchParams.get('redirect_to')).toBeNull();
  });
  it('answers the same for an unknown email and for one Supabase refuses to email again', async () => {
    const known = await ask({ email: 'known@example.com' });
    recover = () => reply({ code: 429, error_code: 'over_email_send_rate_limit', msg: 'email rate limit exceeded' }, 429);
    const limited = await ask({ email: 'known@example.com' });
    recover = () => reply({});
    const unknown = await ask({ email: 'nobody@example.com' });
    expect(known).toEqual(unknown);
    expect(limited).toEqual(unknown);
  });
  it('needs the captcha and a valid email, before anything reaches Supabase', async () => {
    expect((await ask({ email: 'not-an-email' })).status).toBe(422);
    human = false;
    expect((await ask({ email: 'a@b.in' })).status).toBe(400);
    expect(recoverCall()).toBeUndefined();
  });
  it('allows 5 requests per IP per hour', async () => {
    recentFromIp = 5;
    expect(await ask({ email: 'a@b.in' })).toEqual({ status: 429, out: { error: 'Too many requests from your network. Please try again in an hour.' } });
    expect(recoverCall()).toBeUndefined();
  });
});

describe('the password rule (sign-up and reset)', () => {
  it('refuses weak, over-long and mismatched passwords', () => {
    expect(passwordProblem('short1')).toBe('Use at least 8 characters.');
    expect(passwordProblem('ä'.repeat(40))).toBe('Use at most 72 characters.'); // 80 bytes
    expect(passwordProblem('long enough', 'different')).toBe('The two passwords don’t match.');
    expect(passwordProblem('long enough', 'long enough')).toBe('');
  });
});

describe('form endpoints refuse a body that is not a form (security pass, item 9)', () => {
  it('answers 400 with a plain message, before any other work', async () => {
    for (const [path, handler] of [['enquiry', enquiryPost], ['review', reviewPost], ['privacy/request', privacyPost], ['auth/forgot', POST], ['auth/reset', resetPost]]) {
      for (const init of [{}, { body: '{}', headers: { 'content-type': 'application/json' } }, { body: 'x', headers: { 'content-type': 'multipart/form-data' } }]) {
        const res = await handler({ request: new Request(`https://protonics.test/api/${path}`, { method: 'POST', ...init }), url: new URL(`https://protonics.test/api/${path}`), locals: {} });
        expect([path, res.status, await res.json()]).toEqual([path, 400, { error: 'Please send the form again.' }]);
      }
    }
    expect(calls).toEqual([]);
  });
});
