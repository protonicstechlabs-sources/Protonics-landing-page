// Admin portal client. The database (row-level security + has_perm) is the lock; `can` below only hides
// controls a person couldn't use anyway. Every change lands in audit_log through database triggers.
import { sb as client, token } from './auth';
import { DEFAULT_SECTIONS, STYLES, emptyFields, validate, type Section } from '../lib/sections';

type Row = Record<string, any>;
type Kid = Node | string | null | undefined | false | Kid[];
const sb = client!;
const q = <T extends HTMLElement = HTMLElement>(s: string, r: ParentNode = document) => r.querySelector(s) as T;

// Tiny DOM builder: values always go in as text, never as HTML.
function h(tag: string, props: Row | null = null, ...kids: Kid[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') (el as HTMLInputElement).value = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of kids.flat(9 as 1)) if (c) el.append(c as Node | string);
  return el;
}
const cap = (s: string) => s[0].toUpperCase() + s.slice(1).replace('_', ' ');
const opts = (list: (string | [string, string])[], cur: string, props: Row = {}) =>
  h('select', props, ...list.map((o) => {
    const [v, label] = Array.isArray(o) ? o : [o, cap(o)];
    return h('option', { value: v, selected: v === (cur ?? '') }, label);
  }));
const dl = (pairs: [string, unknown][]) =>
  h('dl', null, ...pairs.filter(([, v]) => v).map(([k, v]) => [h('dt', null, k), h('dd', null, String(v))]));
const btn = (label: string, onclick: () => unknown, quiet = true) =>
  h('button', { class: quiet ? 'btn btn--quiet' : 'btn', type: 'button', onclick }, label);

// Scheduling is entered and shown in IST (REQUIREMENTS §11); India has no daylight saving, so +05:30 is fixed.
const when = (iso?: string | null) =>
  iso ? `${new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })} IST` : '';
const toLocal = (iso?: string | null) => (iso ? new Date(Date.parse(iso) + 19800e3).toISOString().slice(0, 16) : '');
const fromLocal = (v?: string) => (v ? new Date(`${v}:00+05:30`).toISOString() : null);
const isLive = (r: Row) => r.publish_at && Date.parse(r.publish_at) <= Date.now();
const state = (r: Row) => (!r.publish_at ? 'Draft' : isLive(r) ? 'Live' : `Scheduled · ${when(r.publish_at)}`);

// ===== Permissions (mirror of has_perm in the migration) =====
const AREAS: [string, string, string[]][] = [
  ['enquiries', 'Enquiries', ['view', 'edit']],
  ['reviews', 'Reviews', ['view', 'approve', 'delete']],
  ['catalog', 'Catalog', ['view', 'add', 'edit', 'delete']],
  ['work', 'Our Work', ['view', 'add', 'edit', 'delete']],
  ['editor', 'Website', ['view', 'edit']],
  ['employees', 'Employees', ['view', 'manage']],
  ['history', 'History', ['view']],
];
const ACTIONS = ['view', 'add', 'edit', 'delete', 'approve', 'manage'];
const ROLE: Row = { founder: 'Founder', cofounder: 'Co-founder', employee: 'Employee' };
let me: Row;
const can = (area: string, action: string) =>
  me.role === 'founder'
  || (me.role === 'cofounder' && !(area === 'catalog' && action === 'delete'))
  || (me.role === 'employee' && action !== 'publish' && me.perms.includes(`${area}:${action}`));

// ===== Messages and saving =====
const msg = (text = '') => {
  const m = q('[data-view]:not([hidden]) [data-msg]');
  m.textContent = text;
  m.hidden = !text;
  if (text) m.focus();
};
const why = (m = '') =>
  m.includes('not_allowed_to_publish') ? 'Only the founders can publish, schedule, or change something already published.'
  : m.includes('duplicate') ? 'That web address is already used. Please choose another.'
  : m.includes('row-level security') || m.includes('permission') ? 'You don’t have permission to do that.'
  : m.includes('violates') ? 'Please check the fields: something is missing, too long, or doesn’t fit this type.'
  : 'Something went wrong. Please try again.';
// Row-level security hides rows instead of failing, so a write that touched nothing was not allowed.
async function save(p: PromiseLike<{ data: any; error: any }>) {
  const { data, error } = await p;
  if (error || !data?.length) return msg(error ? why(error.message) : why('permission')), null;
  msg();
  return data as Row[];
}
const upd = (table: string, id: string, patch: Row, key = 'id') => sb.from(table).update(patch).eq(key, id).select();
const remove = (table: string, id: string, what: string) =>
  btn('Delete', async () => {
    if (confirm(`Delete this ${what}? This can’t be undone.`) && (await save(sb.from(table).delete().eq('id', id).select()))) route();
  });

function onSubmit(form: HTMLElement, fn: (f: Record<string, string>, form: HTMLFormElement) => Promise<unknown>) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = form as HTMLFormElement;
    const bad = [...f.querySelectorAll<HTMLInputElement>('input, textarea, select')].find((i) => !i.checkValidity());
    if (bad) return bad.reportValidity();
    const b = q<HTMLButtonElement>('[type="submit"]', f);
    if (b) b.disabled = true;
    try { await fn(Object.fromEntries(new FormData(f)) as Record<string, string>, f); } finally { if (b) b.disabled = false; }
  });
  return form;
}
const status = () => h('p', { class: 'muted', role: 'status' });

// ===== Sign-in: password, then an emailed code (both checked by the database) =====
const view = (name: string) => document.querySelectorAll<HTMLElement>('[data-view]').forEach((v) => (v.hidden = v.dataset.view !== name));
let email = '';

function boot() {
  onSubmit(q('[data-form="password"]'), async (f) => {
    email = f.email.trim();
    const { error } = await sb.auth.signInWithPassword({ email, password: f.password });
    if (error) return msg('That email and password don’t match.');
    const { data: ok } = await sb.rpc('begin_admin_login');
    await sb.auth.signOut({ scope: 'local' });
    if (!ok) return msg('This account doesn’t have admin access.');
    const { error: sent } = await sb.auth.signInWithOtp({ email, options: { shouldCreateUser: false } });
    if (sent) return msg('We couldn’t send the code. Please wait a minute and try again.');
    q('[data-email]').textContent = email;
    view('code');
    q('#a-code').focus();
  });

  onSubmit(q('[data-form="code"]'), async (f) => {
    const { error } = await sb.auth.verifyOtp({ email, token: f.code.trim(), type: 'email' });
    if (error) return msg('That code didn’t work. Check the latest email.');
    const { data: ok } = await sb.rpc('finish_admin_login');
    if (ok) return start();
    await sb.auth.signOut({ scope: 'local' });
    view('password');
    msg('That took longer than 10 minutes. Please start again.');
  });
  q('[data-restart]').addEventListener('click', () => view('password'));
  q('[data-logout]').addEventListener('click', async () => { await sb.auth.signOut({ scope: 'local' }); location.hash = ''; location.reload(); });
  start();
}

async function start() {
  const { data: { session } } = await sb.auth.getSession();
  const { data: ok } = session ? await sb.rpc('is_staff') : { data: false };
  if (!ok) return view('password');
  me = (await sb.from('staff').select('*').eq('user_id', session!.user.id).single()).data;
  q('[data-who]').textContent = `${me.name} · ${ROLE[me.role]}`;
  q('[data-tabs]').replaceChildren(...tabs().map(([id, label]) =>
    h('a', { class: 'chip', href: `#${id}`, onclick: () => location.hash === `#${id}` && route() }, label)));
  view('shell');
  route();
}

// ===== Areas =====
const panel = () => q('[data-panel]');
const show = (...kids: Kid[]) => panel().replaceChildren(...(kids.flat(9 as 1).filter(Boolean) as Node[]));
const PANELS: Record<string, () => Promise<unknown>> = { enquiries, reviews, catalog, work, editor: website, employees, history, account };
const tabs = () => [...AREAS.filter(([a]) => can(a, 'view')).map(([a, l]) => [a, l]), ['account', 'Your password']];

async function route() {
  const ids = tabs().map(([id]) => id);
  const id = ids.includes(location.hash.slice(1)) ? location.hash.slice(1) : ids[0];
  document.querySelectorAll('[data-tabs] a').forEach((a) =>
    a.getAttribute('href') === `#${id}` ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current'));
  msg();
  show(h('p', { class: 'muted' }, 'Loading…'));
  await PANELS[id]();
}
addEventListener('hashchange', () => me && route());

const names = async (table: string, col = 'name', key = 'id') =>
  Object.fromEntries(((await sb.from(table).select(`${key}, ${col}`)).data ?? []).map((r: Row) => [r[key], r[col]]));
const empty = (rows: Row[] | null, text: string) => (rows?.length ? null : h('p', { class: 'muted' }, text));

async function enquiries() {
  const [{ data, error }, offs] = await Promise.all([
    sb.from('enquiries').select('*').order('created_at', { ascending: false }).limit(200),
    names('offerings'),
  ]);
  if (error) return msg(why(error.message));
  show(h('h2', null, 'Enquiries'), empty(data, 'No enquiries yet.'), data.map((e: Row) => h('article', { class: 'item' },
    h('div', { class: 'row' }, e.urgent && h('span', { class: 'urgent' }, 'Urgent'), h('strong', null, e.name), e.business && h('span', null, e.business), h('span', { class: 'muted' }, when(e.created_at))),
    dl([
      ['Email', e.email], ['Phone', e.phone], ['Services', e.offering_ids.map((id: string) => offs[id] ?? 'Removed item').join(', ')],
      ['Meeting', e.meeting_type === 'call' ? 'Call' : 'In person'], ['Preferred time', when(e.preferred_at)],
      ['Generally free', e.flexible_window], ['About the project', e.description], ['Heard about us', e.referral],
    ]),
    h('label', { class: 'check' }, 'Status', opts(['new', 'reviewing', 'contacted', 'closed'], e.status, {
      class: 'inline', disabled: !can('enquiries', 'edit'),
      onchange: (ev: Event) => save(upd('enquiries', e.id, { status: (ev.target as HTMLSelectElement).value })),
    })),
  )));
}

const LABELS: [string, string][] = [['client', 'Client'], ['verified', 'Verified user'], ['public', 'Public']];
async function reviews() {
  const { data, error } = await sb.from('reviews').select('*').order('created_at', { ascending: false }).limit(200);
  if (error) return msg(why(error.message));
  const first: Row = { pending: 0, approved: 1, rejected: 2 };
  data.sort((a: Row, b: Row) => first[a.status] - first[b.status]);
  const mod = can('reviews', 'approve');
  const set = (id: string, patch: Row) => save(upd('reviews', id, patch)).then((ok) => ok && route());
  show(h('h2', null, 'Reviews'), empty(data, 'No reviews yet.'), data.map((r: Row) => h('article', { class: 'item' },
    h('div', { class: 'row' }, h('strong', null, r.name), h('span', { class: 'tag' }, cap(r.status)),
      h('span', null, `${r.rating} of 5 stars`)),
    h('p', null, r.body),
    dl([['Email (private)', r.email], ['Sent', when(r.created_at)], ['Moderated', when(r.moderated_at)]]),
    h('div', { class: 'row' },
      h('label', { class: 'check' }, 'Label', opts(LABELS, r.label, {
        class: 'inline', disabled: !mod, onchange: (ev: Event) => save(upd('reviews', r.id, { label: (ev.target as HTMLSelectElement).value })),
      })),
      mod && r.status !== 'approved' && btn('Approve', () => set(r.id, { status: 'approved' }), false),
      mod && r.status !== 'rejected' && btn('Reject', () => set(r.id, { status: 'rejected' })),
      can('reviews', 'delete') && remove('reviews', r.id, 'review')),
  )));
}

// ===== Catalog and Our Work: one generic editor =====
type Field = { name: string; label: string; type?: string; list?: (string | [string, string])[]; ref?: string; required?: boolean; max?: number; help?: string };
const kinds: [string, string][] = [['service', 'Service'], ['product', 'Product']];
const SPECS: Record<string, { area: string; title: string; one: string; fields: Field[] }> = {
  categories: { area: 'catalog', title: 'Categories', one: 'category', fields: [
    { name: 'kind', label: 'For', type: 'select', list: kinds },
    { name: 'name', label: 'Name', required: true, max: 120 },
    { name: 'slug', label: 'Web address', help: 'Lowercase letters, numbers and dashes. Filled from the name if empty.' },
    { name: 'summary', label: 'Summary', type: 'textarea', max: 400 },
    { name: 'sort', label: 'Order', type: 'number' },
  ] },
  offerings: { area: 'catalog', title: 'Services and products', one: 'service or product', fields: [
    { name: 'kind', label: 'Type', type: 'select', list: kinds },
    { name: 'category_id', label: 'Category', type: 'select', ref: 'categories' },
    { name: 'name', label: 'Name', required: true, max: 120 },
    { name: 'slug', label: 'Web address', help: 'Lowercase letters, numbers and dashes. Filled from the name if empty.' },
    { name: 'summary', label: 'Summary', type: 'textarea', max: 400 },
    { name: 'body', label: 'Details', type: 'textarea', max: 8000 },
    { name: 'benefits', label: 'Benefits, one per line', type: 'lines' },
    { name: 'product_type', label: 'Product type', type: 'select', list: [['', 'Not a product'], 'hardware', 'software', 'integrated'] },
    { name: 'action', label: 'Visitor action', type: 'select', list: [['enquiry', 'Enquiry'], ['waitlist', 'Waitlist'], ['download', 'Download']], help: 'Services always use Enquiry.' },
    { name: 'images', label: 'Image addresses, one per line', type: 'lines' },
    { name: 'sort', label: 'Order', type: 'number' },
    { name: 'featured', label: 'Feature on the homepage', type: 'check' },
  ] },
  work_posts: { area: 'work', title: 'Our Work', one: 'post', fields: [
    { name: 'title', label: 'Title', required: true, max: 120 },
    { name: 'slug', label: 'Web address', help: 'Lowercase letters, numbers and dashes. Filled from the title if empty.' },
    { name: 'body', label: 'One short paragraph', type: 'textarea', required: true, max: 700 },
    { name: 'images', label: 'Image addresses, one per line', type: 'lines' },
    { name: 'offering_id', label: 'Related service or product', type: 'select', ref: 'offerings' },
    { name: 'featured', label: 'Feature on the homepage', type: 'check' },
  ] },
};

function input(f: Field, v: any, refs: Row) {
  const id = `f-${f.name}`;
  if (f.type === 'check') return h('label', { class: 'check field--full' }, h('input', { type: 'checkbox', name: f.name, checked: Boolean(v) }), f.label);
  const long = f.type === 'textarea' || f.type === 'lines';
  const el = long ? h('textarea', { id, name: f.name, maxlength: f.max, required: f.required, value: f.type === 'lines' ? (v ?? []).join('\n') : v ?? '' })
    : f.type === 'select' ? opts(f.list ?? [['', 'None'], ...Object.entries(refs[f.ref!] ?? {}) as [string, string][]], v ?? '', { id, name: f.name })
    : h('input', { id, name: f.name, type: f.type ?? 'text', maxlength: f.max, required: f.required, value: v ?? '' });
  return h('div', { class: long ? 'field field--full' : 'field' }, h('label', { for: id }, f.label), el, f.help && h('span', { class: 'help' }, f.help));
}

function list(table: string, rows: Row[] | null) {
  const s = SPECS[table];
  return h('section', { class: 'stack' },
    h('div', { class: 'row' }, h('h2', null, s.title), can(s.area, 'add') && btn(`New ${s.one}`, () => editor(table), false)),
    empty(rows, 'Nothing here yet.'),
    (rows ?? []).map((r) => h('div', { class: 'item row' },
      h('strong', null, r.name ?? r.title), h('span', { class: 'tag' }, state(r)), r.kind && h('span', { class: 'muted' }, cap(r.kind)),
      btn('Open', () => editor(table, r)))));
}
async function catalog() {
  const [c, o] = await Promise.all([sb.from('categories').select('*').order('sort'), sb.from('offerings').select('*').order('kind').order('sort')]);
  show(list('categories', c.data), list('offerings', o.data));
}
async function work() {
  show(list('work_posts', (await sb.from('work_posts').select('*').order('publish_at', { ascending: false, nullsFirst: true })).data));
}

async function editor(table: string, row: Row = {}) {
  const s = SPECS[table];
  const publisher = can(s.area, 'publish');
  const locked = !publisher && row.publish_at; // employees edit drafts only
  const ro = locked || !can(s.area, row.id ? 'edit' : 'add');
  const refs = { categories: await names('categories'), offerings: await names('offerings') };
  const note = status();
  const choice = !row.publish_at ? 'draft' : isLive(row) ? 'now' : 'at';
  const radio = (v: string, label: string) => h('label', { class: 'check' }, h('input', { type: 'radio', name: 'publish', value: v, checked: choice === v }), label);

  const form = onSubmit(h('form', { class: 'form', novalidate: true },
    h('h2', null, row.id ? row.name ?? row.title : `New ${s.one}`),
    ro && h('p', null, locked ? 'This is live or scheduled, so only the founders can change it.' : 'You can view this but not change it.'),
    h('fieldset', { disabled: ro }, s.fields.map((f) => input(f, row[f.name], refs))),
    publisher && h('fieldset', null,
      h('legend', null, 'Publishing (India time, IST)'),
      h('div', { class: 'field field--full' }, radio('draft', 'Draft, not public'),
        radio('now', row.publish_at && isLive(row) ? `Live since ${when(row.publish_at)}` : 'Publish now'), radio('at', 'Schedule')),
      h('div', { class: 'field' }, h('label', { for: 'f-at' }, 'Publish at'), h('input', { id: 'f-at', name: 'publish_local', type: 'datetime-local', value: choice === 'at' ? toLocal(row.publish_at) : '' })),
      table === 'offerings' && h('div', { class: 'field' }, h('label', { for: 'f-dl' }, 'Downloads open at'),
        h('input', { id: 'f-dl', name: 'downloads_local', type: 'datetime-local', value: toLocal(row.downloads_at) }),
        h('span', { class: 'help' }, 'Downloadable products only. Empty keeps downloads closed.'))),
    note,
    h('div', { class: 'row' }, !ro && h('button', { class: 'btn', type: 'submit' }, 'Save'), btn('Back', route),
      row.id && can(s.area, 'delete') && (publisher || !row.publish_at) && remove(table, row.id, s.one)),
  ), async (f) => {
    const out: Row = {};
    for (const fd of s.fields) {
      const v = (f[fd.name] ?? '').trim();
      out[fd.name] = fd.type === 'check' ? fd.name in f : fd.type === 'lines' ? v.split('\n').map((x) => x.trim()).filter(Boolean)
        : fd.type === 'number' ? Number(v || 0) : v || null;
    }
    out.slug ??= String(out.name ?? out.title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80);
    if (publisher) {
      if (f.publish === 'at' && !f.publish_local) return msg('Pick the date and time to publish.');
      out.publish_at = f.publish === 'draft' ? null : f.publish === 'at' ? fromLocal(f.publish_local) : isLive(row) ? row.publish_at : new Date().toISOString();
      if (table === 'offerings') out.downloads_at = out.action === 'download' ? fromLocal(f.downloads_local) : null;
    }
    const saved = await save(row.id ? upd(table, row.id, out) : sb.from(table).insert(out).select());
    if (saved) await editor(table, saved[0]).then(() => (q('[role="status"]', panel()).textContent = 'Saved.'));
  });
  show(form, table === 'offerings' && row.id && row.action === 'download' && await files(row));
}

// Product files go to the private `downloads` bucket; visitors get one-minute links from /api/download.
async function files(o: Row): Promise<HTMLElement> {
  const { data } = await sb.from('offering_files').select('*').eq('offering_id', o.id).order('created_at');
  const box: HTMLElement = h('section', { class: 'item' }, h('h2', null, 'Download files'),
    h('p', { class: 'muted' }, 'Stored privately. Logged-in visitors can download them once downloads open.'),
    empty(data, 'No files yet.'),
    h('ul', null, (data ?? []).map((f: Row) => h('li', null, `${f.name} · ${(f.size_bytes / 1e6).toFixed(1)} MB`))),
    can('catalog', 'edit') && (can('catalog', 'publish') || !o.publish_at) && h('label', { class: 'btn btn--quiet' }, 'Upload a file',
      h('input', { type: 'file', class: 'sr-only', onchange: async (e: Event) => {
        const file = (e.target as HTMLInputElement).files?.[0];
        if (!file) return;
        const path = `${o.id}/${crypto.randomUUID()}-${file.name.replace(/[^\w.-]+/g, '-')}`;
        const up = await sb.storage.from('downloads').upload(path, file);
        if (up.error) return msg('The upload failed. Please try again.');
        const row = { offering_id: o.id, name: file.name, storage_path: path, size_bytes: file.size };
        if (await save(sb.from('offering_files').insert(row).select())) box.replaceWith(await files(o));
      } })));
  return box;
}

// ===== Website editor (slice 9, REQUIREMENTS §16): homepage sections, drafts, preview, publish, restore =====
// Drafts are saved by anyone with editor:edit; publishing and restoring are founder/co-founder only (database-enforced).
let draft: Section[] = [];
let dirty = false;

const styleName = (s: Section) => STYLES[s.style]?.label.split(':')[0] ?? s.style;
const summary = (s: Section) => {
  const first = STYLES[s.style]?.fields.find((f) => f.kind === 'text' || f.kind === 'textarea');
  return first ? String(s.fields[first.name] ?? '').slice(0, 60) : '';
};
const newId = () => `s${Math.random().toString(36).slice(2, 8)}`;

async function website() {
  const [d, v, who] = await Promise.all([
    sb.from('page_drafts').select('*').eq('page', 'home').maybeSingle(),
    sb.from('page_versions').select('*').eq('page', 'home').order('publish_at', { ascending: false }).order('id', { ascending: false }).limit(50),
    names('staff', 'name', 'user_id'),
  ]);
  if (d.error || v.error) return msg(why((d.error ?? v.error).message));
  const versions: Row[] = v.data ?? [];
  const live = versions.find((x) => isLive(x));
  draft = structuredClone(d.data?.sections ?? live?.sections ?? DEFAULT_SECTIONS);
  dirty = false;
  const edit = can('editor', 'edit');
  const pub = can('editor', 'publish');
  const note = status();
  note.textContent = d.data ? `Draft last saved ${when(d.data.updated_at)} by ${who[d.data.updated_by] ?? 'a staff member'}.`
    : live ? 'No draft yet: this is the live page.' : 'Nothing published yet: this is the built-in homepage.';
  const listBox = h('ol', { class: 'sec-list' });
  const editBox = h('div');
  const mark = () => { dirty = true; note.textContent = 'Unsaved changes.'; };

  const saveDraft = async () => {
    const problems = validate(draft);
    if (problems.length) return msg(problems.slice(0, 5).join(' ')), false;
    const ok = await save(sb.from('page_drafts').upsert({ page: 'home', sections: draft }).select());
    if (ok) { dirty = false; note.textContent = 'Draft saved.'; }
    return Boolean(ok);
  };

  // One way to reorder for both drag-and-drop and the ↑ ↓ buttons (the keyboard route).
  const reorder = (from: number, to: number, focus?: string) => {
    if (to < 0 || to >= draft.length || from === to) return;
    draft.splice(to, 0, draft.splice(from, 1)[0]);
    mark(); renderList();
    if (focus) q<HTMLButtonElement>(`[data-move="${to}-${focus}"]`, listBox)?.focus();
  };
  const renderList = () => {
    listBox.replaceChildren(...draft.map((s, i) => {
      const move = (to: number) => reorder(i, to, to < i ? 'up' : 'down');
      const li = h('li', { class: `item sec${s.visible ? '' : ' sec--hidden'}`, draggable: edit ? 'true' : null, 'data-i': i },
        edit && h('span', { class: 'grip', 'aria-hidden': 'true', title: 'Drag to reorder' }, '⋮⋮'),
        h('div', { class: 'sec-text' }, h('strong', null, styleName(s)), h('span', { class: 'muted' }, summary(s) || ' ')),
        h('div', { class: 'row sec-actions' },
          edit && h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: s.visible, onchange: (e: Event) => { s.visible = (e.target as HTMLInputElement).checked; mark(); renderList(); } }), 'Shown'),
          edit && h('button', { class: 'btn btn--quiet', type: 'button', 'data-move': `${i}-up`, 'aria-label': `Move ${styleName(s)} up`, disabled: i === 0, onclick: () => move(i - 1) }, '↑'),
          edit && h('button', { class: 'btn btn--quiet', type: 'button', 'data-move': `${i}-down`, 'aria-label': `Move ${styleName(s)} down`, disabled: i === draft.length - 1, onclick: () => move(i + 1) }, '↓'),
          btn(edit ? 'Edit' : 'View', () => fields(s)),
          edit && btn('Remove', () => { if (confirm(`Remove “${styleName(s)}” from the draft?`)) { draft.splice(i, 1); mark(); renderList(); editBox.replaceChildren(); } })));
      // Native drag and drop; the ↑ ↓ buttons are the keyboard way to do the same.
      li.addEventListener('dragstart', (e) => e.dataTransfer?.setData('text/plain', String(i)));
      li.addEventListener('dragover', (e) => e.preventDefault());
      li.addEventListener('drop', (e) => { e.preventDefault(); reorder(Number(e.dataTransfer?.getData('text/plain')), i); });
      return li;
    }));
  };

  const fields = (s: Section) => {
    const st = STYLES[s.style];
    const box = h('form', { class: 'form', novalidate: true },
      h('h3', null, styleName(s)),
      h('fieldset', { disabled: !edit }, st.fields.map((f) => {
        const id = `sf-${f.name}`;
        const val = s.fields[f.name];
        const text = f.kind === 'pairs' ? (val ?? []).map((p: Row) => `${p.title} | ${p.text}`).join('\n')
          : f.kind === 'list' ? (val ?? []).join('\n') : val ?? '';
        const long = f.kind === 'textarea' || f.kind === 'pairs' || f.kind === 'list';
        const el = long ? h('textarea', { id, name: f.name, value: text, maxlength: f.kind === 'textarea' ? f.max : null })
          : h('input', { id, name: f.name, value: text, maxlength: f.max, type: f.kind === 'image' ? 'url' : 'text' });
        const upload = f.kind === 'image' && edit && h('label', { class: 'btn btn--quiet' }, 'Upload a picture',
          h('input', { type: 'file', class: 'sr-only', accept: 'image/jpeg,image/png,image/webp', onchange: async (e: Event) => {
            const file = (e.target as HTMLInputElement).files?.[0];
            if (!file) return;
            if (file.size > 5e6) return msg('Please choose a picture under 5 MB.');
            const path = `home/${crypto.randomUUID()}-${file.name.replace(/[^\w.-]+/g, '-')}`;
            const up = await sb.storage.from('site-media').upload(path, file, { contentType: file.type });
            if (up.error) return msg('The upload failed. Please try again.');
            (el as HTMLInputElement).value = sb.storage.from('site-media').getPublicUrl(path).data.publicUrl;
          } }));
        return h('div', { class: long ? 'field field--full' : 'field' }, h('label', { for: id }, f.label), el, upload, f.help && h('span', { class: 'help' }, f.help));
      })),
      edit && h('div', { class: 'row' }, h('button', { class: 'btn', type: 'submit' }, 'Apply to draft'), btn('Close', () => editBox.replaceChildren())));
    onSubmit(box, async (f) => {
      for (const fd of st.fields) {
        const raw = (f[fd.name] ?? '').trim();
        const lines = raw.split('\n').map((x) => x.trim()).filter(Boolean);
        s.fields[fd.name] = fd.kind === 'pairs' ? lines.map((l) => { const [title, ...rest] = l.split('|'); return { title: title.trim(), text: rest.join('|').trim() }; })
          : fd.kind === 'list' ? lines : raw;
      }
      const problems = validate(draft);
      if (problems.length) return msg(problems.slice(0, 5).join(' '));
      mark(); renderList(); editBox.replaceChildren(); msg();
    });
    editBox.replaceChildren(box);
    q<HTMLElement>('input, textarea', box)?.focus();
  };

  const adder = edit && (() => {
    const pick = opts(Object.entries(STYLES).map(([k, st]) => [k, st.label.split(':')[0]] as [string, string]), 'text', { 'aria-label': 'Section style', class: 'inline' });
    return h('div', { class: 'row' }, pick, btn('Add section', () => {
      const style = (pick as HTMLSelectElement).value;
      if (STYLES[style].once && draft.some((s) => s.style === style)) return msg(`“${STYLES[style].label.split(':')[0]}” is already on the page.`);
      const s: Section = { id: newId(), style, visible: true, fields: emptyFields(style) };
      draft.push(s); mark(); renderList(); fields(s);
    }, false));
  })();

  const at = h('input', { type: 'datetime-local', name: 'at', 'aria-label': 'Publish at (IST)' }) as HTMLInputElement;
  const publish = async (when_: string | null) => {
    const problems = validate(draft);
    if (problems.length) return msg(problems.slice(0, 5).join(' '));
    if (dirty && !(await saveDraft())) return;
    const publish_at = when_ ?? new Date().toISOString();
    if (await save(sb.from('page_versions').insert({ page: 'home', sections: draft, publish_at }).select())) {
      await website();
      q('[role="status"]', panel()).textContent = when_ ? `Scheduled for ${when(publish_at)}.` : 'Published. The live homepage now shows this version.';
    }
  };

  show(
    h('div', { class: 'row' }, h('h2', null, 'Website: homepage'), h('a', { class: 'link', href: '/', target: '_blank', rel: 'noopener' }, 'Open the live page')),
    !edit && h('p', null, 'You can view the homepage sections but not change them.'),
    note,
    h('div', { class: 'row' },
      edit && btn('Save draft', saveDraft, false),
      btn('Preview', async () => {
        if (edit && dirty && !(await saveDraft())) return;
        const res = await fetch('/api/admin/preview', { method: 'POST', headers: { authorization: `Bearer ${await token()}` } });
        if (!res.ok) return msg('Preview isn’t available. Please sign in again.');
        open('/?preview=1', '_blank', 'noopener');
      }),
      edit && live && btn('Discard draft', async () => {
        if (!confirm('Replace the draft with the live page? Unsaved and saved draft changes will be lost.')) return;
        draft = structuredClone(live.sections);
        if (await saveDraft()) await website();
      })),
    pub && h('div', { class: 'row publish' },
      btn('Publish now', () => confirm('Publish this draft to the live homepage?') && publish(null), false),
      at, btn('Schedule', () => (at.value ? publish(fromLocal(at.value)) : msg('Pick the date and time to publish (India time).')))),
    !pub && edit && h('p', { class: 'muted' }, 'Only the founders can publish. Save your draft and ask them to review it.'),
    listBox, adder, editBox,
    h('section', { class: 'stack' }, h('h2', null, 'Published versions'),
      empty(versions, 'Nothing published yet.'),
      versions.map((x) => h('div', { class: 'item row' },
        h('strong', null, isLive(x) ? (x === live ? 'Live now' : 'Earlier') : 'Scheduled'),
        h('span', { class: 'muted' }, `${when(x.publish_at)} · by ${who[x.published_by] ?? 'a staff member'}${x.restored_from ? ` · restored from #${x.restored_from}` : ''}`),
        h('span', { class: 'tag' }, `#${x.id}`),
        pub && x !== live && isLive(x) && btn('Restore', async () => {
          if (!confirm(`Make version #${x.id} live again? This publishes a copy now; nothing else changes.`)) return;
          if (await save(sb.from('page_versions').insert({ page: 'home', sections: x.sections, restored_from: x.id }).select())) await website();
        })))),
  );
  renderList();
}

// ===== Employees =====
function grid(perms: string[]) {
  return h('div', { class: 'scroll field--full' }, h('table', { class: 'perm' },
    h('caption', { class: 'sr-only' }, 'Access permissions'),
    h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Area'), ACTIONS.map((a) => h('th', { scope: 'col' }, cap(a))))),
    h('tbody', null, AREAS.map(([area, label, acts]) => h('tr', null, h('th', { scope: 'row' }, label),
      ACTIONS.map((a) => h('td', null, acts.includes(a) && h('input', {
        type: 'checkbox', name: 'perm', value: `${area}:${a}`, checked: perms.includes(`${area}:${a}`), 'aria-label': `${label}: ${a}`,
      }))))))));
}

async function employees() {
  const { data, error } = await sb.from('staff').select('*').order('created_at');
  if (error) return msg(why(error.message));
  const manage = can('employees', 'manage');
  show(h('div', { class: 'row' }, h('h2', null, 'Employees'), manage && btn('Add an employee', () => person(), false)),
    data.map((p: Row) => h('div', { class: 'item row' }, h('strong', null, p.name), h('span', { class: 'tag' }, ROLE[p.role]),
      !p.active && h('span', { class: 'tag' }, 'Deactivated'),
      p.role === 'employee' && p.user_id !== me.user_id && btn(manage ? 'Edit' : 'View', () => person(p)))));
}

function person(p?: Row) {
  const ro = !can('employees', 'manage');
  show(onSubmit(h('form', { class: 'form', novalidate: true },
    h('h2', null, p ? p.name : 'Add an employee'),
    h('fieldset', { disabled: ro },
      input({ name: 'name', label: 'Name', required: true, max: 120 }, p?.name, {}),
      !p && input({ name: 'email', label: 'Email', type: 'email', required: true }, '', {}),
      !p && input({ name: 'password', label: 'Temporary password', type: 'password', required: true, help: 'At least 8 characters. Share it privately; they can change it after signing in.' }, '', {}),
      p && h('label', { class: 'check field--full' }, h('input', { type: 'checkbox', name: 'active', checked: p.active }), 'Active (can sign in)'),
      h('div', { class: 'field field--full' }, h('span', { class: 'label' }, 'Access permissions'),
        h('span', { class: 'help' }, 'Employees never publish, whatever is ticked here.'), grid(p?.perms ?? ['reviews:view', 'reviews:approve']))),
    h('div', { class: 'row' }, !ro && h('button', { class: 'btn', type: 'submit' }, 'Save'), btn('Back', route)),
  ), async (f, form) => {
    const perms = new FormData(form).getAll('perm');
    if (p) return (await save(upd('staff', p.user_id, { name: f.name.trim(), active: 'active' in f, perms }, 'user_id'))) && route();
    if (f.password.length < 8) return msg('The temporary password needs at least 8 characters.');
    // Creating a login needs the service key, so this one step runs on the server (src/pages/api/admin/staff.ts).
    const res = await fetch('/api/admin/staff', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${await token()}` },
      body: JSON.stringify({ name: f.name.trim(), email: f.email.trim(), password: f.password, perms }),
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) return msg(out.error ?? why());
    route();
  }));
}

// ===== History (REQUIREMENTS §28) =====
const ENTITY: Row = { staff: 'employee', categories: 'category', offerings: 'service or product', offering_files: 'product file', work_posts: 'Our Work post', reviews: 'review', enquiries: 'enquiry', page_drafts: 'website draft', page_versions: 'website version' };
const VERB: Row = { insert: 'Added', update: 'Changed', delete: 'Deleted' };
const short = (v: unknown) => { const t = typeof v === 'string' ? v : JSON.stringify(v); return t.length > 60 ? `${t.slice(0, 57)}…` : t; };
async function history() {
  const [{ data, error }, who] = await Promise.all([
    sb.from('audit_log').select('*').order('id', { ascending: false }).limit(200),
    names('staff', 'name', 'user_id'),
  ]);
  if (error) return msg(why(error.message));
  show(h('h2', null, 'History'), h('p', { class: 'muted' }, 'The latest 200 changes, newest first.'), empty(data, 'Nothing recorded yet.'),
    data.map((a: Row) => h('div', { class: 'item' },
      h('div', { class: 'row' }, h('strong', null, `${VERB[a.action]} ${ENTITY[a.entity] ?? a.entity}`), h('span', { class: 'muted' }, when(a.at))),
      h('span', null, `By ${who[a.actor] ?? (a.actor ? 'a staff member' : 'the system')}`),
      a.detail && h('span', { class: 'muted' }, a.action === 'update'
        ? Object.entries(a.detail).map(([k, v]) => `${k}: ${short(v)}`).join(' · ')
        : a.detail.name ?? a.detail.title ?? ''))));
}

async function account() {
  const note = status();
  show(onSubmit(h('form', { class: 'form', novalidate: true },
    h('h2', null, 'Change your password'),
    h('div', { class: 'field' }, h('label', { for: 'f-pw' }, 'New password'),
      h('input', { id: 'f-pw', name: 'password', type: 'password', autocomplete: 'new-password', required: true, minlength: 8 })),
    note, h('div', { class: 'row' }, h('button', { class: 'btn', type: 'submit' }, 'Change password')),
  ), async (f) => {
    const { error } = await sb.auth.updateUser({ password: f.password });
    if (error) return msg(`The password wasn’t changed: ${error.message}`);
    note.textContent = 'Password changed.';
  }));
}

if (client) boot(); // without Supabase the page only shows a 'not connected' note
