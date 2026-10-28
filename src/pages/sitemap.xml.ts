import type { APIRoute } from 'astro';
import { catalog, work } from '../lib/db';
import { sitemapPaths, sitemapXml } from '../lib/site';

// Drafts never appear: the catalog is read as a visitor.
export const GET: APIRoute = async ({ url }) => {
  const [{ offerings }, posts] = await Promise.all([catalog(), work()]);
  return new Response(sitemapXml(url.origin, sitemapPaths(offerings, posts)), { headers: { 'content-type': 'application/xml; charset=utf-8' } });
};
