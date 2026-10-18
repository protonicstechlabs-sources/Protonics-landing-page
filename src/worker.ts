// Worker entry: Astro serves every request; Cloudflare's free cron triggers (wrangler.jsonc) run the scheduled jobs.
import { handle } from '@astrojs/cloudflare/handler';
import { runCron } from './lib/cron';

export default {
  fetch: handle,
  scheduled(event: { cron: string }, _env: unknown, ctx: { waitUntil(p: Promise<unknown>): void }) {
    ctx.waitUntil(runCron(event.cron));
  },
};
