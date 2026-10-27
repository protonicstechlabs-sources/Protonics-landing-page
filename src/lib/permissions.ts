// The employee permission grid (DECISIONS D109, D114): every box is clickable and checked by the database
// (has_perm, row-level security and the guard triggers in migrations 0015–0016); staff.perms refuses anything
// else. Analytics and History are view-only areas. Shared by the admin page and the tests.
export const ACTIONS = ['view', 'add', 'edit', 'delete', 'approve', 'manage'];
const ALL = ACTIONS;
export const AREAS: [string, string, string[]][] = [
  ['enquiries', 'Leads', ALL],
  ['projects', 'Projects', ALL],
  ['clients', 'Clients', ALL],
  ['reviews', 'Reviews', ALL],
  ['catalog', 'Catalog', ALL],
  ['work', 'Our Work', ALL],
  ['editor', 'Website', ALL],
  ['finance', 'Money', ALL],
  ['analytics', 'Analytics', ['view']],
  ['employees', 'Employees', ALL],
  ['history', 'History', ['view']],
];
// What the boxes beyond View/Add/Edit/Delete do, shown as the grid's hints.
export const MEANING: Record<string, string> = {
  'enquiries:approve': 'Start project from a lead', 'enquiries:manage': 'Assign leads to people',
  'projects:approve': 'Change a project’s stage', 'projects:manage': 'Choose the team (without fees)',
  'clients:approve': 'Set the Late payer label', 'clients:manage': 'Turn portal access on or off',
  'reviews:add': 'Add a review received offline', 'reviews:edit': 'Fix a review’s text', 'reviews:approve': 'Approve or reject reviews',
  'reviews:manage': 'Feature a review on the homepage',
  'catalog:approve': 'Publish', 'catalog:manage': 'Enable or disable items',
  'work:approve': 'Publish', 'work:manage': 'Feature on the homepage',
  'editor:add': 'Add sections', 'editor:delete': 'Remove sections', 'editor:approve': 'Publish', 'editor:manage': 'Restore an older version',
  'finance:approve': 'Confirm billing tasks', 'finance:manage': 'Change payment terms',
  'employees:approve': 'Turn on daily report emails', 'employees:manage': 'Change permissions and Whose',
};
// "Whose": every record, or only the ones assigned to the person.
export const SCOPED = ['enquiries', 'projects', 'clients', 'finance', 'history'];
export const WHOSE: Record<string, string> = {
  enquiries: 'leads assigned to them', projects: 'projects they’re on', clients: 'clients of their projects',
  finance: 'money of their projects', history: 'their own changes',
};
export const PERMS = AREAS.flatMap(([area, , acts]) => acts.map((a) => `${area}:${a}`));
