import { describe, expect, it } from 'vitest';
import { site, supportGmail, supportMail, WA_HELLO, waLink } from '../src/lib/site';
import { istToIso, meetingRange, parseEnquiry, parsePrivacyRequest, parseReview, safeNext } from '../src/lib/validate';

const fd = (o) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) [].concat(v).forEach((x) => f.append(k, x)); return f; };
// The form's date and time pickers, in IST, hoursAhead from now (rounded down to the minute).
const when = (hoursAhead) => {
  const d = new Date(Date.now() + hoursAhead * 3600e3 + 5.5 * 3600e3).toISOString();
  return { date: d.slice(0, 10), time: d.slice(11, 16) };
};
const meet = (h) => ({ meeting_date: when(h).date, meeting_time: when(h).time });
const call = (h) => ({ call_date: when(h).date, call_time: when(h).time });
const base = { name: 'Meena', email: 'Meena@Example.com', phone_cc: 'IN', phone: '98765 43210', meeting_type: 'call', requirements: 'A booking bot on WhatsApp',
  ...meet(48), consent: 'on' };

describe('enquiry form', () => {
  it('accepts a valid enquiry with several services', () => {
    const id = '10000000-0000-4000-8000-000000000001';
    const r = parseEnquiry(fd({ ...base, offering_ids: [id, id.replace(/1$/, '2')] }));
    expect(r.ok).toBe(true);
    expect(r.data.offering_ids).toHaveLength(2);
    expect(r.data.email).toBe('meena@example.com');
    expect(r.data.requirements).toBe('A booking bot on WhatsApp');
    expect(r.data.phone).toBe('+919876543210');   // saved with the country code (E.164)
  });
  it('the phone takes the picked country code, or a full international number', () => {
    expect(parseEnquiry(fd({ ...base, phone_cc: 'GB', phone: '7911 123456' })).data.phone).toBe('+447911123456');
    expect(parseEnquiry(fd({ ...base, phone_cc: 'GB', phone: '+91 98765 43210' })).data.phone).toBe('+919876543210');
    expect(parseEnquiry(fd({ ...base, phone_cc: undefined, phone: '98765 43210' })).data.phone).toBe('+919876543210');   // India by default
    expect(parseEnquiry(fd({ ...base, phone: '98765 4321' })).errors).toEqual({ phone: 'An Indian number has 10 digits.' });
  });
  it('needs a name, a valid email and phone', () => {
    const r = parseEnquiry(fd({ ...base, name: ' ', email: 'x', phone: '12' }));
    expect(Object.keys(r.errors).sort()).toEqual(['email', 'name', 'phone']);
  });
  it('reads the picked time as IST', () => {
    expect(istToIso('2026-11-02T10:00')).toBe('2026-11-02T04:30:00.000Z');
  });
});

describe('enquiry form v2 (Admin v2 Slice 2)', () => {
  it('needs requirements', () => {
    expect(parseEnquiry(fd({ ...base, requirements: '  ' })).errors.requirements).toBe('Please list your requirements.');
  });
  it('needs both a date and a time, with no time-window alternative', () => {
    const { meeting_time, ...noTime } = base;
    expect(parseEnquiry(fd(noTime)).errors.meeting_date).toBe('Choose a date and a time.');
    expect(parseEnquiry(fd({ ...noTime, flexible_window: 'evenings' })).errors.meeting_date).toBe('Choose a date and a time.');
    expect(parseEnquiry(fd({ ...base, meeting_date: '24-10-2026' })).errors.meeting_date).toBe('Choose a date and a time.');
  });
  it('sends the exact time to the database as UTC, and drops the old time window', () => {
    const later = parseEnquiry(fd({ ...base, meeting_date: '2030-11-02', meeting_time: '10:00', flexible_window: 'x' }));
    expect(later.data.preferred_at).toBe('2030-11-02T04:30:00.000Z');
    expect(later.data.flexible_window).toBeUndefined();
  });
  it('calls and online meetings need 24 hours notice, in person 36 hours', () => {
    expect(parseEnquiry(fd({ ...base, ...meet(20) })).errors.meeting_date).toMatch(/24 hours/);
    expect(parseEnquiry(fd({ ...base, meeting_type: 'online', ...meet(20) })).errors.meeting_date).toMatch(/24 hours/);
    expect(parseEnquiry(fd({ ...base, meeting_type: 'online', ...meet(30) })).ok).toBe(true);
    expect(parseEnquiry(fd({ ...base, meeting_type: 'in_person', ...meet(30), ...call(25) })).errors.meeting_date).toMatch(/36 hours/);
  });
  it('in person needs a short call first: at least 24 hours away and before the meeting', () => {
    const p = { ...base, meeting_type: 'in_person', ...meet(72) };
    expect(parseEnquiry(fd(p)).errors.call_date).toBe('Choose a date and a time for the short call.');
    expect(parseEnquiry(fd({ ...p, ...call(20) })).errors.call_date).toMatch(/24 hours/);
    expect(parseEnquiry(fd({ ...p, ...call(80) })).errors.call_date).toBe('The call needs to be before the meeting.');
    const ok = parseEnquiry(fd({ ...p, ...call(30) }));
    expect(ok.ok).toBe(true);
    expect(ok.data.call_slot_at).toMatch(/Z$/);
  });
  it('a call slot sent with a call or online meeting is dropped', () => {
    expect(parseEnquiry(fd({ ...base, ...call(30) })).data.call_slot_at).toBe('');
  });
  it('rejects unknown meeting types', () => {
    expect(parseEnquiry(fd({ ...base, meeting_type: 'video' })).errors.meeting_type).toBeTruthy();
  });
  it('shows a meeting as a 30-minute range in IST', () => {
    expect(meetingRange('2026-10-24T09:30:00.000Z')).toBe('Sat 24 Oct, 3:00 PM – 3:30 PM IST');
    expect(meetingRange('2026-10-24T18:15:00.000Z')).toBe('Sat 24 Oct, 11:45 PM – Sun 25 Oct, 12:15 AM IST');
  });
});

describe('review form', () => {
  it('accepts name, email, 1-5 stars and feedback', () => {
    expect(parseReview(fd({ name: 'Asha', email: 'a@b.in', rating: '5', body: 'Great', consent: 'on' })).ok).toBe(true);
  });
  it('an unpicked rating asks for stars in plain words', () => {
    expect(parseReview(fd({ name: 'Asha', email: 'a@b.in', body: 'x', consent: 'on' })).errors.rating).toBe('Choose a star rating.');
  });
  it('rejects ratings outside 1-5', () => {
    expect(parseReview(fd({ name: 'Asha', email: 'a@b.in', rating: '6', body: 'x' })).errors.rating).toBeTruthy();
    expect(parseReview(fd({ name: 'Asha', email: 'a@b.in', rating: '0', body: 'x' })).errors.rating).toBeTruthy();
  });
});

describe('privacy consent (D70)', () => {
  it('the enquiry and review forms are refused unless the box is ticked', () => {
    const { consent, ...unticked } = base;
    expect(parseEnquiry(fd(unticked)).errors).toEqual({ consent: 'Please tick to agree to the Privacy Policy.' });
    expect(parseEnquiry(fd({ ...base, consent: 'yes' })).errors.consent).toBeTruthy();
    expect(parseEnquiry(fd(base)).data.consent).toBe(true);
    expect(parseReview(fd({ name: 'Asha', email: 'a@b.in', rating: '5', body: 'Great' })).errors.consent).toBeTruthy();
  });
  it('a data request needs an email and delete or withdraw', () => {
    expect(parsePrivacyRequest(fd({ email: 'A@B.in', kind: 'withdraw' })).data).toEqual({ email: 'a@b.in', kind: 'withdraw' });
    expect(Object.keys(parsePrivacyRequest(fd({ email: 'x', kind: 'sell' })).errors).sort()).toEqual(['email', 'kind']);
  });
});

describe('login redirect', () => {
  it('only returns visitors to pages on this site', () => {
    expect(safeNext('/products/cam')).toBe('/products/cam');
    expect(safeNext('//evil.com')).toBe('/');
    expect(safeNext('https://evil.com')).toBe('/');
    expect(safeNext('/\\evil.com')).toBe('/');
    expect(safeNext(null)).toBe('/');
  });
});

describe('Google sign-in (D75)', () => {
  it('stays hidden unless GOOGLE_LOGIN is "on"', () => {
    expect(site.googleLogin).toBe(false);
  });
});

describe('contact details (D76)', () => {
  it('the WhatsApp link, phone and email all come from the one setting', () => {
    expect(site.whatsapp).toBe('919150204390');
    expect(site.phone).toBe('+91 91502 04390');
    expect(site.email).toBe('protonics.support@gmail.com');
    expect(waLink(WA_HELLO)).toBe(`https://wa.me/919150204390?text=${encodeURIComponent('Hi Protonics, I’d like to talk about a project.')}`);
  });
});

describe('search engines (audit 22 Oct)', () => {
  it('Organization structured data uses the one contact setting', async () => {
    const { orgSchema } = await import('../src/lib/site');
    expect(orgSchema('https://example.test')).toMatchObject({
      '@type': ['Organization', 'ProfessionalService'], name: 'Protonics Tech Labs', url: 'https://example.test/',
      email: 'protonics.support@gmail.com', telephone: '+91 91502 04390',
      address: { addressLocality: 'Chennai', addressRegion: 'Tamil Nadu', addressCountry: 'IN' },
    });
  });
});

describe('security headers (audit 22 Oct)', () => {
  it('lock framing, sniffing and referrers, and only allow this site, Supabase, Turnstile and Web Analytics', async () => {
    const { securityHeaders } = await import('../src/lib/server');
    const h = securityHeaders('https://db.test');
    expect(h['Strict-Transport-Security']).toBe('max-age=86400'); // 1 day while the domain is new (D118)
    expect(h['X-Content-Type-Options']).toBe('nosniff');
    expect(h['X-Frame-Options']).toBe('SAMEORIGIN');
    expect(h['Referrer-Policy']).toBe('strict-origin-when-cross-origin');
    const csp = Object.fromEntries(h['Content-Security-Policy'].split('; ').map((d) => [d.split(' ')[0], d.split(' ').slice(1)]));
    expect(csp['connect-src']).toEqual(["'self'", 'https://db.test', 'https://cloudflareinsights.com']);
    expect(csp['script-src']).toContain('https://challenges.cloudflare.com');
    expect(csp['script-src']).toContain('https://static.cloudflareinsights.com'); // Cloudflare Web Analytics, cookie-less (D131)
    expect(csp['frame-src']).toEqual(['https://challenges.cloudflare.com']);
    expect(csp['frame-ancestors']).toEqual(["'self'"]);
    expect(csp['object-src']).toEqual(["'none'"]);
    expect(csp['form-action']).toEqual(["'self'"]);
  });
});

describe('sitemap and robots (audit 22 Oct)', () => {
  it('lists public pages, live services, products and work, on the serving address', async () => {
    const { sitemapXml, robotsTxt } = await import('../src/lib/site');
    const xml = sitemapXml('https://example.test', ['/', '/services/seo', '/work/a&b']);
    expect(xml).toMatch(/^<\?xml version="1.0" encoding="UTF-8"\?>\n<urlset xmlns="http:\/\/www.sitemaps.org\/schemas\/sitemap\/0.9">/);
    expect(xml).toContain('<url><loc>https://example.test/services/seo</loc></url>');
    expect(xml).toContain('<loc>https://example.test/work/a&amp;b</loc>');
    const { sitemapPaths } = await import('../src/lib/site');
    expect(sitemapPaths([{ kind: 'service', slug: 'seo' }], [])).toEqual(['/', '/services', '/reviews', '/contact', '/enquiry', '/privacy', '/terms', '/refunds', '/services/seo']);
    const full = sitemapPaths([{ kind: 'service', slug: 'seo' }, { kind: 'product', slug: 'kit' }], [{ slug: 'shop' }]);
    expect(full).toEqual(expect.arrayContaining(['/products', '/work', '/products/kit', '/work/shop']));
    expect(robotsTxt('https://example.test')).toBe('User-agent: *\nDisallow: /api/\nDisallow: /account\n\nSitemap: https://example.test/sitemap.xml\n');
  });
});

describe('missing fields (audit 22 Oct)', () => {
  it('a request with fields left out gets the same plain messages, never raw validator text', () => {
    const enq = parseEnquiry(fd({ consent: 'on' })).errors;
    const rev = parseReview(fd({ consent: 'on' })).errors;
    expect(enq).toMatchObject({ name: 'Please enter your name.', email: 'Enter a valid email address.', phone: 'Enter a phone number.' });
    expect(rev).toMatchObject({ name: 'Please enter your name.', email: 'Enter a valid email address.', body: 'Please write a few words.' });
    expect(JSON.stringify([enq, rev])).not.toMatch(/Invalid input/);
  });
});

describe('structured data and verification (launch-ready, phase 5)', () => {
  it('a service area business: Chennai and the rest of India, no street address', async () => {
    const { orgSchema } = await import('../src/lib/site');
    const o = orgSchema('https://example.test');
    expect(o.areaServed).toEqual([{ '@type': 'City', name: 'Chennai' }, { '@type': 'Country', name: 'India' }]);
    expect(o.address.streetAddress).toBeUndefined();
  });
  it('the home page names the site for search results (SEO audit 29 Oct)', async () => {
    const { websiteSchema } = await import('../src/lib/site');
    expect(websiteSchema('https://example.test')).toEqual({ '@context': 'https://schema.org', '@type': 'WebSite', name: 'Protonics Tech Labs', url: 'https://example.test/' });
  });
  it('a trailing slash is not a second page: canonical drops it (SEO audit 29 Oct)', async () => {
    const { pagePath } = await import('../src/lib/site');
    expect(['/', '/services', '/services/', '/services/seo//', '/work/'].map(pagePath)).toEqual(['/', '/services', '/services', '/services/seo', '/work']);
  });
  it('service pages describe the service and their place in the site', async () => {
    const { serviceSchema, breadcrumbSchema } = await import('../src/lib/site');
    expect(serviceSchema('https://example.test', { name: 'Logo design', summary: 'A logo.', slug: 'logo-design' }, 'Design')).toMatchObject({
      '@type': 'Service', name: 'Logo design', description: 'A logo.', serviceType: 'Design', url: 'https://example.test/services/logo-design',
      provider: { '@type': 'Organization', name: 'Protonics Tech Labs', url: 'https://example.test/' },
    });
    expect(breadcrumbSchema('https://example.test', [['Services', '/services'], ['Logo design', '/services/logo-design']]).itemListElement).toEqual([
      { '@type': 'ListItem', position: 1, name: 'Home', item: 'https://example.test/' },
      { '@type': 'ListItem', position: 2, name: 'Services', item: 'https://example.test/services' },
      { '@type': 'ListItem', position: 3, name: 'Logo design', item: 'https://example.test/services/logo-design' },
    ]);
  });
  it('search console codes come from env variables, empty until set', async () => {
    const { site } = await import('../src/lib/site');
    expect([site.googleVerification, site.bingVerification]).toEqual(['', '']);
  });
});

describe('https only (launch-ready, phase 4)', () => {
  it('a plain-http request is sent to https, except on this computer', async () => {
    const { httpsRedirect } = await import('../src/lib/server');
    expect(httpsRedirect(new URL('http://protonics.test/contact?x=1'))).toBe('https://protonics.test/contact?x=1');
    expect(httpsRedirect(new URL('https://protonics.test/contact'))).toBeNull();
    expect(httpsRedirect(new URL('http://localhost:4321/'))).toBeNull();
    expect(httpsRedirect(new URL('http://127.0.0.1:4321/'))).toBeNull();
  });
  it('workers.dev and www page loads go to the same page on protonics.co.in; form posts and previews stay', async () => {
    const { httpsRedirect } = await import('../src/lib/server');
    const old = 'https://protonics-web.protonicstechlabs.workers.dev/services/seo?x=1';
    expect(httpsRedirect(new URL(old), 'GET')).toBe('https://protonics.co.in/services/seo?x=1');
    expect(httpsRedirect(new URL(old), 'HEAD')).toBe('https://protonics.co.in/services/seo?x=1');
    expect(httpsRedirect(new URL('http://www.protonics.co.in/contact'), 'GET')).toBe('https://protonics.co.in/contact');
    expect(httpsRedirect(new URL('https://protonics-web.protonicstechlabs.workers.dev/api/enquiry'), 'POST')).toBeNull();
    expect(httpsRedirect(new URL('https://abc123-protonics-web.protonicstechlabs.workers.dev/'), 'GET')).toBeNull();
    expect(httpsRedirect(new URL('https://protonics.co.in/contact'), 'GET')).toBeNull();
  });
});

describe('support email links (Admin v2 FR-102)', () => {
  it('opens the email app with our address in To and a subject', () => {
    expect(supportMail()).toBe(`mailto:${site.email}?subject=Support%20request`);
  });
  it('opens a Gmail compose window with the same address and subject', () => {
    expect(supportGmail()).toBe(`https://mail.google.com/mail/?view=cm&to=${site.email}&su=Support%20request`);
  });
});
