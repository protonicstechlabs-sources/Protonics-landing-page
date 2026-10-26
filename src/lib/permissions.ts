// The employee permission grid (DECISIONS D109): every area × every action is shown. A box can be ticked only
// where the database checks it (has_perm and row-level security, migration 0015); staff.perms refuses anything
// else. The rest show greyed. Employees never publish. Shared by the admin page and the tests.
export const ACTIONS = ['view', 'add', 'edit', 'delete', 'approve', 'manage'];
export const AREAS: [string, string, string[]][] = [
  ['enquiries', 'Leads', ['view', 'add', 'edit', 'delete']],
  ['projects', 'Projects', ['view', 'add', 'edit', 'delete']],
  ['clients', 'Clients', ['view', 'add', 'edit', 'delete']],
  ['reviews', 'Reviews', ['view', 'approve', 'delete']],
  ['catalog', 'Catalog', ['view', 'add', 'edit', 'delete']],
  ['work', 'Our Work', ['view', 'add', 'edit', 'delete']],
  ['editor', 'Website', ['view', 'edit']],
  ['finance', 'Money', ['view', 'add', 'edit', 'delete', 'approve']],   // approve: confirm billing tasks
  ['analytics', 'Analytics', ['view']],
  ['employees', 'Employees', ['view', 'add', 'edit', 'delete']],
  ['history', 'History', ['view']],
];
// "Whose": every record, or only the ones assigned to the person (a lead's "Assigned to"; a project's team).
export const SCOPED = ['enquiries', 'projects', 'clients'];
export const PERMS = AREAS.flatMap(([area, , acts]) => acts.map((a) => `${area}:${a}`));
export const unavailable = (area: string, action: string) =>
  action === 'approve' && ['catalog', 'work', 'editor'].includes(area) ? 'Only the founders publish' : 'Not available for this area';
