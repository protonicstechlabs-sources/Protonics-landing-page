// REQUIREMENTS §20–21, service terms from 27 Oct (DECISIONS D112). Test-first. All amounts in paise.
import { describe, expect, it } from 'vitest';
import { addMonths, inr, parsePaymentsCsv, progress, quote, refundPlan, schedule, SERVICE_TERMS, toPaise } from '../src/lib/money';

const R = (rupees) => rupees * 100;

// A ₹20,000 quote: Resources ₹6,000 + Wages ₹12,000 + Maintenance ₹2,000.
const parts = { resources_price: R(6000), wages_price: R(12000), maintenance_price: R(2000) };

describe('service terms: Resources in advance, 5% after design approval, the balance after the trial', () => {
  const total = R(20000);
  it('stages: ₹6,000 Resources in advance, ₹1,000 (5%) at design approval, ₹13,000 balance', () => {
    expect(schedule(total, SERVICE_TERMS, parts).map((s) => [s.key, s.amount, s.pct])).toEqual([
      ['resources', R(6000), 30], ['design', R(1000), 5], ['balance', R(13000), 65],
    ]);
  });
  it('the balance is due 5 days after the trial; the trial length is set per project', () => {
    expect(schedule(total, SERVICE_TERMS, { ...parts, delivered_on: '2026-01-10' }).at(-1).due_on).toBe('2026-01-29');   // 14-day trial ends 24 Jan
    expect(schedule(total, { ...SERVICE_TERMS, trialDays: 30 }, { ...parts, delivered_on: '2026-03-01' }).at(-1).due_on).toBe('2026-04-05');
  });
  it('rejected during the trial: only the 5% comes back, within one month; Resources are kept', () => {
    expect(refundPlan(total, '2026-01-31')).toEqual({ refund: R(1000), due_on: '2026-02-28' });
  });
  it('without a Resources part nothing is due in advance', () => {
    expect(schedule(total, SERVICE_TERMS).map((s) => [s.key, s.amount])).toEqual([['design', R(1000)], ['balance', R(19000)]]);
  });
  it('the quote adds the three parts; the discount comes off the total; the balance can’t go below zero', () => {
    expect(quote({ resources: R(6000), wages: R(12000), maintenance: R(2000), discountPct: 10 })).toEqual({ quoted: R(20000), final: R(18000), problem: null });
    expect(quote({ resources: R(19000), wages: R(1000), maintenance: 0, discountPct: 10 }).problem).toMatch(/Resources/);
  });
});

describe('products keep the normal policy', () => {
  it('advance % before work, balance within 5 days of delivery', () => {
    const terms = { service: false, advancePct: 40, balanceDays: 5 };
    const s = schedule(R(20000), terms, { delivered_on: '2026-03-01' });
    expect(s.map((x) => [x.key, x.amount, x.due_on ?? null])).toEqual([['advance', R(8000), null], ['balance', R(12000), '2026-03-06']]);
  });
});

describe('rounding and progress', () => {
  it('stages always add up to the exact total, even for odd amounts', () => {
    for (const total of [1, 99, 1999999, R(19999), 123457]) {
      expect(schedule(total, SERVICE_TERMS, { resources_price: Math.floor(total / 3) }).reduce((a, s) => a + s.amount, 0)).toBe(total);
    }
  });
  it('shows what is paid, the next stage and what is due for it', () => {
    const p = progress(R(20000), SERVICE_TERMS, R(6000), parts);
    expect(p).toMatchObject({ paid: R(6000), next: 'design', dueNow: R(1000), outstanding: R(14000) });
    expect(progress(R(20000), SERVICE_TERMS, R(20000), parts)).toMatchObject({ next: null, dueNow: 0, outstanding: 0 });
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
