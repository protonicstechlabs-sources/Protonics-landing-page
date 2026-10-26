// Payment schedule, trial and refund maths (REQUIREMENTS §20–21). Pure, shared by /admin and tests.
// Amounts are integers in paise; dates are 'YYYY-MM-DD' (India has one time zone, so plain dates are safe).

export type Terms = { trial: boolean; trialDays?: number; advancePct?: number; balanceDays?: number };
export type Stage = { key: string; label: string; pct: number; amount: number; due_on?: string };

// The confirmed trial/refund policy: 20% to start, 30% at design approval, 50% within 5 days after a 14-day trial.
export const TRIAL_TERMS: Terms = { trial: true, trialDays: 14, balanceDays: 5 };

export function addDays(date: string, days: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// "One month" = the same date next month, clamped to that month's last day (DECISIONS D33).
export function addMonths(date: string, months: number) {
  const [y, m, d] = date.split('-').map(Number);
  const last = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + months, Math.min(d, last))).toISOString().slice(0, 10);
}

// Percent splits rounded to the paisa; the last stage takes the remainder so stages always sum to the total.
function split(total: number, parts: [string, string, number][]): Stage[] {
  let used = 0;
  return parts.map(([key, label, pct], i) => {
    const amount = i === parts.length - 1 ? total - used : Math.round((total * pct) / 100);
    used += amount;
    return { key, label, pct, amount };
  });
}

export function schedule(total: number, terms: Terms, dates: { delivered_on?: string | null } = {}): Stage[] {
  const balanceDays = terms.balanceDays ?? 5;
  if (terms.trial) {
    const stages = split(total, [['start', 'Approval to start', 20], ['design', 'Design approval', 30], ['balance', 'Balance after the trial', 50]]);
    if (dates.delivered_on) stages[2].due_on = addDays(dates.delivered_on, (terms.trialDays ?? 14) + balanceDays);
    return stages;
  }
  const adv = terms.advancePct ?? 0;
  const stages = split(total, [['advance', 'Advance before work starts', adv], ['balance', 'Balance after delivery', 100 - adv]]);
  if (dates.delivered_on) stages[1].due_on = addDays(dates.delivered_on, balanceDays);
  return stages.filter((s) => s.pct > 0);
}

export const trialEndsOn = (deliveredOn: string, terms: Terms) => addDays(deliveredOn, terms.trialDays ?? 14);

// Customer rejects during the trial: 20% back within a month, another 20% at a month and a week; 10% of the
// total project cost is kept (REQUIREMENTS §20). Assumes the 50% due before delivery was paid.
export function refundPlan(total: number, rejectedOn: string) {
  const [start, design] = schedule(total, TRIAL_TERMS);
  const refund = start.amount;
  const firstDue = addMonths(rejectedOn, 1);
  const paid = start.amount + design.amount;
  return {
    paid,
    refunds: [{ amount: refund, due_on: firstDue }, { amount: refund, due_on: addDays(firstDue, 7) }],
    returned: refund * 2,
    retained: paid - refund * 2,
  };
}

// Where a project stands, given what has been paid (net of refunds).
export function progress(total: number, terms: Terms, paid: number, dates: { delivered_on?: string | null } = {}) {
  let cumulative = 0;
  for (const s of schedule(total, terms, dates)) {
    cumulative += s.amount;
    if (paid < cumulative) return { paid, next: s.key, nextLabel: s.label, dueNow: cumulative - paid, due_on: s.due_on ?? null, outstanding: total - paid };
  }
  return { paid, next: null, nextLabel: null, dueNow: 0, due_on: null, outstanding: Math.max(0, total - paid) };
}

// "₹ 4,000.50" → 400050 paise. Null for anything that isn't a positive amount with at most 2 decimals.
export function toPaise(text: string) {
  const v = String(text ?? '').replace(/[₹,\s]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(v)) return null;
  const [r, p = ''] = v.split('.');
  return Number(r) * 100 + Number(p.padEnd(2, '0'));
}

export const inr = (paise: number) =>
  `${paise < 0 ? '−' : ''}₹${(Math.abs(paise) / 100).toLocaleString('en-IN', { minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;

// ===== Bank/UPI statement import (REQUIREMENTS §19, DECISIONS D36) =====
// CSV columns: date, amount, method, reference, project, note. A row is a duplicate if its reference was already
// recorded for that method, or the same project, amount, date and method already exist (typed in or earlier in the file).
export const METHODS: Record<string, string> = {
  upi: 'upi', bank_transfer: 'bank_transfer', bank: 'bank_transfer', neft: 'bank_transfer', imps: 'bank_transfer', rtgs: 'bank_transfer',
  payment_link: 'payment_link', link: 'payment_link', gateway: 'gateway',
};
type Pay = { project_id: string; amount: number; method: string; paid_on: string; reference: string | null };

function csvLines(text: string) {
  return text.replace(/\r/g, '').split('\n').filter((l) => l.trim()).map((line) => {
    const cells: string[] = [];
    let cur = '', quoted = false;
    for (const ch of line) {
      if (ch === '"') quoted = !quoted;
      else if (ch === ',' && !quoted) { cells.push(cur); cur = ''; }
      else cur += ch;
    }
    return [...cells, cur].map((c) => c.trim());
  });
}

const isoDate = (v: string) => {
  const m = v.match(/^(\d{4})-(\d{2})-(\d{2})$/) ?? v.match(/^(\d{2})[/-](\d{2})[/-](\d{4})$/);
  if (!m) return null;
  const [y, mo, d] = m[1].length === 4 ? [m[1], m[2], m[3]] : [m[3], m[2], m[1]]; // DD/MM/YYYY, the Indian order
  const date = `${y}-${mo}-${d}`;
  return new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date ? date : null;
};

export function parsePaymentsCsv(text: string, projects: { id: string; title: string }[], existing: Pay[]) {
  const [head, ...rows] = csvLines(text);
  const cols = (head ?? []).map((h) => h.toLowerCase());
  const at = (name: string) => cols.indexOf(name);
  if (['date', 'amount', 'method', 'project'].some((c) => at(c) < 0)) throw new Error('The file needs the columns: date, amount, method, reference, project, note.');
  const seen = [...existing];
  const key = (p: Pay) => `${p.project_id}|${p.amount}|${p.paid_on}|${p.method}`;
  return rows.map((cells, i) => {
    const get = (c: string) => (at(c) >= 0 ? cells[at(c)] ?? '' : '');
    const line = i + 2;
    const paid_on = isoDate(get('date'));
    const amount = toPaise(get('amount'));
    const method = METHODS[get('method').toLowerCase().replace(/\s+/g, '_')];
    const project = projects.find((p) => p.title.trim().toLowerCase() === get('project').trim().toLowerCase());
    const reason = !paid_on ? 'The date must be YYYY-MM-DD or DD/MM/YYYY.' : !amount ? 'The amount must be a positive number.'
      : !method ? 'The method must be UPI, bank transfer (NEFT/IMPS/RTGS), payment link or gateway. Cash isn’t accepted.'
      : !project ? `No project is called “${get('project')}”.` : null;
    if (reason) return { line, status: 'error' as const, reason };
    const row = { project_id: project!.id, amount: amount!, method: method!, paid_on: paid_on!, reference: get('reference') || null, note: get('note') || null, kind: 'payment', source: 'import' };
    const dup = seen.some((p) => (row.reference && p.reference && p.method === row.method && p.reference.toLowerCase() === row.reference.toLowerCase()) || key(p) === key(row));
    seen.push(row);
    return dup ? { line, status: 'duplicate' as const, reason: 'Already recorded.', row } : { line, status: 'new' as const, row };
  });
}

// Project setup (Admin v2 FR-303, FR-604): the final amount the 20/30/50 stages use. Same rounding as the
// database check projects_final_price (to the paisa).
export const finalAmount = (quoted: number, discountPct: number) => quoted - Math.round((quoted * discountPct) / 100);

// Project statuses (D95). "Delivered" is saved as 'trial': delivery starts the trial at once. The old statuses
// are named until migration 0012 moves them over.
export const STATUS_CHOICES: [string, string][] = [
  ['proposal', 'Proposal (quote sent)'], ['approved', 'Project approved'], ['design_approved', 'Design approved'],
  ['trial', 'Delivered: ongoing trial'], ['successful', 'Project successful'], ['refund_requested', 'Applied for cancellation and refund'],
];
const OLD_STATUSES: Record<string, string> = { active: 'Active', delivered: 'Delivered', completed: 'Completed', rejected: 'Rejected', cancelled: 'Cancelled' };
export const statusLabel = (s: string) =>
  STATUS_CHOICES.find(([v]) => v === s)?.[1] ?? (OLD_STATUSES[s] ? `${OLD_STATUSES[s]} (old status)` : s);
// Projects that are over: no further payments are due, and they leave staff reports.
export const isClosed = (s: string) => ['refund_requested', 'rejected', 'cancelled'].includes(s);
export const isDone = (s: string) => ['successful', 'completed'].includes(s);
