// The enquiry endpoint with Supabase, Turnstile and Resend replaced by fakes: checks what gets saved and emailed.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '../src/pages/api/enquiry';

const SVC = '10000000-0000-4000-8000-000000000001';
let calls, human, resendOk;
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  calls = []; human = true; resendOk = true;
  vi.stubGlobal('fetch', async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = init.body && typeof init.body === 'string' ? JSON.parse(init.body) : null;
    calls.push({ url, body });
    if (url.includes('turnstile')) return reply({ success: human });
    if (url.includes('/rpc/submit_enquiry')) return reply('20000000-0000-4000-8000-000000000001');
    if (url.includes('/rpc/founder_emails')) return reply(['f@promote.test', 'c@promote.test']);
    if (url.includes('/rest/v1/offerings')) return reply([{ name: 'Website development' }]);
    if (url.includes('api.resend.com')) return reply({ id: 'x' }, resendOk ? 200 : 500);
    throw new Error(`unexpected fetch ${url}`);
  });
});

async function send(fields) {
  const form = new FormData();
  const all = { name: 'Meena', email: 'meena@example.com', phone: '+91 98765 43210', meeting_type: 'call',
    flexible_window: 'weekday evenings', offering_ids: SVC, 'cf-turnstile-response': 'token', ...fields };
  for (const [k, v] of Object.entries(all)) form.append(k, v);
  const pending = [];
  const res = await POST({ request: new Request('https://protonics.co.in/api/enquiry', { method: 'POST', body: form }),
    locals: { cfContext: { waitUntil: (p) => pending.push(p) } } });
  await Promise.all(pending);
  return { status: res.status, out: await res.json(), emails: calls.filter((c) => c.url.includes('resend')).map((c) => c.body) };
}

describe('enquiry endpoint', () => {
  it('saves the enquiry and sends the enquirer a thank-you email', async () => {
    const { status, out, emails } = await send({});
    expect([status, out]).toEqual([200, { ok: true }]);
    expect(calls.find((c) => c.url.includes('submit_enquiry')).body.p).toMatchObject({ name: 'Meena', urgent: false, offering_ids: [SVC] });
    expect(emails).toHaveLength(1);
    expect(emails[0].to).toBe('meena@example.com');
    expect(emails[0].text).toMatch(/Thank you for reaching out to Protonics Tech Labs/);
    expect(emails[0].text).toMatch(/review it, then contact you/);
  });
  it('an urgent enquiry also alerts the founders at once, with the details', async () => {
    const { emails } = await send({ urgent: 'on', description: 'Our booking bot stopped replying.' });
    expect(emails).toHaveLength(2);
    expect(emails[1].to).toEqual(['f@promote.test', 'c@promote.test']);
    expect(emails[1].subject).toMatch(/^URGENT enquiry from Meena/);
    expect(emails[1].text).toMatch(/Website development/);
    expect(emails[1].text).toMatch(/booking bot stopped replying/);
  });
  it('a failed captcha saves nothing and sends nothing', async () => {
    human = false;
    const { status } = await send({});
    expect(status).toBe(400);
    expect(calls.some((c) => c.url.includes('submit_enquiry') || c.url.includes('resend'))).toBe(false);
  });
  it('invalid fields come back per field, before the captcha or database', async () => {
    const { status, out } = await send({ email: 'nope' });
    expect(status).toBe(422);
    expect(out.errors.email).toBeTruthy();
    expect(calls).toHaveLength(0);
  });
  it('an email outage does not fail an enquiry that was saved', async () => {
    resendOk = false;
    const { status } = await send({ urgent: 'on' });
    expect(status).toBe(200);
  });
});

describe('daily billing check', () => {
  it('runs billing_tick with the server key and returns the counts', async () => {
    const { dailyBilling } = await import('../src/lib/cron');
    vi.stubGlobal('fetch', async (input, init = {}) => {
      const url = String(input instanceof Request ? input.url : input);
      calls.push({ url, body: init.body ? JSON.parse(init.body) : null, auth: new Headers(init.headers).get('authorization') });
      if (url.includes('/rpc/billing_tick')) return reply({ dues_created: 2, overdue: 1 });
      throw new Error(`unexpected fetch ${url}`);
    });
    expect(await dailyBilling('2026-01-02')).toEqual({ dues_created: 2, overdue: 1 });
    expect(calls.at(-1)).toMatchObject({ body: { p_today: '2026-01-02' }, auth: 'Bearer service' });
  });
});
