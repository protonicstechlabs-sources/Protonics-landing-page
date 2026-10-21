// Form parsing shared by the API routes. Pure, so it is unit-tested without a server.
import { z } from 'astro/zod';

const text = (max: number) => z.string().trim().max(max);
const email = z.string().trim().toLowerCase().max(254).regex(/^[^@\s]+@[^@\s]+\.[^@\s]+$/, 'Enter a valid email address.');

// The unticked-by-default "I agree to the Privacy Policy" box (DECISIONS D70). A browser sends "on" only when ticked.
const consent = z.literal('on', { message: 'Please tick to agree to the Privacy Policy.' }).transform(() => true);

// The form's datetime-local value has no time zone; Protonics schedules in IST (REQUIREMENTS §11).
export const istToIso = (local: string) => (local ? new Date(`${local}:00+05:30`).toISOString() : '');

export const NOTICE_HOURS = { call: 24, in_person: 36 } as const;

export const enquirySchema = z.object({
  name: text(120).min(1, 'Please enter your name.'),
  business: text(160).optional().default(''),
  email,
  phone: z.string().trim().regex(/^[0-9+()\s-]{7,20}$/, 'Enter a phone number with 7 to 20 digits.'),
  offering_ids: z.array(z.string().uuid('Please choose services from the list.')).max(30).default([]),
  description: text(4000).optional().default(''),
  meeting_type: z.enum(['call', 'in_person'], { message: 'Choose a call or an in-person meeting.' }),
  preferred_at: z.string().optional().default(''),
  flexible_window: text(200).optional().default(''),
  referral: text(200).optional().default(''),
  urgent: z.preprocess((v) => v === 'on' || v === 'true' || v === true, z.boolean()).default(false),
  consent,
}).superRefine((v, ctx) => {
  if (!v.preferred_at && !v.flexible_window) {
    ctx.addIssue({ code: 'custom', path: ['flexible_window'], message: 'Pick a time, or tell us when generally suits you.' });
  }
  if (v.preferred_at) {
    const at = Date.parse(istToIso(v.preferred_at));
    const hours = NOTICE_HOURS[v.meeting_type];
    if (Number.isNaN(at)) ctx.addIssue({ code: 'custom', path: ['preferred_at'], message: 'Enter a valid date and time.' });
    else if (at < Date.now() + hours * 3600e3) {
      ctx.addIssue({
        code: 'custom', path: ['preferred_at'],
        message: v.meeting_type === 'in_person'
          ? 'In-person meetings need at least 36 hours’ notice.'
          : 'Calls need at least 24 hours’ notice.',
      });
    }
  }
});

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
const BLANK = { name: '', email: '', phone: '' };

export function parseEnquiry(form: FormData) {
  const r = enquirySchema.safeParse({
    ...BLANK, ...Object.fromEntries(form),
    offering_ids: form.getAll('offering_ids').map(String),
  });
  return r.success
    ? { ok: true as const, data: { ...r.data, preferred_at: istToIso(r.data.preferred_at) } }
    : { ok: false as const, errors: fieldErrors(r.error) };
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
export function enquiryEmails(e: { name: string; business: string; email: string; phone: string; description: string;
  meeting_type: 'call' | 'in_person'; preferred_at: string; flexible_window: string }, services: string[]) {
  const when = e.preferred_at
    ? new Date(e.preferred_at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) + ' IST'
    : e.flexible_window;
  const meeting = `${e.meeting_type === 'in_person' ? 'In person (Chennai)' : 'Call'}, ${when}`;
  return {
    thanks: {
      subject: 'Thanks for contacting Protonics Tech Labs',
      text: `Hi ${e.name},\n\nThank you for reaching out to Protonics Tech Labs. We've received your request and will review it, then contact you.\n\n`
        + `Your preferred meeting: ${meeting}. We confirm meeting times with you personally.\n\nProtonics Tech Labs`,
    },
    urgent: {
      subject: `URGENT enquiry from ${e.name}${e.business ? ` (${e.business})` : ''}`,
      text: [`Name: ${e.name}`, `Business: ${e.business || '-'}`, `Email: ${e.email}`, `Phone: ${e.phone}`,
        `Services: ${services.join(', ') || '-'}`, `Meeting: ${meeting}`, '', e.description || '(no description)', '',
        'Open /admin to see all enquiries.'].join('\n'),
    },
  };
}
