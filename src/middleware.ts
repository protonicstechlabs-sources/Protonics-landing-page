import { defineMiddleware } from 'astro:middleware';
import { trackVisit } from './lib/db';

// Website analytics (REQUIREMENTS §30): one "visit" event per public page view. No cookies; bots and admin pages
// are skipped. Recording never delays or breaks the page.
const BOT = /bot|crawl|spider|slurp|preview|monitor|headless|curl|wget|python|httpclient|lighthouse/i;

export const onRequest = defineMiddleware(async (ctx, next) => {
  const res = await next();
  const path = ctx.url.pathname;
  const ua = ctx.request.headers.get('user-agent') ?? '';
  if (ctx.request.method === 'GET' && res.status === 200 && ua && !BOT.test(ua)
    && (res.headers.get('content-type') ?? '').includes('text/html')
    && !path.startsWith('/admin') && !path.startsWith('/api') && !ctx.url.searchParams.has('preview')) {
    trackVisit(ctx.locals, path, ctx.request);
  }
  return res;
});
