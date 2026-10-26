import { describe, expect, it } from 'vitest';
import { nextMeeting, orderEnquiries, pageOf } from '../src/lib/enquiry-list';
import { finalAmount, statusLabel, STATUS_CHOICES } from '../src/lib/money';

const NOW = Date.parse('2026-10-26T06:00:00Z');
const e = (id, preferred_at, extra = {}) => ({ id, name: id, preferred_at, flexible_window: null, created_at: '2026-10-01T00:00:00Z', ...extra });

describe('enquiry list order (Admin v2 FR-301)', () => {
  it('uses the next upcoming meeting across the original time, reschedules and extra meetings', () => {
    const meetings = [{ enquiry_id: 'a', at: '2026-10-27T05:00:00Z' }, { enquiry_id: 'a', at: '2026-10-25T05:00:00Z' }];
    expect(nextMeeting(e('a', '2026-10-29T05:00:00Z'), meetings, NOW)).toBe('2026-10-27T05:00:00Z');
    expect(nextMeeting(e('b', '2026-10-20T05:00:00Z'), [], NOW)).toBeNull();
  });
  it('lists upcoming soonest first; past ones go to Earlier, latest first; time-window-only enquiries last', () => {
    const rows = [e('past-old', '2026-09-01T05:00:00Z'), e('later', '2026-11-05T05:00:00Z'), e('window', null, { flexible_window: 'evenings' }),
      e('soon', '2026-10-27T05:00:00Z'), e('past-new', '2026-10-20T05:00:00Z'), e('moved-up', '2026-12-01T05:00:00Z'),
      e('imported-old', null, { created_at: '2026-10-01T00:00:00Z' }), e('imported-new', null, { created_at: '2026-10-25T00:00:00Z' })];
    const meetings = [{ enquiry_id: 'moved-up', at: '2026-10-28T05:00:00Z' }];
    const { upcoming, none, earlier } = orderEnquiries(rows, meetings, NOW);
    expect(upcoming.map((r) => r.id)).toEqual(['soon', 'moved-up', 'later']);
    expect(none.map((r) => r.id)).toEqual(['imported-new', 'imported-old']);   // added or imported leads: no meeting yet, newest first
    expect(earlier.map((r) => r.id)).toEqual(['past-new', 'past-old', 'window']);
    expect(upcoming[1].next).toBe('2026-10-28T05:00:00Z');
  });
  it('pages 25 at a time', () => {
    const list = Array.from({ length: 60 }, (_, i) => i);
    expect(pageOf(list, 0)).toHaveLength(25);
    expect(pageOf(list, 2)).toEqual([50, 51, 52, 53, 54, 55, 56, 57, 58, 59]);
    expect(pageOf(list, 9)).toEqual([]);
  });
});

describe('project setup money (Admin v2 FR-303, FR-604)', () => {
  it('final = quoted − quoted × discount%, to the paisa, like the database', () => {
    expect(finalAmount(1000000, 12.5)).toBe(875000);
    expect(finalAmount(1000000, 0)).toBe(1000000);
    expect(finalAmount(1000000, 100)).toBe(0);
    expect(finalAmount(333333, 33.33)).toBe(333333 - Math.round(333333 * 33.33 / 100));
  });
});

describe('project statuses (D95)', () => {
  it('offers the new statuses, with Delivered starting the trial', () => {
    expect(STATUS_CHOICES.map(([v]) => v)).toEqual(['proposal', 'approved', 'design_approved', 'trial', 'successful', 'refund_requested']);
    expect(statusLabel('trial')).toBe('Delivered: ongoing trial');
    expect(statusLabel('refund_requested')).toBe('Applied for cancellation and refund');
  });
  it('still names the old statuses until 0012 moves them', () => {
    expect(statusLabel('active')).toBe('Active (old status)');
    expect(statusLabel('unknown')).toBe('unknown');
  });
});
