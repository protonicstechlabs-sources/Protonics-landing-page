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
    flexible_window: 'weekday evenings', offering_ids: SVC, consent: 'on', 'cf-turnstile-response': 'token', ...fields };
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
    expect(emails[0].reply_to).toBe('protonics.support@gmail.com');
    expect(emails[0].text).toMatch(/Questions\? Reply to this email or write to protonics\.support@gmail\.com\.$/);
  });
  it('an urgent enquiry also alerts the founders at once, with the details', async () => {
    const { emails } = await send({ urgent: 'on', description: 'Our booking bot stopped replying.' });
    expect(emails).toHaveLength(2);
    expect(emails[1].to).toEqual(['f@promote.test', 'c@promote.test']);
    expect(emails[1].reply_to).toBeUndefined(); // staff alerts keep their plain format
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
  it('an unticked Privacy Policy box is refused before the captcha or database', async () => {
    const { status, out } = await send({ consent: '' });
    expect([status, out]).toEqual([422, { errors: { consent: 'Please tick to agree to the Privacy Policy.' } }]);
    expect(calls).toHaveLength(0);
  });
  it('the consent travels to the database function, which records it', async () => {
    await send({});
    expect(calls.find((c) => c.url.includes('submit_enquiry')).body.p.consent).toBe(true);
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

describe('email queue and scheduled jobs', () => {
  const rpcCalls = () => calls.filter((c) => c.url.includes('/rpc/')).map((c) => c.url.split('/rpc/')[1]);
  it('sends the batch the database hands out and records each result', async () => {
    const { sendQueue } = await import('../src/lib/cron');
    let n = 0;
    vi.stubGlobal('fetch', async (input, init = {}) => {
      const url = String(input instanceof Request ? input.url : input);
      calls.push({ url, body: init.body ? JSON.parse(init.body) : null });
      if (url.includes('/rpc/next_emails')) return reply([{ id: 1, to_email: 'f@promote.test', subject: 'A', body: 'a' }, { id: 2, to_email: 'f@promote.test', subject: 'B', body: 'b' }]);
      if (url.includes('/rpc/mark_email')) return reply(null);
      if (url.includes('api.resend.com')) return reply({ id: 'x' }, ++n === 1 ? 200 : 500);
      throw new Error(`unexpected fetch ${url}`);
    });
    expect(await sendQueue(5)).toBe(1);
    expect(calls.find((c) => c.url.includes('next_emails')).body).toEqual({ p_limit: 5 });
    expect(calls.filter((c) => c.url.includes('mark_email')).map((c) => [c.body.p_id, c.body.p_ok])).toEqual([[1, true], [2, false]]);
  });
  it('the 9:30 PM job queues review requests and one report per recipient, then sends', async () => {
    const { runCron, CRONS } = await import('../src/lib/cron');
    const day = { enquiries: 0, urgent: 0, reviews_new: 0, reviews_approved: 0, reviews_pending: 0, waitlist: 0, downloads: 0, visits: 0, visitors: 0,
      received: 0, refunded: 0, expenses: 0, started: 0, delivered: 0, completed: 0, overdue_new: 0, tasks_open: 0, changes: [] };
    vi.stubGlobal('fetch', async (input, init = {}) => {
      const url = String(input instanceof Request ? input.url : input);
      calls.push({ url, body: init.body ? JSON.parse(init.body) : null });
      if (url.includes('/rpc/queue_review_requests')) return reply(1);
      if (url.includes('/rpc/report_recipients')) return reply([{ user_id: 'u1', email: 'f@promote.test', name: 'F', mode: 'complete' }, { user_id: 'u3', email: 'e@promote.test', name: 'E', mode: 'limited' }]);
      if (url.includes('/rpc/report_data')) return reply({ day: '2026-10-18', today: day, week: { enquiries: 0, received: 0, expenses: 0, visits: 0, visitors: 0, top_service: null, reviews_approved: 0, unpaid_dues: 0, unpaid_amount: 0, new_customers: 0 } });
      if (url.includes('/rpc/report_limited')) return reply({ day: '2026-10-18', projects: [], enquiries: null, reviews_pending: 1, waitlist: null });
      if (url.includes('/rest/v1/email_queue')) return reply([], 201);
      if (url.includes('/rpc/next_emails')) return reply([]);
      throw new Error(`unexpected fetch ${url}`);
    });
    await runCron(CRONS.report);
    expect(rpcCalls()).toEqual(['queue_review_requests', 'report_recipients', 'report_data', 'report_limited', 'next_emails']);
    const queued = calls.find((c) => c.url.includes('/rest/v1/email_queue')).body;
    expect(queued.map((r) => [r.to_email, r.kind, r.subject.split(':')[0]])).toEqual([['f@promote.test', 'report', 'Protonics daily report'], ['e@promote.test', 'report', 'Your Protonics summary']]);
    expect(queued[1].body).not.toMatch(/₹/);
  });
  it('every 30 minutes: waitlist releases, then the queue; 06:00 runs the billing check', async () => {
    const { runCron, CRONS } = await import('../src/lib/cron');
    vi.stubGlobal('fetch', async (input, init = {}) => {
      const url = String(input instanceof Request ? input.url : input);
      calls.push({ url, body: init.body ? JSON.parse(init.body) : null });
      if (url.includes('/rpc/release_waitlists')) return reply(0);
      if (url.includes('/rpc/next_emails')) return reply([]);
      if (url.includes('/rpc/billing_tick')) return reply({ dues_created: 0 });
      if (url.includes('/rpc/retention_tick')) return reply({ live: false, enquiries_deleted: 0 });
      throw new Error(`unexpected fetch ${url}`);
    });
    await runCron(CRONS.queue);
    await runCron(CRONS.billing);
    expect(rpcCalls()).toEqual(['release_waitlists', 'next_emails', 'billing_tick', 'retention_tick']); // 06:00: billing, then retention
    expect(calls.find((c) => c.url.includes('retention_tick')).body).toEqual({}); // live or dry run is the database's setting
  });
});

describe('unsubscribe (launch-ready, phase 3)', () => {
  it('review requests carry List-Unsubscribe and say how to stop them; receipts do not', async () => {
    const { sendQueue } = await import('../src/lib/cron');
    const sent = [];
    vi.stubGlobal('fetch', async (input, init = {}) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/rpc/next_emails')) return reply([
        { id: 1, to_email: 'a@example.com', subject: 'How did we do?', body: 'Hi', kind: 'review_request' },
        { id: 2, to_email: 'b@example.com', subject: 'Payment received', body: 'Hi', kind: 'billing' },
      ]);
      if (url.includes('/rpc/mark_email')) return reply(null);
      if (url.includes('api.resend.com')) { sent.push(JSON.parse(init.body)); return reply({ id: 'x' }); }
      throw new Error(`unexpected fetch ${url}`);
    });
    await sendQueue(5);
    expect(sent[0].headers).toEqual({ 'List-Unsubscribe': '<mailto:protonics.support@gmail.com?subject=Unsubscribe>' });
    expect(sent[0].text).toMatch(/Don’t want emails like this\? Reply with “unsubscribe” and we’ll stop\./);
    expect(sent[1].headers).toBeUndefined();
    expect(sent[1].text).not.toMatch(/unsubscribe/i);
  });
});
