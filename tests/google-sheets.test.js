// Google Sheet → Leads (Admin v2 addendum, D104) with Google and Supabase replaced by fakes. A real RSA key is
// generated here so the JWT signature is actually checked.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { account, readSheet, sheetIdFrom, signJwt } from '../src/lib/google-sheets';

let acc, publicKey;
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const pem = (der) => `-----BEGIN PRIVATE KEY-----\n${Buffer.from(der).toString('base64').match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----\n`;
beforeAll(async () => {
  const keys = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  publicKey = keys.publicKey;
  acc = account(JSON.stringify({ type: 'service_account', client_email: 'leads-reader@protonics.iam.gserviceaccount.com',
    private_key: pem(await crypto.subtle.exportKey('pkcs8', keys.privateKey)), private_key_id: 'x' }));
});
afterEach(() => vi.unstubAllGlobals());
const fromB64url = (s) => Uint8Array.from(Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));

describe('Google service account (read-only)', () => {
  it('reads the key file, and refuses anything else', () => {
    expect(acc.client_email).toBe('leads-reader@protonics.iam.gserviceaccount.com');
    expect(account('')).toBeNull();
    expect(account('{"client_email": "x"}')).toBeNull();
  });
  it('signs a JWT for the read-only Sheets scope that verifies with the public key', async () => {
    const jwt = await signJwt(acc, 1_800_000_000);
    const [h, c, sig] = jwt.split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url'))).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(JSON.parse(Buffer.from(c, 'base64url'))).toEqual({ iss: acc.client_email, scope: 'https://www.googleapis.com/auth/spreadsheets.readonly',
      aud: 'https://oauth2.googleapis.com/token', iat: 1_800_000_000, exp: 1_800_003_600 });
    expect(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, fromB64url(sig), new TextEncoder().encode(`${h}.${c}`))).toBe(true);
  });
  it('finds the sheet id in a link', () => {
    expect(sheetIdFrom('https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit#gid=0')).toBe('1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789');
    expect(sheetIdFrom('not a link')).toBeNull();
  });
  it('swaps the JWT for a token, reads the tab, and explains sharing and not-found errors', async () => {
    const seen = [];
    vi.stubGlobal('fetch', async (input, init = {}) => {
      const url = String(input);
      seen.push({ url, init });
      if (url === 'https://oauth2.googleapis.com/token') return reply({ access_token: 'ya29.test', expires_in: 3600 });
      if (url.includes('/values/Leads')) return reply({ values: [['Name', 'Phone'], ['Kavya', '9840144444'], ['Ravi']] });
      if (url.includes('/values/Private')) return reply({}, 403);
      return reply({}, 404);
    });
    expect(await readSheet(acc, 'sheet123456789012345678901', 'Leads')).toEqual([['Name', 'Phone'], ['Kavya', '9840144444'], ['Ravi', '']]);
    const token = seen.find((s) => s.url.includes('oauth2'));
    expect(new URLSearchParams(String(token.init.body)).get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    expect(new Headers(seen.find((s) => s.url.includes('/values/')).init.headers).get('authorization')).toBe('Bearer ya29.test');
    await expect(readSheet(acc, 'sheet123456789012345678901', 'Private')).rejects.toThrow(/shared with leads-reader@/);
    await expect(readSheet(acc, 'sheet123456789012345678901', 'Missing')).rejects.toThrow(/can’t find that sheet/);
  });
});

describe('sheet sync into Leads', () => {
  const run = async (values, dbRows, settings = { sheet_id: 'sheet123456789012345678901', tab: 'Leads', mapping: { name: 'Name', phone: 'Phone', email: 'Email', notes: 'Notes' } }) => {
    const { syncLeadSheet } = await import('../src/lib/lead-sheet');
    const sent = {};
    vi.stubGlobal('fetch', async (input, init = {}) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('oauth2.googleapis.com')) return reply({ access_token: 'ya29.test', expires_in: 3600 });
      if (url.includes('sheets.googleapis.com')) return values instanceof Error ? reply({}, 403) : reply({ values });
      if (url.includes('/rest/v1/app_settings') && (!init.method || init.method === 'GET')) return reply([{ key: 'lead_sheet', value: settings }, { key: 'lead_sheet_status', value: null }]);
      if (url.includes('/rest/v1/app_settings')) { sent.status = JSON.parse(init.body).value; return reply([]); }
      if (url.includes('/rpc/add_leads')) { sent.rpc = JSON.parse(init.body); return reply({ added: dbRows.filter((s) => s === 'ok').length, rows: dbRows.map((status) => ({ status })) }); }
      throw new Error(`unexpected fetch ${url}`);
    });
    return { result: await syncLeadSheet(acc), sent };
  };

  it('adds new rows as sheet leads with stable keys, counts ones already in Leads, and records the result', async () => {
    const { result, sent } = await run([['Name', 'Phone', 'Email', 'Notes'], ['Kavya', '9840144444', '', 'Wants a website'], ['Arun', '', 'arun@gmail.com', ''],
      ['', '9840100000', '', ''], ['Old lead', '9840155555', '', '']], ['ok', 'already_imported', 'duplicate']);
    expect(sent.rpc.p_source).toBe('sheet');
    expect(sent.rpc.p_rows.map((r) => [r.name, r.key, r.notes])).toEqual([['Kavya', 'p:9840144444', 'Wants a website'], ['Arun', 'e:arun@gmail.com', ''], ['Old lead', 'p:9840155555', '']]);
    expect(result).toMatchObject({ ok: true, added: 1, already: 2, skipped: 1, problems: [{ row: 4, problem: 'No name' }], error: null });
    expect(sent.status).toEqual(result);
  });
  it('a sharing problem is recorded as the error, and nothing is added', async () => {
    const { result, sent } = await run(new Error('403'), []);
    expect(result).toMatchObject({ ok: false, added: 0, error: expect.stringMatching(/isn’t shared with/) });
    expect(sent.rpc).toBeUndefined();
    expect(sent.status.error).toMatch(/isn’t shared/);
  });
  it('does nothing until a sheet is connected', async () => {
    const { result } = await run([], [], null);
    expect(result).toBeNull();
  });
});
