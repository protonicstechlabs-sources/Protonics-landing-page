// Meeting times, shared by the server and the enquiry form's browser script (no zod, so it stays tiny there).
// Protonics schedules in IST (REQUIREMENTS §11): a picked "2026-11-02T10:00" is 10:00 in India.
export const istToIso = (local: string) => (local ? new Date(`${local}:00+05:30`).toISOString() : '');

// "Sat 24 Oct, 3:00 PM – 3:30 PM IST": a meeting shown as its 30-minute slot (FR-204), for the form and the emails.
export function meetingRange(iso: string) {
  const start = new Date(iso), end = new Date(start.getTime() + 30 * 60e3);
  const day = (d: Date) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short' }).format(d).replace(',', '');
  const time = (d: Date) => new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true }).format(d);
  return day(start) === day(end) ? `${day(start)}, ${time(start)} – ${time(end)} IST` : `${day(start)}, ${time(start)} – ${day(end)}, ${time(end)} IST`;
}
