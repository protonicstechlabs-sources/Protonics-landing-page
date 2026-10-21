import { env } from 'cloudflare:workers';

// Business contact details (confirmed by Sai, DECISIONS D76). The worker variables WHATSAPP_NUMBER and
// BUSINESS_EMAIL override them, so they can change without a code change.
const whatsapp = (env.WHATSAPP_NUMBER || '919150204390').replace(/\D/g, '');
export const site = {
  name: 'Protonics Tech Labs',
  tagline: 'Helping businesses grow through technology.',
  email: env.BUSINESS_EMAIL || 'protonics.support@gmail.com',
  whatsapp,
  phone: `+${whatsapp.slice(0, 2)} ${whatsapp.slice(2, 7)} ${whatsapp.slice(7)}`, // shown as +91 91502 04390
  social: (env.SOCIAL_LINKS || '').split(',').map((s: string) => s.trim()).filter(Boolean) as string[],
  supabaseUrl: env.SUPABASE_URL || '',
  supabaseAnonKey: env.SUPABASE_ANON_KEY || '',
  turnstileSiteKey: env.TURNSTILE_SITE_KEY || '',
  // "Continue with Google" shows only once Google sign-in is switched on in Supabase (DECISIONS D75).
  googleLogin: env.GOOGLE_LOGIN === 'on',
};

export const WA_HELLO = 'Hi Protonics, I’d like to talk about a project.';
export const waLink = (text = '') =>
  site.whatsapp ? `https://wa.me/${site.whatsapp}${text ? `?text=${encodeURIComponent(text)}` : ''}` : '';

// Search engines: who we are, from the same contact setting (audit 22 Oct 2026). Chennai is stated in the
// published Privacy Policy; the street address is given on request, so it isn't listed.
export const orgSchema = (origin: string) => ({
  '@context': 'https://schema.org',
  '@type': 'Organization',
  name: site.name,
  url: new URL('/', origin).href,
  slogan: site.tagline,
  email: site.email,
  telephone: site.phone,
  address: { '@type': 'PostalAddress', addressLocality: 'Chennai', addressRegion: 'Tamil Nadu', addressCountry: 'IN' },
  areaServed: 'IN',
});
