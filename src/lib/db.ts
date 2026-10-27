import { createClient } from '@supabase/supabase-js';
import { env } from 'cloudflare:workers';
import seed from '../../supabase/seed.json';
import { DEFAULT_SECTIONS, validate, type Section } from './sections';
import { clientIp, ipHash, visitorId } from './server';

export type Category = { id: string; kind: string; slug: string; name: string; summary: string | null; sort: number };
export type Offering = {
  id: string; kind: 'service' | 'product'; category_id: string | null; slug: string; name: string; summary: string | null;
  body: string | null; benefits: string[]; product_type: 'hardware' | 'software' | 'integrated' | null;
  action: 'enquiry' | 'waitlist' | 'download'; images: string[]; featured: boolean; sort: number; downloads_at: string | null;
};
export type WorkPost = { id: string; slug: string; title: string; body: string; images: string[]; offering_id: string | null; featured: boolean };
export type Review = { id: string; name: string; rating: number; body: string; label: 'client' | 'verified' | 'public'; work_post_id: string | null; offering_id: string | null; created_at: string; featured: boolean };

export const configured = Boolean(env.SUPABASE_URL && env.SUPABASE_ANON_KEY);
const opts = { auth: { persistSession: false, autoRefreshToken: false } };
export const publicDb = () => createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, opts);
export const serverDb = () => createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, opts);
export const userDb = (token: string) =>
  createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, { ...opts, global: { headers: { Authorization: `Bearer ${token}` } } });

// Without a database (local dev, first deploy) the site shows the confirmed services from seed.json.
const fallback = {
  categories: seed.categories.map((c) => ({ ...c, id: c.slug })) as Category[],
  offerings: seed.offerings.map((o) => ({
    ...o, id: o.slug, kind: 'service', category_id: o.category, body: null, product_type: null, action: 'enquiry',
    images: [], featured: Boolean(o.featured), downloads_at: null,
  })) as Offering[],
};

const must = <T>(r: { data: T | null; error: unknown }) => { if (r.error) throw r.error; return r.data as T; };
// Public reads never take a page down: if the database can't be reached, the page shows what's always available
// (the confirmed services, or an empty list with its empty state) instead of an error.
// Public reads are kept for 60 seconds in this Worker's memory, so repeat page views skip the database round trip
// (the main cost of the first response). Staff edits show within a minute. Failures are never kept.
const kept = new Map<string, { until: number; value: Promise<unknown> }>();
function keep<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = kept.get(key);
  if (hit && hit.until > Date.now()) return hit.value as Promise<T>;
  const value = load();
  kept.set(key, { until: Date.now() + 60_000, value });
  value.catch(() => kept.delete(key));
  return value;
}
const orElse = <T>(what: string, fallbackValue: T) => (e: unknown) => {
  console.error(`${what} unavailable:`, (e as { code?: string })?.code ?? 'unknown');
  return fallbackValue;
};

export async function catalog() {
  if (!configured) return fallback;
  const db = publicDb();
  return keep('catalog', () => Promise.all([
    db.from('categories').select('*').order('sort').then(must<Category[]>),
    db.from('offerings').select('*').order('sort').then(must<Offering[]>),
  ]).then(([categories, offerings]) => ({ categories, offerings }))).catch(orElse('catalog', fallback));
}

export async function work(): Promise<WorkPost[]> {
  if (!configured) return [];
  return keep('work', () => publicDb().from('work_posts').select('*').order('publish_at', { ascending: false }).then(must<WorkPost[]>)).catch(orElse('work', []));
}

export async function reviews(): Promise<Review[]> {
  if (!configured) return [];
  return keep('reviews', () => publicDb().from('public_reviews').select('*').order('featured', { ascending: false }).order('created_at', { ascending: false }).then(must<Review[]>)).catch(orElse('reviews', []));
}

export async function hasFiles(offeringId: string) {
  if (!configured) return false;
  const { count } = await serverDb().from('offering_files').select('id', { count: 'exact', head: true }).eq('offering_id', offeringId);
  return Boolean(count);
}

// Analytics: a page visit, with a daily-changing visitor id (REQUIREMENTS §30). Never blocks the page.
export function trackVisit(locals: App.Locals, path: string, request: Request) {
  if (!configured || !env.SUPABASE_SERVICE_ROLE_KEY) return;
  const p = visitorId(clientIp(request), request.headers.get('user-agent') ?? '')
    .then((visitor) => serverDb().from('events').insert({ kind: 'visit', path: path.slice(0, 200), visitor }))
    .then(() => {}, () => {});
  locals.cfContext?.waitUntil(p);
}

// Security log (DECISIONS D80): every request to the site's API, with a hashed IP, kept 180 days. Never blocks the answer.
export function logSecurity(locals: App.Locals, request: Request, path: string, status: number) {
  if (!configured || !env.SUPABASE_SERVICE_ROLE_KEY) return;
  const p = ipHash(clientIp(request))
    .then((ip_hash) => serverDb().from('security_log').insert({
      method: request.method.slice(0, 10), path: path.slice(0, 200), status, ip_hash,
      user_agent: (request.headers.get('user-agent') ?? '').slice(0, 300) || null,
    }))
    .then(() => {}, () => {});
  locals.cfContext?.waitUntil(p);
}

// Analytics: most-viewed services, popular products (REQUIREMENTS §30). Never blocks the page.
export function track(locals: App.Locals, kind: 'view' | 'enquiry' | 'waitlist' | 'download', offeringId?: string) {
  if (!configured || !env.SUPABASE_SERVICE_ROLE_KEY) return;
  const p = serverDb().from('events').insert({ kind, offering_id: offeringId ?? null }).then(() => {});
  locals.cfContext?.waitUntil(p);
}

// The signed-in customer behind a request, only if that session finished password + code, or used Google (DECISIONS D7),
// and, unless only the login is checked, once their consent is recorded (D70).
export async function verifiedCustomer(request: Request, check: 'customer_ready' | 'customer_ok' = 'customer_ready') {
  const token = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
  if (!token) return null;
  const { data } = await serverDb().auth.getUser(token);
  if (!data.user) return null;
  const { data: ok } = await userDb(token).rpc(check);
  return ok ? { user: data.user, token } : null;
}

// Homepage sections (slice 9): the newest published version, or the staff draft for a preview.
// Anything missing or invalid falls back to today's homepage, so the page can't break.
export async function homeSections(preview = false): Promise<Section[]> {
  if (!configured) return DEFAULT_SECTIONS;
  if (preview) {
    const { data } = await serverDb().from('page_drafts').select('sections').eq('page', 'home').maybeSingle();
    if (data?.sections && validate(data.sections).length === 0) return data.sections;
  }
  const { data } = await keep('home', () => publicDb().from('page_versions').select('sections').eq('page', 'home')
    .order('publish_at', { ascending: false }).order('id', { ascending: false }).limit(1).maybeSingle()
    .then((r) => { if (r.error) throw r.error; return r; })).catch(() => ({ data: null }));
  return data?.sections && validate(data.sections).length === 0 ? data.sections : DEFAULT_SECTIONS;
}
