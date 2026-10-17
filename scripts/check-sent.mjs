// Read-only: latest enquiries in the real Supabase, and the latest emails Resend reports. Never prints keys.
//   node --env-file=.dev.vars scripts/check-sent.mjs
import { createClient } from '@supabase/supabase-js';

const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const { data: rows, error } = await db.from('enquiries').select('name, email, urgent, status, created_at').order('created_at', { ascending: false }).limit(5);
console.log('Latest enquiries in Supabase:');
console.table(error ? [{ error: error.message }] : rows);

const res = await fetch('https://api.resend.com/emails?limit=5', { headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}` } });
const out = await res.json().catch(() => ({}));
console.log(`Latest emails in Resend (HTTP ${res.status}):`);
console.table(res.ok ? (out.data ?? []).map((e) => ({ to: [].concat(e.to).join(', '), subject: e.subject, status: e.last_event, at: e.created_at })) : [{ error: out.message ?? out.name }]);
