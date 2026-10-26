// Daily report emails (REQUIREMENTS §29), written from stored records with fixed templates: no AI involved.
// The figures come from report_data / report_limited in supabase/migrations/0005_reports.sql.
import { inr } from './money';

type Change = { name: string; count: number; areas: string[] };
export type ReportData = {
  day: string;
  today: {
    enquiries: number; urgent: number; reviews_new: number; reviews_approved: number; reviews_pending: number;
    waitlist: number; downloads: number; visits: number; visitors: number;
    received: number; refunded: number; expenses: number; started: number; delivered: number; completed: number;
    overdue_new: number; tasks_open: number; changes: Change[];
  };
  week: {
    enquiries: number; received: number; expenses: number; visits: number; visitors: number;
    top_service: { name: string; views: number } | null; reviews_approved: number;
    unpaid_dues: number; unpaid_amount: number; new_customers: number;
  };
};
export type LimitedData = {
  day: string;
  projects: { title: string; status: string; changes: number }[];
  enquiries: number | null; reviews_pending: number | null; waitlist: number | null;
};

// History table names as people say them.
const AREA: Record<string, string> = {
  offerings: 'catalog', categories: 'catalog', offering_files: 'product files', offering_policies: 'payment terms', work_posts: 'Our Work',
  reviews: 'reviews', enquiries: 'enquiries', staff: 'employees', page_drafts: 'website', page_versions: 'website',
  customers: 'customers', projects: 'projects', assignments: 'project teams', payments: 'payments', employee_payments: 'team pay',
  expenses: 'expenses', subscriptions: 'subscriptions', dues: 'dues', billing_tasks: 'billing tasks', app_settings: 'settings', email_queue: 'emails',
};

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const list = (parts: string[]) => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`);
// "Sun, 18 Oct 2026", built by hand so it reads the same in every runtime.
const longDate = (iso: string) => {
  const d = new Date(`${iso}T00:00:00Z`);
  return `${'Sun Mon Tue Wed Thu Fri Sat'.split(' ')[d.getUTCDay()]}, ${d.getUTCDate()} ${'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ')[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};
const areas = (a: string[]) => [...new Set(a.map((x) => AREA[x] ?? x.replace(/_/g, ' ')))];
const FOOTER = 'Sent automatically at 9:30 PM India time. Money figures are provisional (accounting rules pending).';

export function fullReport(r: ReportData) {
  const t = r.today;
  const w = r.week;
  const activity = [
    t.enquiries && `${count(t.enquiries, 'new enquiry', 'new enquiries')}${t.urgent ? ` (${t.urgent} urgent)` : ''}`,
    t.reviews_new && `${count(t.reviews_new, 'review')} submitted`,
    t.reviews_approved && `${count(t.reviews_approved, 'review')} approved`,
    t.waitlist && count(t.waitlist, 'waitlist sign-up'),
    t.downloads && count(t.downloads, 'download'),
    t.started && `${count(t.started, 'project')} started`,
    t.delivered && `${count(t.delivered, 'project')} delivered`,
    t.completed && `${count(t.completed, 'project')} completed`,
  ].filter(Boolean) as string[];
  const p1 = `${activity.length ? `Today: ${list(activity)}.` : 'No new enquiries, reviews, sign-ups or project milestones today.'}`
    + ` The website had ${count(t.visits, 'visit')} from ${count(t.visitors, 'visitor')}.`
    + (t.reviews_pending ? ` ${count(t.reviews_pending, 'review')} ${t.reviews_pending === 1 ? 'is' : 'are'} waiting for moderation.` : '');

  const money = t.received || t.refunded || t.expenses
    ? `Money: ${inr(t.received)} received${t.refunded ? `, ${inr(t.refunded)} refunded` : ''}, ${inr(t.expenses)} spent.`
    : 'Money: no payments, refunds or expenses recorded today.';
  const billing = [
    t.overdue_new && `${count(t.overdue_new, 'payment')} became overdue`,
    t.tasks_open && `${count(t.tasks_open, 'billing task')} ${t.tasks_open === 1 ? 'is' : 'are'} waiting to be confirmed`,
  ].filter(Boolean) as string[];
  const who = t.changes.length
    ? `Changes: ${list(t.changes.map((c) => `${c.name} made ${count(c.count, 'change')} (${list(areas(c.areas))})`))}.`
    : 'Nobody changed anything in /admin today.';
  const p2 = [money, billing.length ? `${list(billing)}.`.replace(/^./, (c) => c.toUpperCase()) : '', who].filter(Boolean).join(' ');

  const bullets = [
    `Enquiries: ${w.enquiries}`,
    `Money: ${inr(w.received)} received (after refunds), ${inr(w.expenses)} spent`,
    `Website: ${count(w.visits, 'visit')} from ${count(w.visitors, 'visitor')}${w.top_service ? `; most viewed service: ${w.top_service.name} (${count(w.top_service.views, 'view')})` : ''}`,
    w.unpaid_dues ? `Billing: ${count(w.unpaid_dues, 'unpaid due')} totalling ${inr(w.unpaid_amount)}` : 'Billing: no unpaid dues',
    `Reviews approved: ${w.reviews_approved}; new customers: ${w.new_customers}`,
  ];
  return {
    subject: `Protonics daily report: ${longDate(r.day)}`,
    text: `${p1}\n\n${p2}\n\nLast 7 days:\n${bullets.map((b) => `• ${b}`).join('\n')}\n\n${FOOTER}`,
  };
}

const STATUS: Record<string, string> = {
  proposal: 'proposal', approved: 'in progress', design_approved: 'in progress, design approved', trial: 'delivered, in trial',
  active: 'in progress', delivered: 'delivered',   // old statuses, until migration 0012
};
export function limitedReport(r: LimitedData, name: string) {
  const projects = r.projects.length
    ? r.projects.map((p) => `• ${p.title}: ${STATUS[p.status] ?? p.status}${p.changes ? ` (${count(p.changes, 'update')} today)` : ''}`).join('\n')
    : '• No open projects are assigned to you.';
  const areas = [
    r.enquiries != null && `${count(r.enquiries, 'new enquiry', 'new enquiries')} today`,
    r.reviews_pending != null && `${count(r.reviews_pending, 'review')} waiting for moderation`,
    r.waitlist != null && `${count(r.waitlist, 'waitlist sign-up')} today`,
  ].filter(Boolean) as string[];
  return {
    subject: `Your Protonics summary: ${longDate(r.day)}`,
    text: `Hi ${name},\n\nYour projects:\n${projects}${areas.length ? `\n\nAlso: ${list(areas)}.` : ''}\n\nSent automatically at 9:30 PM India time.`,
  };
}
