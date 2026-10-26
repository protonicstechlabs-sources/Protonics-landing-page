import type { APIRoute } from 'astro';
import { z } from 'astro/zod';
import { configured, userDb } from '../../../lib/db';
import { checkEmail, isKnownProvider, offlineProblem } from '../../../lib/email-check';
import { json } from '../../../lib/server';

// Add leads by hand or import them from a file (Admin v2 addendum, D103). The browser read the file and checked
// the rows; this checks every row again, and add_leads in the database checks the permission (enquiries:add) and
// duplicates against existing leads and customers. dry_run answers per row without writing anything.
const DNS_DOMAINS = 12; // a Worker may make only so many outside requests per call; the rest are checked offline

const row = z.object({
  row: z.number().int().min(1),
  name: z.string().max(120), phone: z.string().max(20).default(''), email: z.string().max(254).default(''),
  business: z.string().max(160).default(''), notes: z.string().max(20000).default(''), referral: z.string().max(200).default(''),
});
const body = z.object({
  rows: z.array(row).min(1).max(2000),
  source: z.enum(['manual', 'import']),
  detail: z.string().max(200).default(''),
  dry_run: z.boolean().default(false),
});

export const POST: APIRoute = async ({ request }) => {
  if (!configured) return json({ error: 'The database is not connected yet.' }, 503);
  const token = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
  if (!token) return json({ error: 'Please sign in again.' }, 401);
  if (Number(request.headers.get('content-length') ?? 0) > 6_000_000) return json({ error: 'Too much at once. Import at most 2,000 rows.' }, 413);
  const parsed = body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return json({ error: 'Some rows are too long or missing a name. Check the file and try again.' }, 422);
  const { rows, source, detail, dry_run } = parsed.data;

  // Email: format and disposable domains for every row; a mail-server lookup for a limited number of unknown domains.
  const verdict = new Map<string, string | null>();
  const lookups: string[] = [];
  for (const e of new Set(rows.map((r) => r.email.trim().toLowerCase()).filter(Boolean))) {
    const problem = offlineProblem(e);
    verdict.set(e, problem);
    const domain = e.slice(e.lastIndexOf('@') + 1);
    if (!problem && !isKnownProvider(e) && !lookups.some((x) => x.endsWith(`@${domain}`)) && lookups.length < DNS_DOMAINS) lookups.push(e);
  }
  const looked = await Promise.all(lookups.map(async (e) => [e, await checkEmail(e)] as const));
  for (const [e, r] of looked) if (!r.ok) for (const k of verdict.keys()) if (k.endsWith(e.slice(e.lastIndexOf('@')))) verdict.set(k, r.error);

  const status: (string | null)[] = rows.map((r) => (r.email && verdict.get(r.email.trim().toLowerCase()) ? 'bad_email' : null));
  const send = rows.filter((_, i) => !status[i]);
  let added = 0;
  if (send.length) {
    const { data, error } = await userDb(token).rpc('add_leads', {
      p_rows: send.map(({ row: _row, ...r }) => r), p_source: source, p_detail: detail, p_dry_run: dry_run,
    });
    if (error) {
      return error.message.includes('not_allowed') ? json({ error: 'You don’t have permission to add leads.' }, 403)
        : json({ error: 'Couldn’t add the leads. Please try again.' }, 400);
    }
    added = data.added;
    let k = 0;
    status.forEach((s, i) => { if (!s) status[i] = data.rows[k++].status; });
  }
  return json({ added, rows: rows.map((r, i) => ({ row: r.row, status: status[i] })) });
};
