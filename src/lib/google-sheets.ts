// Read-only Google Sheets access with a service account (Admin v2 addendum, D104). No library: the sign-in token
// is a JWT signed with the account's private key (RS256, WebCrypto) and swapped for a one-hour access token with
// the read-only Sheets scope. The key lives only in the Worker's secret GOOGLE_SERVICE_ACCOUNT; it is never logged
// or sent anywhere but Google. The sheet itself stays private: it is shared with the account's email as Viewer.
import { env } from 'cloudflare:workers';

export type Account = { client_email: string; private_key: string };
const SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

export function account(raw = (env as Record<string, string | undefined>).GOOGLE_SERVICE_ACCOUNT): Account | null {
  try {
    const a = JSON.parse(raw ?? '');
    return typeof a.client_email === 'string' && typeof a.private_key === 'string' ? { client_email: a.client_email, private_key: a.private_key } : null;
  } catch { return null; }
}

const b64url = (data: ArrayBuffer | Uint8Array | string) => {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data instanceof ArrayBuffer ? data : data.buffer);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export async function signJwt(a: Account, now = Math.floor(Date.now() / 1000)) {
  const der = Uint8Array.from(atob(a.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify({
    iss: a.client_email, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 }))}`;
  return `${unsigned}.${b64url(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned)))}`;
}

let cached: { email: string; token: string; until: number } | null = null;
export async function accessToken(a: Account) {
  if (cached && cached.email === a.client_email && cached.until > Date.now()) return cached.token;
  const res = await fetch(TOKEN_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: await signJwt(a) }) });
  if (!res.ok) throw new Error('Google refused the service account key. Check GOOGLE_SERVICE_ACCOUNT (see docs/GOOGLE-SHEET-SYNC.md).');
  const j = (await res.json()) as { access_token: string; expires_in: number };
  cached = { email: a.client_email, token: j.access_token, until: Date.now() + (j.expires_in - 60) * 1000 };
  return j.access_token;
}

// "https://docs.google.com/spreadsheets/d/<id>/edit#gid=0", or the id itself.
export const sheetIdFrom = (link: string) =>
  link.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,})/)?.[1] ?? (/^[a-zA-Z0-9_-]{20,}$/.test(link.trim()) ? link.trim() : null);

export async function readSheet(a: Account, sheetId: string, tab: string): Promise<string[][]> {
  const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(tab)}?majorDimension=ROWS`,
    { headers: { authorization: `Bearer ${await accessToken(a)}` } });
  if (res.status === 403) throw new Error(`The sheet isn’t shared with ${a.client_email}. Share it with that address as Viewer.`);
  if (res.status === 404 || res.status === 400) throw new Error('Google can’t find that sheet or tab. Check the link and the tab name.');
  if (!res.ok) throw new Error(`Google Sheets answered ${res.status}. Try again later.`);
  const rows = ((await res.json()) as { values?: string[][] }).values ?? [];
  const width = Math.max(0, ...rows.map((r) => r.length));
  return rows.map((r) => [...r.map(String), ...Array(width - r.length).fill('')]);
}
