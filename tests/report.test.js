// Daily report templates (REQUIREMENTS §29): built from figures, no AI.
import { describe, expect, it } from 'vitest';
import { fullReport, limitedReport } from '../src/lib/report';

const zero = {
  enquiries: 0, urgent: 0, reviews_new: 0, reviews_approved: 0, reviews_pending: 0, waitlist: 0, downloads: 0, visits: 0, visitors: 0,
  received: 0, refunded: 0, expenses: 0, started: 0, delivered: 0, completed: 0, overdue_new: 0, tasks_open: 0, changes: [],
};
const week = { enquiries: 9, received: 2500000, expenses: 150000, visits: 640, visitors: 410, top_service: { name: 'Website development', views: 52 },
  reviews_approved: 2, unpaid_dues: 1, unpaid_amount: 250000, new_customers: 3 };

describe('founder daily report', () => {
  it('summarises the day in two paragraphs and the week in five bullets', () => {
    const { subject, text } = fullReport({ day: '2026-10-18', week, today: { ...zero,
      enquiries: 3, urgent: 1, reviews_approved: 1, reviews_pending: 2, visits: 120, visitors: 80, received: 1200000, expenses: 150000,
      delivered: 1, overdue_new: 1, tasks_open: 1, changes: [{ name: 'Sai', count: 4, areas: ['offerings', 'projects'] }, { name: 'System', count: 2, areas: ['dues'] }] } });
    expect(subject).toBe('Protonics daily report: Sun, 18 Oct 2026');
    const [p1, p2, recap] = text.split('\n\n');
    expect(p1).toBe('Today: 3 new enquiries (1 urgent), 1 review approved and 1 project delivered. The website had 120 visits from 80 visitors. 2 reviews are waiting for moderation.');
    expect(p2).toBe('Money: ₹12,000 received, ₹1,500 spent. 1 payment became overdue and 1 billing task is waiting to be confirmed. Changes: Sai made 4 changes (catalog and projects) and System made 2 changes (dues).');
    expect(recap.split('\n').slice(1)).toEqual([
      '• Enquiries: 9',
      '• Money: ₹25,000 received (after refunds), ₹1,500 spent',
      '• Website: 640 visits from 410 visitors; most viewed service: Website development (52 views)',
      '• Billing: 1 unpaid due totalling ₹2,500',
      '• Reviews approved: 2; new customers: 3',
    ]);
  });
  it('says so on a quiet day', () => {
    const { text } = fullReport({ day: '2026-10-18', week: { ...week, top_service: null, unpaid_dues: 0 }, today: zero });
    expect(text).toContain('No new enquiries, reviews, sign-ups or project milestones today.');
    expect(text).toContain('Money: no payments, refunds or expenses recorded today.');
    expect(text).toContain('Nobody changed anything in /admin today.');
    expect(text).toContain('• Billing: no unpaid dues');
  });
});

describe('limited employee report', () => {
  it('lists assigned projects and permitted areas only, with no money', () => {
    const { subject, text } = limitedReport({ day: '2026-10-18', projects: [{ title: 'Shop site', status: 'active', changes: 2 }],
      enquiries: null, reviews_pending: 3, waitlist: null }, 'Asha');
    expect(subject).toBe('Your Protonics summary: Sun, 18 Oct 2026');
    expect(text).toContain('• Shop site: in progress (2 updates today)');
    expect(text).toContain('Also: 3 reviews waiting for moderation.');
    expect(text).not.toMatch(/₹|enquir/);
  });
  it('names the new project statuses in plain words (Admin v2, D95)', () => {
    const { text } = limitedReport({ day: '2026-10-18', projects: [{ title: 'Bot', status: 'design_approved', changes: 0 }, { title: 'App', status: 'trial', changes: 0 }],
      enquiries: null, reviews_pending: null, waitlist: null }, 'Asha');
    expect(text).toContain('• Bot: in progress, design approved');
    expect(text).toContain('• App: delivered, in trial');
  });
});
