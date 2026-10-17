// Loads the confirmed services into Supabase. Run once after the migration:
//   node --env-file=.dev.vars scripts/seed.mjs
import { createClient } from '@supabase/supabase-js';
import seed from '../supabase/seed.json' with { type: 'json' };

const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const now = new Date().toISOString();
const must = ({ data, error }) => { if (error) throw error; return data; };

const cats = must(await db.from('categories')
  .upsert(seed.categories.map((c) => ({ ...c, publish_at: now })), { onConflict: 'slug' }).select('id, slug'));
const idOf = Object.fromEntries(cats.map((c) => [c.slug, c.id]));
must(await db.from('offerings').upsert(seed.offerings.map(({ category, ...o }) => ({
  ...o, kind: 'service', category_id: idOf[category], featured: Boolean(o.featured), publish_at: now,
})), { onConflict: 'slug' }));
console.log(`Seeded ${cats.length} categories and ${seed.offerings.length} services.`);
