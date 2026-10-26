// Admin enquiries list order (Admin v2 FR-301). Pure, so it is unit-tested.
// An enquiry's meetings are its original or rescheduled time (preferred_at) plus any "one more meet" rows.
export type Listed<T> = T & { next: string | null; last: string | null };
type Enquiry = { id: string; preferred_at: string | null; flexible_window?: string | null; created_at?: string };
type Meeting = { enquiry_id: string; at: string };

const timesOf = (e: Enquiry, meetings: Meeting[]) =>
  [e.preferred_at, ...meetings.filter((m) => m.enquiry_id === e.id).map((m) => m.at)].filter((t): t is string => !!t);

export function nextMeeting(e: Enquiry, meetings: Meeting[], now = Date.now()) {
  return timesOf(e, meetings).filter((t) => Date.parse(t) >= now).sort()[0] ?? null;
}

// Upcoming: soonest first. No meeting yet (leads added by hand, imported or from the sheet): newest first.
// Earlier: meetings all in the past, the most recent first; old time-window-only website enquiries last.
export function orderEnquiries<T extends Enquiry>(rows: T[], meetings: Meeting[], now = Date.now()) {
  const listed: Listed<T>[] = rows.map((e) => ({ ...e, next: nextMeeting(e, meetings, now), last: timesOf(e, meetings).sort().at(-1) ?? null }));
  const upcoming = listed.filter((e) => e.next).sort((a, b) => a.next!.localeCompare(b.next!));
  const none = listed.filter((e) => !e.last && !e.flexible_window).sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''));
  const earlier = listed.filter((e) => !e.next && (e.last || e.flexible_window)).sort((a, b) => (b.last ?? '').localeCompare(a.last ?? ''));
  return { upcoming, none, earlier };
}

export const PAGE_SIZE = 25;
export const pageOf = <T>(list: T[], page: number) => list.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
