// Partial data (launch-ready, phase 1): if the database can't be reached, public pages still render. They show the
// confirmed services from seed.json and empty Our Work and reviews lists, instead of a 500 error page.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog, reviews, work } from '../src/lib/db';

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ message: 'upstream down' }), { status: 500, headers: { 'content-type': 'application/json' } }));
});

describe('when the database is unreachable', () => {
  it('the catalog falls back to the confirmed services', async () => {
    const { categories, offerings } = await catalog();
    expect(categories.length).toBeGreaterThan(0);
    expect(offerings.length).toBeGreaterThan(0);
    expect(offerings.every((o) => o.kind === 'service' && o.action === 'enquiry')).toBe(true);
  });
  it('Our Work and reviews come back empty, so their empty states show', async () => {
    expect(await work()).toEqual([]);
    expect(await reviews()).toEqual([]);
  });
});

describe('public reads are kept for a minute (launch-ready, phase 2)', () => {
  it('a second page view within 60 seconds reuses the catalog instead of asking the database again', async () => {
    vi.resetModules();
    const calls = [];
    vi.stubGlobal('fetch', async (input) => {
      calls.push(String(input instanceof Request ? input.url : input));
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const db = await import('../src/lib/db');
    await db.catalog(); await db.catalog(); await db.work(); await db.work();
    expect(calls.filter((u) => u.includes('/rest/v1/categories'))).toHaveLength(1);
    expect(calls.filter((u) => u.includes('/rest/v1/work_posts'))).toHaveLength(1);
  });
});
