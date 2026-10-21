import type { APIRoute } from 'astro';
import { catalog, work } from '../lib/db';
import { sitemapXml } from '../lib/site';

// Public pages plus every live service, product and Our Work post (drafts never appear: the catalog is read as a visitor).
const PAGES = ['/', '/services', '/products', '/work', '/reviews', '/contact', '/enquiry', '/privacy', '/terms', '/refunds'];

export const GET: APIRoute = async ({ url }) => {
  const [{ offerings }, posts] = await Promise.all([catalog(), work()]);
  const paths = [...PAGES, ...offerings.map((o) => `/${o.kind === 'product' ? 'products' : 'services'}/${o.slug}`), ...posts.map((p) => `/work/${p.slug}`)];
  return new Response(sitemapXml(url.origin, paths), { headers: { 'content-type': 'application/xml; charset=utf-8' } });
};
