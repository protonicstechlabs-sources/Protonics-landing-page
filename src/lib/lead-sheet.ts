// Google Sheet → Leads (Admin v2 addendum, D104). Every 15 minutes (cron) and on "Sync now": new rows become leads,
// once each (a row's key is its email, else phone, else name and business, so moving rows changes nothing).
// Existing leads are never changed, so Sai's notes are never overwritten, and rows deleted from the sheet stay
// in Leads. The result (time, counts, problems, error) is kept in app_settings.lead_sheet_status for the Leads tab.
import { serverDb } from './db';
import { offlineProblem } from './email-check';
import { account, readSheet, type Account } from './google-sheets';
import { checkRows, MAX_ROWS, sheetKey, toLeads, type Field } from './lead-file';

export type SheetSettings = { sheet_id: string; tab: string; label?: string; mapping: Partial<Record<Field, string>> };
export type SheetStatus = { last_sync_at: string; ok: boolean; added: number; already: number; skipped: number;
  problems: { row: number; problem: string }[]; error: string | null };

const PROBLEM: Record<string, string> = { name_missing: 'No name', contact_missing: 'No phone or email',
  bad_email: 'Email isn’t valid', bad_phone: 'Phone isn’t valid', too_long: 'Too long' };

export async function readSettings() {
  const { data } = await serverDb().from('app_settings').select('key, value').in('key', ['lead_sheet', 'lead_sheet_status']);
  const get = (k: string) => data?.find((r) => r.key === k)?.value ?? null;
  return { settings: get('lead_sheet') as SheetSettings | null, status: get('lead_sheet_status') as SheetStatus | null };
}

export async function syncLeadSheet(acc: Account | null = account()): Promise<SheetStatus | null> {
  const db = serverDb();
  const { settings } = await readSettings();
  if (!settings?.sheet_id) return null;   // not connected yet
  const status: SheetStatus = { last_sync_at: new Date().toISOString(), ok: false, added: 0, already: 0, skipped: 0, problems: [], error: null };
  try {
    if (!acc) throw new Error('The Google service account isn’t set up yet (GOOGLE_SERVICE_ACCOUNT, see docs/GOOGLE-SHEET-SYNC.md).');
    const table = await readSheet(acc, settings.sheet_id, settings.tab);
    for (let start = 1; start < table.length; start += MAX_ROWS) {   // an empty sheet simply adds nothing
      const checked = checkRows(toLeads([table[0], ...table.slice(start, start + MAX_ROWS)], settings.mapping)).map((l) => ({ ...l, row: l.row + start - 1 }));
      const good = checked.filter((l) => !l.problem && !(l.email && offlineProblem(l.email)));
      for (const l of checked) if (!good.includes(l)) status.problems.push({ row: l.row, problem: l.problem ?? 'Email can’t receive mail' });
      if (!good.length) continue;
      const { data, error } = await db.rpc('add_leads', {
        p_rows: good.map(({ row: _r, problem: _p, ...l }) => ({ ...l, key: sheetKey(l) })),
        p_source: 'sheet', p_detail: settings.label || `Google Sheet / ${settings.tab}`, p_dry_run: false,
      });
      if (error) throw new Error('The database refused the new leads. Try Sync now again.');
      status.added += data.added;
      (data.rows as { status: string }[]).forEach((r, i) => {
        if (r.status === 'already_imported' || r.status === 'duplicate') status.already++;   // already in Leads or a client
        else if (r.status !== 'ok') status.problems.push({ row: good[i].row, problem: PROBLEM[r.status] ?? r.status });
      });
    }
    status.skipped = status.problems.length;
    status.problems = status.problems.slice(0, 20);
    status.ok = true;
  } catch (e) {
    status.error = (e as Error).message;
    console.error('lead sheet sync failed:', status.error);   // a plain message: never the key or row contents
  }
  await db.from('app_settings').update({ value: status }).eq('key', 'lead_sheet_status');
  return status;
}
