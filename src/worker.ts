// Worker entry: Astro serves every request; Cloudflare's free cron trigger (wrangler.jsonc) runs the daily billing check.
import { handle } from '@astrojs/cloudflare/handler';
import { dailyBilling } from './lib/cron';

export default {
  fetch: handle,
  scheduled(_event: unknown, _env: unknown, ctx: { waitUntil(p: Promise<unknown>): void }) {
    ctx.waitUntil(dailyBilling());
  },
};
