// Accessibility check with axe (WCAG 2.2 A/AA) on the main public pages and /account, in the light and dark themes (D134).
// Fails on any serious or critical violation. Uses the installed Chrome, so no browser download.
// Run: npm run test:a11y            (the live site)
//      A11Y_URL=http://localhost:4321 npm run test:a11y   (the local preview)
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { AxeBuilder } from '@axe-core/playwright';

const BASE = process.env.A11Y_URL ?? 'https://protonics.co.in';
const browser = await chromium.launch({ channel: 'chrome' });
after(() => browser.close());

// /account needs a signed-in visitor: give the page a stored session and answer its two data requests.
async function signedIn(page) {
  const user = { id: '00000000-0000-0000-0000-0000000000aa', email: 'test.customer@example.com', user_metadata: { name: 'Test Customer' } };
  await page.addInitScript((u) => {
    localStorage.setItem('sb-a11y-auth-token', JSON.stringify({ access_token: 'x', refresh_token: 'x', expires_at: 4102444800, token_type: 'bearer', user: u }));
  }, user);
  await page.route('**/auth/v1/user', (r) => r.fulfill({ json: user }));
  await page.route('**/rest/v1/waitlist**', (r) => r.fulfill({ json: [] }));
}

const PAGES = [['/', null], ['/services', null], ['/enquiry', null], ['/account', signedIn], ['/contact', null], ['/login', null], ['/forgot-password', null]];
for (const colorScheme of ['light', 'dark']) for (const [path, setup] of PAGES) {
  test(`${path} (${colorScheme}): no serious or critical WCAG 2.2 AA violations`, async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.emulateMedia({ reducedMotion: 'reduce', colorScheme });
    if (setup) await setup(page);
    await page.goto(BASE + path, { waitUntil: 'load' });
    await page.waitForTimeout(1500);
    const { violations } = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .exclude('.cf-turnstile') // Cloudflare's own widget
      .analyze();
    const bad = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
    await context.close();
    assert.deepEqual(bad.map((v) => `${v.impact} ${v.id}: ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`), []);
  });
}
