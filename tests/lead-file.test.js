import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { autoMap, checkRows, MAX_ROWS, parseCsv, readLeadFile, readXlsx, sheetKey, toLeads } from '../src/lib/lead-file';

const fixture = (f) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url));

describe('reading lead files (Admin v2 addendum: import)', () => {
  it('reads CSV with quotes, commas and line breaks inside cells, and a BOM', () => {
    const t = parseCsv(fixture('leads.csv').toString('utf8'));
    expect(t[0]).toEqual(['Name', 'Phone', 'Email', 'Business Name', 'Notes', 'Source']);
    expect(t[1]).toEqual(['Priya, R', '98400 11111', 'priya@cafe.test', 'Priya Cafe', 'Met at expo\nwants a bot', 'JustDial']);
    expect(t).toHaveLength(7);
  });

  it('reads XLSX: shared, rich and inline text, numbers, saved formula results; never runs formulas; skips empty rows', async () => {
    const t = await readXlsx(new Uint8Array(fixture('leads.xlsx')));
    expect(t[0]).toEqual(['Name', 'Phone', 'Email', 'Business', 'Notes', 'Lead source']);
    expect(t[1]).toEqual(['Kavya', '9840144444', '', 'Kavya Clinic', 'Two words & more', 'Walk-in']);
    expect(t[2]).toEqual(['Inline Ravi', '', 'ravi@x.test', '', '', '']);   // the formula's saved result, not the formula
    expect(t).toHaveLength(4);
  });

  it('picks the reader from the file name and refuses other types', async () => {
    expect((await readLeadFile('leads.csv', new Uint8Array(fixture('leads.csv'))))[0][0]).toBe('Name');
    expect((await readLeadFile('Leads.XLSX', new Uint8Array(fixture('leads.xlsx'))))[1][0]).toBe('Kavya');
    await expect(readLeadFile('leads.xls', new Uint8Array(4))).rejects.toThrow(/\.csv or \.xlsx/);
  });

  it('matches common column names', () => {
    expect(autoMap(['Full Name', 'Mobile No', 'E-mail', 'Company', 'Remarks', 'Lead Source'])).toEqual(
      { name: 'Full Name', phone: 'Mobile No', email: 'E-mail', business: 'Company', notes: 'Remarks', referral: 'Lead Source' });
    expect(autoMap(['Something', 'Else'])).toEqual({});
  });

  it('defuses text that a spreadsheet would run as a formula, but keeps phone numbers', () => {
    const t = parseCsv(fixture('leads.csv').toString('utf8'));
    const leads = toLeads(t, autoMap(t[0]));
    expect(leads[5]).toMatchObject({ name: "'=HYPERLINK(\"http://x\")", business: "'@risky", notes: "'-2+3", phone: '98400 33333' });
    expect(leads[2].phone).toBe('+91-98400-11111');
  });

  it('checks rows before sending: name, a contact, formats, duplicates inside the file', () => {
    const t = parseCsv(fixture('leads.csv').toString('utf8'));
    const checked = checkRows(toLeads(t, autoMap(t[0])));
    expect(checked.map((r) => [r.row, r.problem])).toEqual([
      [2, null], [3, null], [4, 'Same phone as row 2'], [5, 'No name'], [6, 'Email isn’t valid'], [7, null]]);
  });

  it('caps a file at 2,000 rows', () => {
    const rows = [['Name', 'Phone'], ...Array.from({ length: MAX_ROWS + 1 }, (_, i) => [`L${i}`, `98400${String(i).padStart(5, '0')}`])];
    expect(() => toLeads(rows, { name: 'Name', phone: 'Phone' })).toThrow(/2,000/);
  });

  it('gives each sheet row a key that stays the same when rows move', () => {
    expect(sheetKey({ name: 'A', email: 'A@X.test', phone: '' })).toBe('e:a@x.test');
    expect(sheetKey({ name: 'A', email: '', phone: '+91 98400-11111' })).toBe('p:9840011111');
    expect(sheetKey({ name: 'Priya', business: 'Cafe', email: '', phone: '' })).toBe('n:priya|cafe');
  });
});
