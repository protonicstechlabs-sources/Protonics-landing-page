import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// API routes import Cloudflare's runtime env; tests swap in fake settings (no real services are called).
export default defineConfig({
  resolve: { alias: { 'cloudflare:workers': fileURLToPath(new URL('./tests/cf-env.js', import.meta.url)) } },
  // The database tests replay every migration in an in-process Postgres (PGlite); that takes longer than the defaults.
  test: { testTimeout: 30000, hookTimeout: 120000 },
});
