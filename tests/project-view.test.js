import { describe, expect, it } from 'vitest';
import { deadlines, matchesSearch, stageOf } from '../src/lib/project-view';

const trial = { service: true, trialDays: 14, balanceDays: 5 };

describe('project progress and deadlines (Admin v2 Addendum 2: Projects and Clients tabs)', () => {
  it('places a status on the five-stage track; older statuses map onto it, cancelled ones are off it', () => {
    expect(stageOf('proposal')).toEqual({ step: 1, of: 5 });
    expect(stageOf('design_approved')).toEqual({ step: 3, of: 5 });
    expect(stageOf('successful')).toEqual({ step: 5, of: 5 });
    expect(stageOf('delivered')).toEqual({ step: 4, of: 5 });
    expect(stageOf('active')).toEqual({ step: 2, of: 5 });
    expect(stageOf('refund_requested')).toEqual({ step: 0, of: 5 });
    expect(stageOf('cancelled')).toEqual({ step: 0, of: 5 });
  });

  it('a target date not yet delivered is a deadline, overdue once it has passed', () => {
    const p = { status: 'approved', target_on: '2026-11-10', terms: trial };
    expect(deadlines(p, '2026-11-01', null)).toEqual([{ label: 'Target delivery', on: '2026-11-10', overdue: false }]);
    expect(deadlines(p, '2026-11-11', null)[0].overdue).toBe(true);
    expect(deadlines({ ...p, delivered_on: '2026-11-09' }, '2026-11-11', null).find((d) => d.label === 'Target delivery')).toBeUndefined();
  });

  it('after delivery: trial end, the balance payment for people who see money, and support; sorted by date', () => {
    const p = { status: 'trial', delivered_on: '2026-11-01', target_on: '2026-10-30', terms: trial, agreed_price: 100000, support_months: 3 };
    expect(deadlines(p, '2026-11-20', 50000)).toEqual([
      { label: 'Trial ends', on: '2026-11-15', overdue: true },
      { label: 'Payment due: Balance after the trial', on: '2026-11-20', overdue: false },
      { label: 'Support until', on: '2027-02-01', overdue: false },
    ]);
    expect(deadlines(p, '2026-11-20', null).map((d) => d.label)).toEqual(['Trial ends', 'Support until']);   // no money shown
    expect(deadlines(p, '2026-11-21', 100000).map((d) => d.label)).toEqual(['Trial ends', 'Support until']); // fully paid
  });

  it('a cancelled or finished project has nothing overdue', () => {
    const p = { status: 'refund_requested', target_on: '2026-10-01', terms: trial, agreed_price: 100000 };
    expect(deadlines(p, '2026-11-20', 0)).toEqual([{ label: 'Target delivery', on: '2026-10-01', overdue: false }]);
    expect(deadlines({ ...p, status: 'successful' }, '2026-11-20', 0).some((d) => d.overdue)).toBe(false);
  });

  it('search matches any of the words in any field, ignoring case and spacing in phone numbers', () => {
    const c = { name: 'Priya R', business: 'Priya Cafe', email: 'priya@cafe.test', phone: '+91 98400 11111' };
    expect(matchesSearch(c, '')).toBe(true);
    expect(matchesSearch(c, 'cafe')).toBe(true);
    expect(matchesSearch(c, 'PRIYA cafe')).toBe(true);
    expect(matchesSearch(c, '9840011111')).toBe(true);
    expect(matchesSearch(c, 'arun')).toBe(false);
    expect(matchesSearch({ name: 'X', business: null }, 'x')).toBe(true);
  });
});
