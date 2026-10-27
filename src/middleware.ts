import { defineMiddleware } from 'astro:middleware';
import { env } from 'cloudflare:workers';
import { logSecurity, trackVisit } from './lib/db';
import { httpsRedirect, securityHeaders } from './lib/server';

// Website analytics (REQUIREMENTS §30): one "visit" event per public page view. No cookies; bots and admin pages
// are skipped. Recording never delays or breaks the page.
const BOT = /bot|crawl|spider|slurp|preview|monitor|headless|curl|wget|python|httpclient|lighthouse/i;

export const onRequest = defineMiddleware(async (ctx, next) => {
  const secure = httpsRedirect(ctx.url, ctx.request.method);
  if (secure) return Response.redirect(secure, 301);
  const res = await next();
  for (const [k, v] of Object.entries(securityHeaders(env.SUPABASE_URL || ''))) res.headers.set(k, v);
  const path = ctx.url.pathname;
  if (path.startsWith('/api/')) logSecurity(ctx.locals, ctx.request, path, res.status);
  const ua = ctx.request.headers.get('user-agent') ?? '';
  // A prefetch (the pointer resting on a link) is not a visit.
  const prefetch = /prefetch/i.test(ctx.request.headers.get('sec-purpose') ?? ctx.request.headers.get('purpose') ?? '');
  if (ctx.request.method === 'GET' && res.status === 200 && ua && !BOT.test(ua) && !prefetch
    && (res.headers.get('content-type') ?? '').includes('text/html')
    && !path.startsWith('/admin') && !path.startsWith('/api') && !ctx.url.searchParams.has('preview')) {
    trackVisit(ctx.locals, path, ctx.request);
  }
  return res;
});
