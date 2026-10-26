import { configured, serverDb } from './db';
import { fullReport, limitedReport } from './report';
import { syncLeadSheet } from './lead-sheet';
import { sendEmail } from './server';

// Scheduled jobs (Cloudflare's free cron triggers, see wrangler.jsonc). They log counts only, never customer details.
export const CRONS = { billing: '30 0 * * *', report: '0 16 * * *', queue: '*/15 * * * *' }; // 06:00 IST, 21:30 IST, every 15 min
const istToday = () => new Date(Date.now() + 19800e3).toISOString().slice(0, 10);

async function rpc<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const { data, error } = await serverDb().rpc(name, args);
  if (error) {
    console.error(`${name} failed:`, error.code ?? 'unknown');
    throw new Error(`${name} failed`);
  }
  return data as T;
}

// The daily billing check (REQUIREMENTS §24–27): creates dues, marks overdue ones, raises alerts and the
// suspend/reactivate tasks a person then confirms.
export async function dailyBilling(today?: string) {
  if (!configured) return null;
  const data = await rpc<Record<string, number>>('billing_tick', today ? { p_today: today } : {});
  console.log('billing_tick', JSON.stringify(data));
  return data;
}

// The daily retention clean-up (Privacy Policy §6, DECISIONS D78). Only reports, until retention_live is switched on.
export async function dailyRetention() {
  if (!configured) return null;
  const data = await rpc<Record<string, number | boolean>>('retention_tick');
  console.log('retention_tick', JSON.stringify(data));
  return data;
}

// Sends the next batch from the email queue. The database decides what may go now: oldest first, at most 80 a
// day, and only the founder's own address until customer emails are switched on in /admin.
// Each email uses two requests (Resend + result), so a batch stays under Cloudflare's 50-request limit.
export async function sendQueue(limit = 20) {
  if (!configured) return 0;
  const batch = await rpc<{ id: number; to_email: string; subject: string; body: string; kind: string }[]>('next_emails', { p_limit: limit });
  let sent = 0;
  for (const m of batch) {
    // Everything but the staff's daily report is a customer email (billing, review requests, waitlists, privacy).
    const ok = await sendEmail(m.to_email, m.subject, m.body, m.kind !== 'report', m.kind === 'review_request').catch(() => false);
    await rpc('mark_email', { p_id: m.id, p_ok: ok, p_error: ok ? null : 'Resend did not accept the email' });
    if (ok) sent++;
  }
  console.log('emails sent', sent, 'of', batch.length);
  return sent;
}

// 9:30 PM IST: review requests due today, then the daily report for the founders and any employee whose
// report is switched on (REQUIREMENTS §13, §29).
export async function dailyReports(day = istToday()) {
  if (!configured) return 0;
  const reviews = await rpc<number>('queue_review_requests', { p_today: day });
  const people = await rpc<{ user_id: string; email: string; name: string; mode: string }[]>('report_recipients');
  const full = people.some((p) => p.mode === 'complete') ? fullReport(await rpc('report_data', { p_day: day })) : null;
  const rows = [];
  for (const p of people) {
    const mail = p.mode === 'complete' ? full! : limitedReport(await rpc('report_limited', { p_day: day, p_user: p.user_id }), p.name);
    rows.push({ to_email: p.email, subject: mail.subject, body: mail.text, kind: 'report' });
  }
  if (rows.length) {
    const { error } = await serverDb().from('email_queue').insert(rows);
    if (error) console.error('report queue failed:', error.code ?? 'unknown');
  }
  console.log('reports queued', rows.length, 'review requests', reviews);
  return rows.length;
}

// Every 15 minutes: waitlist release emails for products that just became available (§10), then send.
export async function queueJobs() {
  if (!configured) return 0;
  const released = await rpc<number>('release_waitlists');
  if (released) console.log('waitlist emails queued', released);
  return sendQueue(20);
}

export function runCron(cron: string) {
  if (cron === CRONS.billing) return dailyBilling().then(dailyRetention);
  if (cron === CRONS.report) return dailyReports().then(() => sendQueue(10));
  // The Google Sheet sync (D104) runs beside the email queue; one failing never stops the other.
  return Promise.allSettled([queueJobs(), configured ? syncLeadSheet() : null]);
}
