// REQUIREMENTS §20–21. Written before src/lib/money.ts (test-first). All amounts in paise.
import { describe, expect, it } from 'vitest';
import { addMonths, inr, parsePaymentsCsv, progress, refundPlan, schedule, toPaise, TRIAL_TERMS } from '../src/lib/money';

const R = (rupees) => rupees * 100;

describe('the ₹20,000 worked example (REQUIREMENTS §20)', () => {
  const total = R(20000);
  it('stages: ₹4,000 to start, ₹6,000 at design approval, ₹10,000 balance', () => {
    expect(schedule(total, TRIAL_TERMS).map((s) => [s.key, s.amount])).toEqual([
      ['start', R(4000)], ['design', R(6000)], ['balance', R(10000)],
    ]);
  });
  it('balance is due within 5 days after a 14-day trial', () => {
    const s = schedule(total, TRIAL_TERMS, { delivered_on: '2026-01-10' });
    expect(s.find((x) => x.key === 'balance').due_on).toBe('2026-01-29'); // trial ends 24 Jan, +5 days
  });
  it('rejected in trial: ₹4,000 back within a month, ₹4,000 at a month and a week, ₹2,000 kept', () => {
    const plan = refundPlan(total, '2026-01-31');
    expect(plan.refunds).toEqual([
      { amount: R(4000), due_on: '2026-02-28' }, // "one month" clamps to the month's last day
      { amount: R(4000), due_on: '2026-03-07' },
    ]);
    expect(plan.retained).toBe(R(2000));
    expect(plan.paid).toBe(R(10000));
    expect(plan.returned).toBe(R(8000));
  });
  it('the kept 10% is of the total project cost, not of the amount paid', () => {
    expect(refundPlan(R(50000), '2026-05-10').retained).toBe(R(5000));
  });
});

describe('policy switched off (REQUIREMENTS §21)', () => {
  it('advance % before work, balance within 5 days of delivery', () => {
    const terms = { trial: false, advancePct: 40, balanceDays: 5 };
    const s = schedule(R(20000), terms, { delivered_on: '2026-03-01' });
    expect(s.map((x) => [x.key, x.amount, x.due_on ?? null])).toEqual([['advance', R(8000), null], ['balance', R(12000), '2026-03-06']]);
  });
  it('a custom trial length moves the balance date', () => {
    const s = schedule(R(20000), { ...TRIAL_TERMS, trialDays: 30 }, { delivered_on: '2026-03-01' });
    expect(s.at(-1).due_on).toBe('2026-04-05');
  });
});

describe('rounding and progress', () => {
  it('stages always add up to the exact total, even for odd amounts', () => {
    for (const total of [1, 99, 1999999, R(19999), 123457]) {
      expect(schedule(total, TRIAL_TERMS).reduce((a, s) => a + s.amount, 0)).toBe(total);
    }
  });
  it('shows what is paid, the next stage and what is due for it', () => {
    const p = progress(R(20000), TRIAL_TERMS, R(4000));
    expect(p).toMatchObject({ paid: R(4000), next: 'design', dueNow: R(6000), outstanding: R(16000) });
    expect(progress(R(20000), TRIAL_TERMS, R(20000))).toMatchObject({ next: null, dueNow: 0, outstanding: 0 });
  });
  it('dates: one month later clamps; leap years work', () => {
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonths('2028-01-31', 1)).toBe('2028-02-29');
    expect(addMonths('2026-12-15', 1)).toBe('2027-01-15');
  });
  it('reads and writes Indian rupee amounts', () => {
    expect(toPaise('20,000')).toBe(R(20000));
    expect(toPaise('₹ 4,000.50')).toBe(400050);
    expect(toPaise('12.345')).toBeNull();
    expect(toPaise('-5')).toBeNull();
    expect(inr(R(2000000))).toBe('₹20,00,000');
    expect(inr(400050)).toBe('₹4,000.50');
  });
});

describe('payments CSV import with duplicate check (REQUIREMENTS §19)', () => {
  const projects = [{ id: 'p1', title: 'Cafe website' }, { id: 'p2', title: 'Shop app' }];
  const existing = [
    { project_id: 'p1', amount: 400000, method: 'upi', paid_on: '2026-01-02', reference: 'UTR111' },
    { project_id: 'p2', amount: 250000, method: 'bank_transfer', paid_on: '2026-01-03', reference: null },
  ];
  const csv = [
    'date,amount,method,reference,project,note',
    '2026-01-02,4000,UPI,utr111,Cafe website,already typed in',      // same reference → duplicate
    '03/01/2026,"2,500",NEFT,,Shop app,',                             // same project+amount+date+method → duplicate
    '2026-01-10,"6,000.50",upi,UTR222,cafe WEBSITE,design stage',    // new
    '2026-01-11,abc,upi,UTR333,Cafe website,',                       // bad amount
    '2026-01-12,100,cash,,Cafe website,',                            // cash isn't accepted
    '2026-01-13,100,upi,,Unknown project,',                          // no such project
    '2026-01-10,"6,000.50",upi,UTR222,Cafe website,repeated in file', // duplicate within the file
  ].join('\n');

  it('marks each row new, duplicate or wrong, with a reason', () => {
    const out = parsePaymentsCsv(csv, projects, existing);
    expect(out.map((r) => r.status)).toEqual(['duplicate', 'duplicate', 'new', 'error', 'error', 'error', 'duplicate']);
    expect(out[2].row).toEqual({ project_id: 'p1', amount: 600050, method: 'upi', paid_on: '2026-01-10', reference: 'UTR222', note: 'design stage', kind: 'payment', source: 'import' });
    expect(out[3].reason).toMatch(/amount/i);
    expect(out[4].reason).toMatch(/method/i);
    expect(out[5].reason).toMatch(/project/i);
  });
  it('rejects a file without the expected columns', () => {
    expect(() => parsePaymentsCsv('foo,bar\n1,2', projects, existing)).toThrow(/date, amount, method/);
  });
});
