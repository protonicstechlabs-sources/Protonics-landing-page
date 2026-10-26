import type { APIRoute } from 'astro';
import { z } from 'astro/zod';
import { configured, serverDb, userDb } from '../../../lib/db';
import { account, readSheet, sheetIdFrom } from '../../../lib/google-sheets';
import { autoMap, FIELDS } from '../../../lib/lead-file';
import { readSettings, syncLeadSheet } from '../../../lib/lead-sheet';
import { json } from '../../../lib/server';

// Leads → Google Sheet panel (Admin v2 addendum, D104).
//   status: what is connected, the last sync, and the service account's email to share the sheet with
//   sync:   "Sync now" (staff who can add leads)
//   test:   read the headers of a sheet before saving (founders)
//   save:   keep the sheet, tab and column choices, then sync (founders)
const fieldNames = FIELDS.map(([f]) => f) as [string, ...string[]];
const body = z.discriminatedUnion('action', [
  z.object({ action: z.literal('status') }),
  z.object({ action: z.literal('sync') }),
  z.object({ action: z.literal('test'), link: z.string().max(500), tab: z.string().min(1).max(100) }),
  z.object({ action: z.literal('save'), link: z.string().max(500), tab: z.string().min(1).max(100), label: z.string().max(100).default(''),
    mapping: z.record(z.enum(fieldNames), z.string().max(200)) }),
  z.object({ action: z.literal('disconnect') }),
]);

export const POST: APIRoute = async ({ request }) => {
  if (!configured) return json({ error: 'The database is not connected yet.' }, 503);
  const me = userDb(request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '');
  const parsed = body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return json({ error: 'Please check the sheet link, the tab name and the columns.' }, 422);
  const p = parsed.data;
  const founder = ['test', 'save', 'disconnect'].includes(p.action);
  const { data: allowed } = await (founder ? me.rpc('is_founder') : me.rpc('has_perm', { area: 'enquiries', action: 'add' }));
  if (!allowed) return json({ error: founder ? 'Only the founders connect the sheet.' : 'You don’t have permission to add leads.' }, 403);
  const acc = account();

  if (p.action === 'test' || p.action === 'save') {
    const sheetId = sheetIdFrom(p.link);
    if (!sheetId) return json({ error: 'Paste the sheet’s link from the browser’s address bar.' }, 422);
    if (!acc) return json({ error: 'The Google service account isn’t set up yet. Follow docs/GOOGLE-SHEET-SYNC.md first.' }, 409);
    let headers: string[] = [], sample: string[][] = [];
    try { [headers = [], ...sample] = await readSheet(acc, sheetId, p.tab); } catch (e) { return json({ error: (e as Error).message }, 400); }
    if (p.action === 'test') return json({ headers, sample: sample.slice(0, 3), suggested: autoMap(headers) });
    if (!p.mapping.name || !headers.includes(p.mapping.name)) return json({ error: 'Choose which column holds the name.' }, 422);
    const mapping = Object.fromEntries(Object.entries(p.mapping).filter(([, h]) => h && headers.includes(h)));
    const { error } = await serverDb().from('app_settings').update({ value: { sheet_id: sheetId, tab: p.tab, label: p.label, mapping } }).eq('key', 'lead_sheet');
    if (error) return json({ error: 'Couldn’t save the sheet settings. Please try again.' }, 400);
  }
  if (p.action === 'disconnect') {
    await serverDb().from('app_settings').update({ value: null }).eq('key', 'lead_sheet');
  }
  if (p.action === 'sync' || p.action === 'save') await syncLeadSheet(acc);
  const { settings, status } = await readSettings();
  return json({ settings, status, service_email: acc?.client_email ?? null });
};
