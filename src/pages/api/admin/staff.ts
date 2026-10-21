import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { configured, serverDb, userDb } from '../../../lib/db';
import { json } from '../../../lib/server';
import { passwordProblem } from '../../../lib/password';

// Adding an employee needs a login, and creating logins needs the service key, so this step runs here.
// Who may do it is still decided by the database: the staff row is written with the caller's own token,
// so row-level security checks employees:manage on a verified admin session and the history records who did it.
export const POST: APIRoute = async ({ request }) => {
  if (!configured || !env.SUPABASE_SERVICE_ROLE_KEY) return json({ error: 'The database is not connected yet.' }, 503);
  const me = userDb(request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '');
  const { data: allowed } = await me.rpc('has_perm', { area: 'employees', action: 'manage' });
  if (!allowed) return json({ error: 'You don’t have permission to add employees.' }, 403);

  const { name, email, password, perms } = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  if (typeof email !== 'string' || typeof password !== 'string') {
    return json({ error: 'Enter an email and a temporary password of at least 8 characters.' }, 422);
  }
  const weak = passwordProblem(password); // the same rule as sign-up (DECISIONS D83)
  if (weak) return json({ error: weak }, 422);
  const admin = serverDb().auth.admin;
  const { data, error } = await admin.createUser({ email, password, email_confirm: true, user_metadata: { name } });
  if (error || !data.user) {
    return json({ error: /already/i.test(error?.message ?? '') ? 'That email already has an account.' : 'Couldn’t create the login. Check the email address.' }, 400);
  }
  const { error: saved } = await me.from('staff').insert({
    user_id: data.user.id, role: 'employee', name, perms: Array.isArray(perms) ? perms.map(String) : [],
  });
  if (saved) {
    await admin.deleteUser(data.user.id);
    return json({ error: 'Couldn’t save the employee. Check the name and try again.' }, 400);
  }
  return json({ ok: true });
};
