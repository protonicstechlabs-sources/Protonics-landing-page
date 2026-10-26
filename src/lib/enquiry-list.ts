// Admin enquiries list order (Admin v2 FR-301). Pure, so it is unit-tested.
// An enquiry's meetings are its original or rescheduled time (preferred_at) plus any "one more meet" rows.
export type Listed<T> = T & { next: string | null; last: string | null };
type Enquiry = { id: string; preferred_at: string | null };
type Meeting = { enquiry_id: string; at: string };

const timesOf = (e: Enquiry, meetings: Meeting[]) =>
  [e.preferred_at, ...meetings.filter((m) => m.enquiry_id === e.id).map((m) => m.at)].filter((t): t is string => !!t);

export function nextMeeting(e: Enquiry, meetings: Meeting[], now = Date.now()) {
  return timesOf(e, meetings).filter((t) => Date.parse(t) >= now).sort()[0] ?? null;
}

// Upcoming: soonest first. Earlier: no meeting ahead, the most recent first; old time-window-only enquiries last.
export function orderEnquiries<T extends Enquiry>(rows: T[], meetings: Meeting[], now = Date.now()) {
  const listed: Listed<T>[] = rows.map((e) => ({ ...e, next: nextMeeting(e, meetings, now), last: timesOf(e, meetings).sort().at(-1) ?? null }));
  const upcoming = listed.filter((e) => e.next).sort((a, b) => a.next!.localeCompare(b.next!));
  const earlier = listed.filter((e) => !e.next).sort((a, b) => (b.last ?? '').localeCompare(a.last ?? ''));
  return { upcoming, earlier };
}

export const PAGE_SIZE = 25;
export const pageOf = <T>(list: T[], page: number) => list.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
