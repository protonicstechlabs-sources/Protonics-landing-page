import { env } from 'cloudflare:workers';

// Business contact details are pending (REQUIREMENTS §37). Set them as Worker variables, never guess them.
export const site = {
  name: 'Protonics Tech Labs',
  tagline: 'Helping businesses grow through technology.',
  email: env.BUSINESS_EMAIL || '',
  whatsapp: (env.WHATSAPP_NUMBER || '').replace(/\D/g, ''),
  social: (env.SOCIAL_LINKS || '').split(',').map((s: string) => s.trim()).filter(Boolean) as string[],
  supabaseUrl: env.SUPABASE_URL || '',
  supabaseAnonKey: env.SUPABASE_ANON_KEY || '',
  turnstileSiteKey: env.TURNSTILE_SITE_KEY || '',
  // "Continue with Google" shows only once Google sign-in is switched on in Supabase (DECISIONS D75).
  googleLogin: env.GOOGLE_LOGIN === 'on',
};

export const waLink = (text = '') =>
  site.whatsapp ? `https://wa.me/${site.whatsapp}${text ? `?text=${encodeURIComponent(text)}` : ''}` : '';
