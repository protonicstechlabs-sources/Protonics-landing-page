// "Make sure the email exists" (Admin v2 FR-103, D94). Nobody can prove a mailbox exists without sending to it
// (that comes with the domain move, when customer emails turn on); this refuses what clearly can't receive mail:
// bad format, disposable domains, and domains with no mail server. Only the domain is sent to DNS, never the
// address. If DNS is down or slow, the email is accepted (fail open).
import list from './disposable-domains.txt?raw';

export const CANT_RECEIVE = 'This email address can’t receive mail. Please check it.';
export type EmailCheck = { ok: true } | { ok: false; error: string };

const LOCAL = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i;
const DOMAIN = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

export function wellFormed(email: string) {
  const at = email.lastIndexOf('@');
  const local = email.slice(0, at), domain = email.slice(at + 1);
  return at > 0 && email.length <= 254 && local.length <= 64 && LOCAL.test(local) && DOMAIN.test(domain);
}

let disposable: Set<string> | undefined;
const isDisposable = (domain: string) => {
  disposable ??= new Set(list.split(/\r?\n/).filter((l) => l && !l.startsWith('#')));
  const parts = domain.split('.');
  return parts.some((_, i) => disposable!.has(parts.slice(i).join('.'))); // sub.mailinator.com counts too
};

// One answer per domain per Worker copy for an hour. ponytail: per-isolate memory, fine at our volume.
const known = new Map<string, { ok: boolean; until: number }>();

async function lookup(domain: string, type: 'MX' | 'A' | 'AAAA') {
  const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=${type}`,
    { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(2000) });
  if (!res.ok) throw new Error(`dns ${res.status}`);
  const j = await res.json() as { Status: number; Answer?: { type: number; data: string }[] };
  if (j.Status === 3) return null; // no such domain
  if (j.Status !== 0) throw new Error(`dns status ${j.Status}`);
  const code = { MX: 15, A: 1, AAAA: 28 }[type];
  return (j.Answer ?? []).filter((a) => a.type === code).map((a) => a.data);
}

async function receivesMail(domain: string) {
  const mx = await lookup(domain, 'MX');
  if (mx === null) return false;
  if (mx.length) return mx.some((d) => d.trim().split(/\s+/)[1] !== '.'); // "0 ." is a null MX: no mail (RFC 7505)
  for (const t of ['A', 'AAAA'] as const) if ((await lookup(domain, t))?.length) return true; // implicit MX (RFC 5321)
  return false;
}

// The checks that need no network: format and disposable domains. null when fine.
export function offlineProblem(raw: string): string | null {
  const email = raw.trim();
  if (!wellFormed(email)) return 'Enter a valid email address.';
  return isDisposable(email.slice(email.lastIndexOf('@') + 1).toLowerCase()) ? CANT_RECEIVE : null;
}
// Big providers obviously receive mail: no DNS lookup needed (Workers have a per-request limit on lookups).
export const isKnownProvider = (email: string) => COMMON.includes(email.trim().slice(email.trim().lastIndexOf('@') + 1).toLowerCase());

export async function checkEmail(raw: string): Promise<EmailCheck> {
  const email = raw.trim();
  const problem = offlineProblem(email);
  if (problem) return { ok: false, error: problem };
  const domain = email.slice(email.lastIndexOf('@') + 1).toLowerCase();
  const hit = known.get(domain);
  if (hit && hit.until > Date.now()) return hit.ok ? { ok: true } : { ok: false, error: CANT_RECEIVE };
  try {
    const ok = await receivesMail(domain);
    known.set(domain, { ok, until: Date.now() + 3600e3 });
    return ok ? { ok: true } : { ok: false, error: CANT_RECEIVE };
  } catch {
    console.warn('email check: DNS unavailable, accepted without checking'); // no address or domain in logs
    return { ok: true };
  }
}

// "Did you mean gmail.com?" for near-misses of common providers. A hint only; it never blocks.
const COMMON = ['gmail.com', 'yahoo.com', 'yahoo.co.in', 'outlook.com', 'hotmail.com', 'live.com', 'icloud.com', 'rediffmail.com', 'protonmail.com', 'zoho.com', 'aol.com'];

function distance(a: string, b: string) { // edit distance where swapping two neighbours counts as one
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    const cost = a[i - 1] === b[j - 1] ? 0 : 1;
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
  }
  return d[a.length][b.length];
}

export function typoHint(raw: string) {
  const email = raw.trim(), at = email.lastIndexOf('@');
  const domain = email.slice(at + 1).toLowerCase();
  if (at < 1 || !domain || COMMON.includes(domain)) return '';
  const best = COMMON.map((c) => [c, distance(domain, c)] as const).sort((x, y) => x[1] - y[1])[0];
  return best[1] <= (domain.length >= 8 ? 2 : 1) ? `Did you mean ${best[0]}?` : '';
}
