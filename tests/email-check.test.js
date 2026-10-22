import { afterEach, describe, expect, it, vi } from 'vitest';
import { CANT_RECEIVE, checkEmail, typoHint } from '../src/lib/email-check';

// Answers like Cloudflare's DNS-over-HTTPS JSON API: Status 0 = found, 3 = no such domain. Type 15 = MX, 1 = A.
const dns = (zones) => vi.fn(async (url) => {
  const u = new URL(url);
  expect(u.origin + u.pathname).toBe('https://cloudflare-dns.com/dns-query');
  const z = zones[u.searchParams.get('name')];
  if (z === 'timeout') throw new DOMException('timed out', 'TimeoutError');
  if (!z) return Response.json({ Status: 3 });
  const type = u.searchParams.get('type');
  return Response.json({ Status: 0, Answer: (z[type] ?? []).map((data) => ({ type: type === 'MX' ? 15 : 1, data })) });
});
afterEach(() => vi.unstubAllGlobals());

describe('email check (Admin v2 FR-103)', () => {
  it('accepts an address whose domain has a mail server', async () => {
    vi.stubGlobal('fetch', dns({ 'shop.example': { MX: ['10 mx.shop.example.'] } }));
    expect(await checkEmail('Owner@Shop.Example')).toEqual({ ok: true });
  });

  it('refuses a domain that does not exist, with the agreed wording', async () => {
    vi.stubGlobal('fetch', dns({}));
    expect(await checkEmail('a@nowhere-at-all.example')).toEqual({ ok: false, error: CANT_RECEIVE });
    expect(CANT_RECEIVE).toBe('This email address can’t receive mail. Please check it.');
  });

  it('refuses a "null MX" domain that says it takes no mail', async () => {
    vi.stubGlobal('fetch', dns({ 'nomail.example': { MX: ['0 .'] } }));
    expect((await checkEmail('a@nomail.example')).ok).toBe(false);
  });

  it('accepts a domain with no MX but an address record (mail goes to the host itself)', async () => {
    vi.stubGlobal('fetch', dns({ 'host.example': { A: ['192.0.2.1'] } }));
    expect((await checkEmail('a@host.example')).ok).toBe(true);
  });

  it('refuses a domain with neither MX nor address records', async () => {
    vi.stubGlobal('fetch', dns({ 'empty.example': {} }));
    expect((await checkEmail('a@empty.example')).ok).toBe(false);
  });

  it('fails open when DNS is down or slow', async () => {
    vi.stubGlobal('fetch', dns({ 'slow.example': 'timeout' }));
    expect(await checkEmail('a@slow.example')).toEqual({ ok: true });
  });

  it('refuses disposable addresses without asking DNS', async () => {
    const f = dns({});
    vi.stubGlobal('fetch', f);
    expect((await checkEmail('a@mailinator.com')).ok).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it('refuses malformed addresses without asking DNS', async () => {
    const f = dns({});
    vi.stubGlobal('fetch', f);
    for (const bad of ['plain', 'a@b', 'a@@b.com', '.a@b.com', 'a.@b.com', 'a..b@c.com', 'a@-b.com', 'a@b..com', 'a b@c.com', `${'x'.repeat(65)}@b.com`]) {
      expect((await checkEmail(bad)).ok, bad).toBe(false);
    }
    expect(f).not.toHaveBeenCalled();
  });

  it('sends only the domain to DNS, never the full address', async () => {
    const f = dns({ 'shop.example': { MX: ['10 mx.shop.example.'] } });
    vi.stubGlobal('fetch', f);
    await checkEmail('secret.person@shop.example');
    for (const [url] of f.mock.calls) expect(String(url)).not.toContain('secret.person');
  });

  it('suggests a fix for common provider typos, and nothing for real domains', () => {
    expect(typoHint('ravi@gmial.com')).toBe('Did you mean gmail.com?');
    expect(typoHint('ravi@gmail.co')).toBe('Did you mean gmail.com?');
    expect(typoHint('ravi@yahooo.co.in')).toBe('Did you mean yahoo.co.in?');
    expect(typoHint('ravi@outlok.com')).toBe('Did you mean outlook.com?');
    expect(typoHint('ravi@gmail.com')).toBe('');
    expect(typoHint('ravi@protonics.co.in')).toBe('');
    expect(typoHint('ravi@zoho.com')).toBe('');
    expect(typoHint('  ravi@gmial.com ')).toBe('Did you mean gmail.com?'); // spaces around the address
    expect(typoHint('gmial.com')).toBe(''); // no @ yet: nothing to suggest
  });
});
