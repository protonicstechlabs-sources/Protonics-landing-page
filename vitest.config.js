import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// API routes import Cloudflare's runtime env; tests swap in fake settings (no real services are called).
export default defineConfig({
  resolve: { alias: { 'cloudflare:workers': fileURLToPath(new URL('./tests/cf-env.js', import.meta.url)) } },
});
