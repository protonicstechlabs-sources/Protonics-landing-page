// Form parsing shared by the API routes. Pure, so it is unit-tested without a server.
import { dialCode, toE164 } from './phone';
import { z } from 'astro/zod';
import { istToIso, meetingRange } from './meeting';
import { cleanCode } from './login-code';
import { passwordProblem } from './password';
export { istToIso, meetingRange };

const text = (max: number) => z.string().trim().max(max);
const email = z.string().trim().toLowerCase().max(254).regex(/^[^@\s]+@[^@\s]+\.[^@\s]+$/, 'Enter a valid email address.');

// The unticked-by-default "I agree to the Privacy Policy" box (DECISIONS D70). A browser sends "on" only when ticked.
const consent = z.literal('on', { message: 'Please tick to agree to the Privacy Policy.' }).transform(() => true);


export const NOTICE_HOURS = { call: 24, online: 24, in_person: 36 } as const;
const NOTICE_TEXT = {
  call: 'Calls and online meetings need at least 24 hours’ notice.',
  online: 'Calls and online meetings need at least 24 hours’ notice.',
  in_person: 'In-person meetings need at least 36 hours’ notice.',
};

// One exact date and time from the pickers (Admin v2 FR-202): "2026-11-02" + "10:00", read as IST.
const DAY = /^\d{4}-\d{2}-\d{2}$/, TIME = /^\d{2}:\d{2}$/;
const picked = (date = '', time = '') => (DAY.test(date) && TIME.test(time) ? Date.parse(istToIso(`${date}T${time}`)) : NaN);

export const enquirySchema = z.object({
  name: text(120).min(1, 'Please enter your name.'),
  business: text(160).optional().default(''),
  email,
  phone: z.string().regex(/^\+[1-9]\d{7,14}$/, 'Enter a phone number.'),   // E.164, joined in parseEnquiry
  offering_ids: z.array(z.string().uuid('Please choose services from the list.')).max(30).default([]),
  description: text(4000).optional().default(''),
  requirements: text(4000).min(1, 'Please list your requirements.'),
  meeting_type: z.enum(['call', 'online', 'in_person'], { message: 'Choose a call, an online meeting or an in-person meeting.' }),
  meeting_date: z.string().optional().default(''),
  meeting_time: z.string().optional().default(''),
  call_date: z.string().optional().default(''),
  call_time: z.string().optional().default(''),
  referral: text(200).optional().default(''),
  urgent: z.preprocess((v) => v === 'on' || v === 'true' || v === true, z.boolean()).default(false),
  consent,
}).superRefine((v, ctx) => {
  const at = picked(v.meeting_date, v.meeting_time);
  if (Number.isNaN(at)) ctx.addIssue({ code: 'custom', path: ['meeting_date'], message: 'Choose a date and a time.' });
  else if (at < Date.now() + NOTICE_HOURS[v.meeting_type] * 3600e3) ctx.addIssue({ code: 'custom', path: ['meeting_date'], message: NOTICE_TEXT[v.meeting_type] });
  if (v.meeting_type !== 'in_person') return;
  // In person: a short call first to confirm the place and time (FR-203).
  const call = picked(v.call_date, v.call_time);
  if (Number.isNaN(call)) ctx.addIssue({ code: 'custom', path: ['call_date'], message: 'Choose a date and a time for the short call.' });
  else if (call < Date.now() + 24 * 3600e3) ctx.addIssue({ code: 'custom', path: ['call_date'], message: 'The call needs at least 24 hours’ notice.' });
  else if (!Number.isNaN(at) && call >= at) ctx.addIssue({ code: 'custom', path: ['call_date'], message: 'The call needs to be before the meeting.' });
}).transform(({ meeting_date, meeting_time, call_date, call_time, ...v }) => ({
  ...v,
  preferred_at: istToIso(`${meeting_date}T${meeting_time}`),
  call_slot_at: v.meeting_type === 'in_person' ? istToIso(`${call_date}T${call_time}`) : '',
}));


export const reviewSchema = z.object({
  name: text(80).min(1, 'Please enter your name.'),
  email,
  rating: z.coerce.number({ message: 'Choose a star rating.' }).int().min(1, 'Choose a star rating.').max(5),
  body: text(2000).min(1, 'Please write a few words.'),
  work_post_id: z.string().uuid().optional().or(z.literal('')).default(''),
  offering_id: z.string().uuid().optional().or(z.literal('')).default(''),
  consent,
});

// /privacy/request (DECISIONS D71).
export const privacyRequestSchema = z.object({
  email,
  kind: z.enum(['delete', 'withdraw'], { message: 'Choose what you want us to do.' }),
});

// A field left out of the request counts as empty, so it gets the same plain message as an empty one.
const BLANK = { name: '', email: '', phone: '', requirements: '' };

export function parseEnquiry(form: FormData) {
  // The country picker and the number become one E.164 phone (D113); its own message says what to fix.
  const ph = toE164(dialCode(form.get('phone_cc') as string | null), String(form.get('phone') ?? ''));
  const r = enquirySchema.safeParse({
    ...BLANK, ...Object.fromEntries(form), phone: ph.phone,
    offering_ids: form.getAll('offering_ids').map(String),
  });
  const phone = ph.problem ? { phone: ph.problem } : {};
  if (r.success && !ph.problem) return { ok: true as const, data: r.data };
  return { ok: false as const, errors: { ...(r.success ? {} : fieldErrors(r.error)), ...phone } };
}

export function parseReview(form: FormData) {
  const r = reviewSchema.safeParse({ ...BLANK, body: '', ...Object.fromEntries(form) });
  return r.success ? { ok: true as const, data: r.data } : { ok: false as const, errors: fieldErrors(r.error) };
}

// /forgot-password (DECISIONS D83).
export function parseForgot(form: FormData) {
  const r = z.object({ email }).safeParse({ email: '', ...Object.fromEntries(form) });
  return r.success ? { ok: true as const, data: r.data } : { ok: false as const, errors: fieldErrors(r.error) };
}

// Password reset by code (DECISIONS D133): the email, the 6-digit code and the new password twice.
export function parseReset(form: FormData) {
  const f = { email: '', code: '', password: '', again: '', ...Object.fromEntries(form) } as Record<string, string>;
  const r = z.object({ email, code: z.string().transform(cleanCode).pipe(z.string().length(6, 'Enter the 6-digit code from the email.')) }).safeParse(f);
  const errors = r.success ? {} : fieldErrors(r.error);
  const problem = passwordProblem(String(f.password), String(f.again));
  if (problem) errors.password = problem;
  return r.success && !problem ? { ok: true as const, data: { ...r.data, password: String(f.password) } } : { ok: false as const, errors };
}

export function parsePrivacyRequest(form: FormData) {
  const r = privacyRequestSchema.safeParse(Object.fromEntries(form));
  return r.success ? { ok: true as const, data: r.data } : { ok: false as const, errors: fieldErrors(r.error) };
}

function fieldErrors(e: z.ZodError) {
  const out: Record<string, string> = {};
  for (const i of e.issues) out[String(i.path[0] ?? 'form')] ??= i.message;
  return out;
}

// Only same-site relative paths, so /login?next= can't bounce visitors to another site.
export const safeNext = (next: string | null) => (next && /^\/(?!\/)[^\s\\]*$/.test(next) ? next : '/');

// Email wording for an enquiry. Pure so tests can read it.
export function enquiryEmails(e: { name: string; business: string; email: string; phone: string; description: string; requirements: string;
  meeting_type: 'call' | 'online' | 'in_person'; preferred_at: string; call_slot_at: string }, services: string[]) {
  const kind = { call: 'Call', online: 'Online meeting', in_person: 'In person (Chennai)' }[e.meeting_type];
  const meeting = `${kind}, ${meetingRange(e.preferred_at)}`;
  const call = e.call_slot_at ? `Short call to confirm the location and time: ${meetingRange(e.call_slot_at)}.` : '';
  return {
    thanks: {
      subject: 'Thanks for contacting Protonics Tech Labs',
      text: `Hi ${e.name},\n\nThank you for reaching out to Protonics Tech Labs. We've received your request and will review it, then contact you.\n\n`
        + `Your preferred meeting: ${meeting}.${call ? `\n${call}` : ''}\nWe confirm meeting times with you personally.\n\nProtonics Tech Labs`,
    },
    urgent: {
      subject: `URGENT enquiry from ${e.name}${e.business ? ` (${e.business})` : ''}`,
      text: [`Name: ${e.name}`, `Business: ${e.business || '-'}`, `Email: ${e.email}`, `Phone: ${e.phone}`,
        `Services: ${services.join(', ') || '-'}`, `Meeting: ${meeting}`, ...(call ? [call] : []), '',
        'Requirements:', e.requirements, '', 'The problem:', e.description || '(not given)', '',
        'Open /admin to see all enquiries.'].join('\n'),
    },
  };
}
