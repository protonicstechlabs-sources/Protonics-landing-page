import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { configured, serverDb, userDb } from '../../../lib/db';
import { json } from '../../../lib/server';
import { passwordProblem } from '../../../lib/password';

// Projects and Clients: every record ("all") or only the ones on projects the person is assigned to ("mine").
const scopeOf = (v: unknown) => Object.fromEntries(['projects', 'clients'].map((a) => [a, (v as Record<string, unknown> | null)?.[a] === 'mine' ? 'mine' : 'all']));

// Adding an employee needs a login, and creating logins needs the service key, so this step runs here.
// Who may do it is still decided by the database: the staff row is written with the caller's own token,
// so row-level security checks employees:add on a verified admin session and the history records who did it.
export const POST: APIRoute = async ({ request }) => {
  if (!configured || !env.SUPABASE_SERVICE_ROLE_KEY) return json({ error: 'The database is not connected yet.' }, 503);
  const me = userDb(request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '');
  const { data: allowed } = await me.rpc('has_perm', { area: 'employees', action: 'add' });
  if (!allowed) return json({ error: 'You don’t have permission to add employees.' }, 403);

  const { name, email, password, perms, scopes } = (await request.json().catch(() => ({}))) as Record<string, unknown>;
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
    user_id: data.user.id, role: 'employee', name, perms: Array.isArray(perms) ? perms.map(String) : [], scopes: scopeOf(scopes),
  });
  if (saved) {
    await admin.deleteUser(data.user.id);
    return json({ error: 'Couldn’t save the employee. Check the name and try again.' }, 400);
  }
  return json({ ok: true });
};

// Deleting an employee (Addendum 2, DECISIONS D107; needs employees:delete, D110) removes their login but keeps the staff row, so their past
// projects, pay, notes and History still say who did the work ("Former employee"). The row is marked first, with
// the caller's own token, so row-level security decides and History records who did it; then the login goes.
// A retry after a failed login removal finishes the job (the row is already marked, which the database reports).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const DELETE: APIRoute = async ({ request }) => {
  if (!configured || !env.SUPABASE_SERVICE_ROLE_KEY) return json({ error: 'The database is not connected yet.' }, 503);
  const token = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
  const me = userDb(token);
  const { data: allowed } = await me.rpc('has_perm', { area: 'employees', action: 'delete' });
  if (!allowed) return json({ error: 'You don’t have permission to delete employees.' }, 403);

  const { user_id: id } = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  if (typeof id !== 'string' || !UUID.test(id)) return json({ error: 'Choose an employee to delete.' }, 422);
  const { data: self } = await me.auth.getUser(token);
  if (!self.user || self.user.id === id) return json({ error: 'You can’t delete yourself.' }, 422);

  const { data, error } = await me.from('staff').update({ deleted_at: new Date().toISOString() })
    .eq('user_id', id).eq('role', 'employee').select('user_id');
  const already = error?.message.includes('former_employee');
  if (error && !already) return json({ error: 'Couldn’t delete the employee. Please try again.' }, 400);
  if (!already && !data?.length) return json({ error: 'That employee isn’t there, or you can’t change them.' }, 404);

  const { error: gone } = await serverDb().auth.admin.deleteUser(id);
  if (gone && !/not.?found/i.test(gone.message)) {
    return json({ error: 'They can no longer sign in, but removing their login didn’t finish. Press Delete employee again.' }, 502);
  }
  return json({ ok: true });
};
