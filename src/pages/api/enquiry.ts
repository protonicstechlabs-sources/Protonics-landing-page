import type { APIRoute } from 'astro';
import { configured, serverDb } from '../../lib/db';
import { checkEmail } from '../../lib/email-check';
import { NOT_A_FORM, readForm, clientIp, dbMessage, humanCheck, ipHash, json, sendEmail } from '../../lib/server';
import { enquiryEmails, parseEnquiry } from '../../lib/validate';

export const POST: APIRoute = async ({ request, locals }) => {
  if (!configured) return json({ error: 'Enquiries are not connected yet. Please use WhatsApp for now.' }, 503);
  const form = await readForm(request);
  if (!form) return NOT_A_FORM();
  const parsed = parseEnquiry(form);
  if (!parsed.ok) return json({ errors: parsed.errors }, 422);
  const ip = clientIp(request);
  if (!(await humanCheck(form, ip))) return json({ error: 'Please complete the “I am human” check and try again.' }, 400);
  const checked = await checkEmail(parsed.data.email); // after the human check, so bots can't use us for DNS lookups
  if (!checked.ok) return json({ errors: { email: checked.error } }, 422);

  const db = serverDb();
  const { error } = await db.rpc('submit_enquiry', { p: parsed.data, p_ip_hash: await ipHash(ip) });
  if (error) return json({ error: dbMessage(error.message) }, error.message.includes('rate_limited') ? 429 : 400);

  // Emails never block or fail the enquiry: it is already saved and shows in /admin either way.
  const e = parsed.data;
  locals.cfContext?.waitUntil((async () => {
    const { data: picked } = e.offering_ids.length ? await db.from('offerings').select('name').in('id', e.offering_ids) : { data: [] };
    const mail = enquiryEmails(e, (picked ?? []).map((o) => o.name));
    await sendEmail(e.email, mail.thanks.subject, mail.thanks.text, true);
    if (e.urgent) {
      const { data: founders } = await db.rpc('founder_emails');
      const to = (founders ?? []).map((f: string | { founder_emails: string }) => (typeof f === 'string' ? f : f.founder_emails));
      if (to.length) await sendEmail(to, mail.urgent.subject, mail.urgent.text);
    }
  })().catch(() => {}));
  return json({ ok: true });
};
