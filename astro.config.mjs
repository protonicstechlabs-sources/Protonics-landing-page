import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';

export default defineConfig({
  site: 'https://protonics.co.in', // placeholder: domain pending registry approval, not live
  output: 'server',
  adapter: cloudflare({ imageService: 'passthrough' }),
  session: false,
  security: { checkOrigin: true },
  build: { inlineStylesheets: 'always' }, // the CSS is small: inline it so no stylesheet blocks first paint
});
