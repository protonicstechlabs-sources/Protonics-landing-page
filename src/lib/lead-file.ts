// Lead import (Admin v2 addendum, D103): read a .csv or .xlsx file in the browser, match its columns, check rows.
// No spreadsheet library: CSV is parsed here and .xlsx is unzipped with the platform's DecompressionStream.
// Formulas are never run; a cell gives its saved value. Text that a spreadsheet would treat as a formula is
// defused with a leading apostrophe, so exporting leads later can't run it (CSV injection). Pure: unit-tested.

export const MAX_BYTES = 5 * 1024 * 1024;
export const MAX_ROWS = 2000;
export type Lead = { name: string; phone: string; email: string; business: string; notes: string; referral: string };
export type Field = keyof Lead;
export const FIELDS: [Field, string][] = [['name', 'Name'], ['phone', 'Phone'], ['email', 'Email'], ['business', 'Business'], ['notes', 'Notes'], ['referral', 'Source']];

// ----- CSV (RFC 4180: quoted cells may hold commas, quotes and line breaks) -----
export function parseCsv(text: string): string[][] {
  const s = text.replace(/^﻿/, '');
  const sep = (s.split(/\r?\n/, 1)[0].match(/;/g)?.length ?? 0) > (s.split(/\r?\n/, 1)[0].match(/,/g)?.length ?? 0) ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((x) => x.trim())) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim())) rows.push(row);
  return rows;
}

// ----- XLSX: a zip of XML parts. Only the first worksheet's cell values are read. -----
async function unzip(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = bytes.length - 22;
  while (eocd >= 0 && view.getUint32(eocd, true) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error('This file isn’t a valid .xlsx file.');
  const files = new Map<string, () => Promise<string>>();
  let p = view.getUint32(eocd + 16, true);
  for (let n = view.getUint16(eocd + 10, true); n > 0; n--) {
    const method = view.getUint16(p + 10, true), size = view.getUint32(p + 20, true);
    const nameLen = view.getUint16(p + 28, true), extra = view.getUint16(p + 30, true), comment = view.getUint16(p + 32, true);
    const local = view.getUint32(p + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLen));
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const data = bytes.subarray(start, start + size);
    files.set(name, async () => {
      if (method === 0) return new TextDecoder().decode(data);
      if (method !== 8) throw new Error('This .xlsx file uses compression that can’t be read here. Save it again from Excel.');
      const stream = new Blob([new Uint8Array(data)]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return new Response(stream).text();
    });
    p += 46 + nameLen + extra + comment;
  }
  return files;
}
const xmlText = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&amp;/g, '&');
const texts = (xml: string) => [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => xmlText(m[1])).join('');
const colIndex = (ref: string) => [...ref.replace(/\d+$/, '')].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;

export async function readXlsx(bytes: Uint8Array): Promise<string[][]> {
  const files = await unzip(bytes);
  const shared = files.has('xl/sharedStrings.xml') ? [...(await files.get('xl/sharedStrings.xml')!()).matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => texts(m[1])) : [];
  // The first sheet in the workbook's order, through its relationship id.
  let sheetPath = 'xl/worksheets/sheet1.xml';
  if (files.has('xl/workbook.xml') && files.has('xl/_rels/workbook.xml.rels')) {
    const rid = (await files.get('xl/workbook.xml')!()).match(/<sheet\b[^>]*\br:id="([^"]+)"/)?.[1];
    const target = rid && (await files.get('xl/_rels/workbook.xml.rels')!()).match(new RegExp(`<Relationship\\b[^>]*Id="${rid}"[^>]*Target="([^"]+)"`))?.[1];
    if (target) sheetPath = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
  }
  const sheet = files.get(sheetPath);
  if (!sheet) throw new Error('This .xlsx file has no worksheet.');
  const rows: string[][] = [];
  for (const r of (await sheet()).matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const row: string[] = [];
    for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = c[1], body = c[2] ?? '';
      const at = colIndex(attrs.match(/\br="([A-Z]+\d+)"/)?.[1] ?? 'A1');
      const type = attrs.match(/\bt="([^"]+)"/)?.[1];
      const v = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];
      const value = type === 's' ? shared[Number(v)] ?? '' : type === 'inlineStr' ? texts(body) : v != null ? xmlText(v) : '';
      while (row.length < at) row.push('');
      row[at] = value;
    }
    if (row.some((x) => x.trim())) rows.push(row);
  }
  const width = Math.max(0, ...rows.map((r) => r.length));
  return rows.map((r) => [...r, ...Array(width - r.length).fill('')]);
}

export async function readLeadFile(fileName: string, bytes: Uint8Array) {
  if (bytes.byteLength > MAX_BYTES) throw new Error('The file is larger than 5 MB.');
  if (/\.csv$/i.test(fileName)) return parseCsv(new TextDecoder().decode(bytes));
  if (/\.xlsx$/i.test(fileName)) return readXlsx(bytes);
  throw new Error('Choose a .csv or .xlsx file (Excel: File → Save as → Excel workbook or CSV).');
}

// ----- Columns -----
const SYNONYMS: Record<Field, RegExp> = {
  name: /^(full\s*)?name$|^(customer|client|lead|contact)\s*name$/i,
  phone: /phone|mobile|whats\s*app|contact\s*(no|number)|^cell/i,
  email: /e-?\s*mail/i,
  business: /business|company|organi[sz]ation|firm|shop|brand/i,
  notes: /notes?$|remarks?|comments?|requirement|details/i,
  referral: /source|referr|heard|channel|campaign/i,
};
export function autoMap(headers: string[]): Partial<Record<Field, string>> {
  const out: Partial<Record<Field, string>> = {};
  for (const [field] of FIELDS) {
    const hit = headers.find((h) => SYNONYMS[field].test(h.trim()) && !Object.values(out).includes(h));
    if (hit) out[field] = hit;
  }
  return out;
}

// Text a spreadsheet would run as a formula gets a leading apostrophe. Phones like +91… are left alone.
const defuse = (v: string) => (/^[=+\-@\t\r]/.test(v) ? `'${v}` : v);

export function toLeads(table: string[][], mapping: Partial<Record<Field, string>>): (Lead & { row: number })[] {
  const [head, ...body] = table;
  if (body.length > MAX_ROWS) throw new Error(`The file has ${body.length} rows; import at most 2,000 at a time.`);
  const col = (f: Field) => (mapping[f] ? head.indexOf(mapping[f]!) : -1);
  const cols = Object.fromEntries(FIELDS.map(([f]) => [f, col(f)])) as Record<Field, number>;
  return body.map((r, i) => {
    const get = (f: Field) => (cols[f] >= 0 ? String(r[cols[f]] ?? '').trim() : '');
    return { row: i + 2, name: defuse(get('name')), phone: get('phone'), email: get('email').toLowerCase(),
      business: defuse(get('business')), notes: defuse(get('notes')), referral: defuse(get('referral')) };
  });
}

// ----- Checks in the browser (the server checks again, and also against existing leads and customers) -----
export const phoneKey = (p: string) => p.replace(/\D/g, '').slice(-10);
export function checkRows(leads: (Lead & { row: number })[]) {
  const byEmail = new Map<string, number>(), byPhone = new Map<string, number>();
  return leads.map((l) => {
    const problem =
      !l.name ? 'No name'
      : !l.email && !l.phone ? 'No phone or email'
      : l.name.length > 120 || l.business.length > 160 || l.referral.length > 200 || l.notes.length > 20000 ? 'Too long'
      : l.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(l.email) ? 'Email isn’t valid'
      : l.phone && !/^[0-9+()\s-]{7,20}$/.test(l.phone) ? 'Phone isn’t valid'
      : l.email && byEmail.has(l.email) ? `Same email as row ${byEmail.get(l.email)}`
      : l.phone && phoneKey(l.phone).length >= 7 && byPhone.has(phoneKey(l.phone)) ? `Same phone as row ${byPhone.get(phoneKey(l.phone))}`
      : null;
    if (!problem) {
      if (l.email) byEmail.set(l.email, l.row);
      if (l.phone && phoneKey(l.phone).length >= 7) byPhone.set(phoneKey(l.phone), l.row);
    }
    return { ...l, problem };
  });
}

// A Google Sheet row's identity: its email, else its phone, else name and business. Moving rows keeps it.
export const sheetKey = (l: Partial<Lead>) =>
  l.email ? `e:${l.email.trim().toLowerCase()}` : l.phone && phoneKey(l.phone) ? `p:${phoneKey(l.phone)}`
    : `n:${(l.name ?? '').trim().toLowerCase()}|${(l.business ?? '').trim().toLowerCase()}`;
