import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';

export default defineConfig({
  site: 'https://thepromote.in',
  output: 'server',
  adapter: cloudflare({ imageService: 'passthrough' }),
  session: false,
  security: { checkOrigin: true },
});
