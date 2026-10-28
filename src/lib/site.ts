import { env } from 'cloudflare:workers';

// Business contact details (confirmed by Sai, DECISIONS D76). The worker variables WHATSAPP_NUMBER and
// BUSINESS_EMAIL override them, so they can change without a code change.
const whatsapp = (env.WHATSAPP_NUMBER || '919150204390').replace(/\D/g, '');
export const site = {
  name: 'Protonics Tech Labs',
  tagline: 'Helping businesses grow through technology.',
  // As published in the legal pages (DECISIONS D77). Shown in the footer and on Contact.
  owner: 'Sai Venkatesh Kumar Ganeshram',
  place: 'Chennai, Tamil Nadu, India',
  email: env.BUSINESS_EMAIL || 'protonics.support@gmail.com',
  whatsapp,
  phone: `+${whatsapp.slice(0, 2)} ${whatsapp.slice(2, 7)} ${whatsapp.slice(7)}`, // shown as +91 91502 04390
  social: (env.SOCIAL_LINKS || '').split(',').map((s: string) => s.trim()).filter(Boolean) as string[],
  supabaseUrl: env.SUPABASE_URL || '',
  supabaseAnonKey: env.SUPABASE_ANON_KEY || '',
  turnstileSiteKey: env.TURNSTILE_SITE_KEY || '',
  // "Continue with Google" shows only once Google sign-in is switched on in Supabase (DECISIONS D75).
  googleLogin: env.GOOGLE_LOGIN === 'on',
  // Search Console and Bing Webmaster Tools verification codes (docs/GO-LIVE-ACCOUNTS.md). Empty: no tag.
  googleVerification: env.GOOGLE_SITE_VERIFICATION || '',
  bingVerification: env.BING_SITE_VERIFICATION || '',
};

export const WA_HELLO = 'Hi Protonics, I’d like to talk about a project.';
export const waLink = (text = '') =>
  site.whatsapp ? `https://wa.me/${site.whatsapp}${text ? `?text=${encodeURIComponent(text)}` : ''}` : '';

// Support email links (Admin v2 FR-102): the visitor's email app with our address in To, or Gmail in a new tab.
export const supportMail = () => `mailto:${site.email}?subject=Support%20request`;
export const supportGmail = () => `https://mail.google.com/mail/?view=cm&to=${site.email}&su=Support%20request`;

// Search engines: who we are, from the same contact setting (audit 22 Oct 2026). Chennai is stated in the
// published Privacy Policy; the street address is given on request, so it isn't listed.
export const orgSchema = (origin: string) => ({
  '@context': 'https://schema.org',
  '@type': ['Organization', 'ProfessionalService'], // a service-area business: no street address is published
  name: site.name,
  url: new URL('/', origin).href,
  slogan: site.tagline,
  email: site.email,
  telephone: site.phone,
  address: { '@type': 'PostalAddress', addressLocality: 'Chennai', addressRegion: 'Tamil Nadu', addressCountry: 'IN' },
  areaServed: [{ '@type': 'City', name: 'Chennai' }, { '@type': 'Country', name: 'India' }],
});
// The site's name for Google's search results (SEO audit 29 Oct 2026).
export const websiteSchema = (origin: string) => ({ '@context': 'https://schema.org', '@type': 'WebSite', name: site.name, url: new URL('/', origin).href });

// One address per page: /services/ serves the same page as /services, so canonical and og:url drop the slash.
export const pagePath = (pathname: string) => pathname.replace(/(.)\/+$/, '$1');

// Service pages (launch-ready, phase 5).
export const serviceSchema = (origin: string, o: { name: string; summary: string | null; slug: string }, category?: string) => ({
  '@context': 'https://schema.org',
  '@type': 'Service',
  name: o.name,
  description: o.summary ?? undefined,
  serviceType: category,
  url: new URL(`/services/${o.slug}`, origin).href,
  provider: { '@type': 'Organization', name: site.name, url: new URL('/', origin).href },
  areaServed: { '@type': 'Country', name: 'India' },
});

// Where a page sits in the site: Home > section > page.
export const breadcrumbSchema = (origin: string, trail: [string, string][]) => ({
  '@context': 'https://schema.org',
  '@type': 'BreadcrumbList',
  itemListElement: [['Home', '/'], ...trail].map(([name, path], i) => ({ '@type': 'ListItem', position: i + 1, name, item: new URL(path, origin).href })),
});

// Search engines: the sitemap and robots.txt name whichever address serves the site (workers.dev now, the
// domain later). /admin is left out on purpose: it sends noindex, and robots.txt is public.
// Public pages plus every live service, product and Our Work post. /products and /work join once they have
// something to show; until then they're "coming soon" pages that send noindex (SEO audit 29 Oct 2026).
export const sitemapPaths = (offerings: { kind: string; slug: string }[], posts: { slug: string }[]) => [
  '/', '/services', ...(offerings.some((o) => o.kind === 'product') ? ['/products'] : []), ...(posts.length ? ['/work'] : []),
  '/reviews', '/contact', '/enquiry', '/privacy', '/terms', '/refunds',
  ...offerings.map((o) => `/${o.kind === 'product' ? 'products' : 'services'}/${o.slug}`), ...posts.map((p) => `/work/${p.slug}`),
];
const xmlEsc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
export const sitemapXml = (origin: string, paths: string[]) =>
  '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
  + paths.map((p) => `<url><loc>${xmlEsc(new URL(p, origin).href)}</loc></url>`).join('\n') + '\n</urlset>\n';
export const robotsTxt = (origin: string) =>
  `User-agent: *\nDisallow: /api/\nDisallow: /account\n\nSitemap: ${new URL('/sitemap.xml', origin).href}\n`;
