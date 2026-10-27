// Payment schedule, trial and refund maths (REQUIREMENTS §20–21; service terms D112). Pure, shared by /admin and tests.
// Amounts are integers in paise; dates are 'YYYY-MM-DD' (India has one time zone, so plain dates are safe).

// Services: Resources in advance, 5% of the quote after design approval, the balance after the trial.
// Products (service: false): the normal policy, an advance % before work and the balance after delivery.
export type Terms = { service?: boolean; trialDays?: number; advancePct?: number; balanceDays?: number };
export type Stage = { key: string; label: string; pct: number; amount: number; due_on?: string };
type Dates = { delivered_on?: string | null; resources_price?: number | null };

export const SERVICE_TERMS: Terms = { service: true, trialDays: 14, balanceDays: 5 };
export const DESIGN_PCT = 5;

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

const pctOf = (amount: number, total: number) => (total ? Math.round((amount * 1000) / total) / 10 : 0);
const fivePct = (total: number) => Math.round((total * DESIGN_PCT) / 100);

export function schedule(total: number, terms: Terms, p: Dates = {}): Stage[] {
  const balanceDays = terms.balanceDays ?? 5;
  if (terms.service) {
    const resources = Math.min(p.resources_price ?? 0, total);
    const design = Math.min(fivePct(total), total - resources);
    const stages: Stage[] = [
      { key: 'resources', label: 'Resources, in advance', pct: pctOf(resources, total), amount: resources },
      { key: 'design', label: `${DESIGN_PCT}% after design approval`, pct: pctOf(design, total), amount: design },
      { key: 'balance', label: 'Balance after the trial', pct: pctOf(total - resources - design, total), amount: total - resources - design },
    ];
    if (p.delivered_on) stages[2].due_on = addDays(p.delivered_on, (terms.trialDays ?? 14) + balanceDays);
    return stages.filter((s) => s.amount > 0 || s.key === 'balance');
  }
  const adv = terms.advancePct ?? 0;
  const advance = Math.round((total * adv) / 100);
  const stages: Stage[] = [
    { key: 'advance', label: 'Advance before work starts', pct: adv, amount: advance },
    { key: 'balance', label: 'Balance after delivery', pct: 100 - adv, amount: total - advance },
  ];
  if (p.delivered_on) stages[1].due_on = addDays(p.delivered_on, balanceDays);
  return stages.filter((s) => s.pct > 0);
}

export const trialEndsOn = (deliveredOn: string, terms: Terms) => addDays(deliveredOn, terms.trialDays ?? 14);

// A service rejected during the trial is stopped and revoked; only the 5% is refunded, within one month.
// Resources are not refunded, and the balance (due after the trial) is not owed.
export const refundPlan = (total: number, rejectedOn: string) => ({ refund: fivePct(total), due_on: addMonths(rejectedOn, 1) });

// The quote is Resources + Wages + Maintenance; the discount comes off the total. The 5% and Resources must fit.
export function quote(q: { resources: number; wages: number; maintenance: number; discountPct: number }) {
  const quoted = q.resources + q.wages + q.maintenance;
  const final = finalAmount(quoted, q.discountPct);
  const problem = q.resources + fivePct(final) > final ? 'Resources and the 5% are more than the final amount. Lower Resources or the discount.' : null;
  return { quoted, final, problem };
}

// Where a project stands, given what has been paid (net of refunds).
export function progress(total: number, terms: Terms, paid: number, p: Dates = {}) {
  let cumulative = 0;
  for (const s of schedule(total, terms, p)) {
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

// Project setup (Admin v2 FR-303, FR-604): the final amount the payment stages use. Same rounding as the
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
