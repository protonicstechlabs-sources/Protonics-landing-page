// Progress, deadlines and search for the Projects and Clients tabs (Admin v2 Addendum 2). Pure: unit-tested.
import { STATUS_CHOICES, addMonths, isClosed, isDone, progress, trialEndsOn, type Terms } from './money';

type Row = Record<string, any>;

// The five stages a project moves through; a cancellation or refund is off the track (step 0).
const TRACK = STATUS_CHOICES.map(([v]) => v).filter((v) => v !== 'refund_requested');
const OLD: Row = { active: 'approved', delivered: 'trial', completed: 'successful' };
export const stageOf = (status: string) => ({ step: TRACK.indexOf(OLD[status] ?? status) + 1, of: TRACK.length });

export type Deadline = { label: string; on: string; overdue: boolean };
// `paid` is null for people who can't see Money: then no payment dates are shown.
export function deadlines(p: Row, today: string, paid: number | null): Deadline[] {
  const open = !isClosed(p.status) && !isDone(p.status);
  const t: Terms = p.terms ?? { service: false };
  const out: Deadline[] = [];
  if (p.target_on && !p.delivered_on) out.push({ label: 'Target delivery', on: p.target_on, overdue: open && today > p.target_on });
  if (t.service && p.delivered_on) {
    const end = trialEndsOn(p.delivered_on, t);
    out.push({ label: 'Trial ends', on: end, overdue: ['trial', 'delivered'].includes(p.status) && today > end });
  }
  if (paid != null && p.agreed_price != null && open) {
    const pr = progress(p.agreed_price, t, paid, p);
    if (pr.next && pr.due_on) out.push({ label: `Payment due: ${pr.nextLabel}`, on: pr.due_on, overdue: today > pr.due_on });
  }
  if (p.delivered_on && p.support_months != null && !isClosed(p.status)) out.push({ label: 'Support until', on: addMonths(p.delivered_on, p.support_months), overdue: false });
  return out.sort((a, b) => a.on.localeCompare(b.on));
}

// Every word must appear in one of the fields; a number also matches a phone written with spaces or dashes.
const digits = (s: string) => s.replace(/\D/g, '');
export function matchesSearch(r: Row, query: string) {
  const text = ['name', 'business', 'email', 'phone', 'title'].map((k) => r[k] ?? '').join(' ').toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean)
    .every((w) => text.includes(w) || (/^[\d\s+()-]+$/.test(w) && digits(w).length > 2 && digits(text).includes(digits(w))));
}
