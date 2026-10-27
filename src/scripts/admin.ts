// Admin portal client. The database (row-level security + has_perm) is the lock; `can` below only hides
// controls a person couldn't use anyway. Every change lands in audit_log through database triggers.
import { arrived, sb as client, token } from './auth';
import { captchaFailed, captchaToken } from './captcha';
import { DEFAULT_SECTIONS, STYLES, emptyFields, validate, type Section } from '../lib/sections';
import { fullReport } from '../lib/report';
import { STATUS_CHOICES, SERVICE_TERMS, addMonths, finalAmount, inr, quote, isClosed, isDone, parsePaymentsCsv, progress, refundPlan, schedule, statusLabel, toPaise, trialEndsOn, type Terms } from '../lib/money';
import { PAGE_SIZE, orderEnquiries, pageOf } from '../lib/enquiry-list';
import { autoMap, checkRows, FIELDS, MAX_BYTES, MAX_ROWS, readLeadFile, toLeads } from '../lib/lead-file';
import { deadlines, matchesSearch, stageOf } from '../lib/project-view';
import { ACTIONS, AREAS, MEANING, SCOPED, WHOSE } from '../lib/permissions';
import { COUNTRIES, dialCode, formatPhone, splitPhone, toE164 } from '../lib/phone';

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

// ===== Permissions (the grid in src/lib/permissions.ts; the database checks every box) =====
const ROLE: Row = { founder: 'Founder', cofounder: 'Co-founder', employee: 'Employee' };
let me: Row;
const can = (area: string, action: string) =>
  me.role === 'founder'
  || (me.role === 'cofounder' && !(area === 'catalog' && action === 'delete'))
  || (me.role === 'employee' && me.perms.includes(`${area}:${action === 'publish' ? 'approve' : action}`));

// ===== Messages and saving =====
const msg = (text = '') => {
  const m = q('[data-view]:not([hidden]) [data-msg]');
  m.textContent = text;
  m.hidden = !text;
  if (text) m.focus();
};
const why = (m = '') =>
  m.includes('not_allowed_to_publish') ? 'Publishing, scheduling, or changing something already published needs the Approve box for this area.'
  : m.includes('confirm_task_first') ? 'A service is stopped or restarted only by confirming its task under Alerts and tasks.'
  : m.includes('task_already_closed') ? 'This task is already closed.'
  : m.includes('schedule_fixed') ? 'The schedule is fixed once dues exist. Cancel this plan and create a new one to change it.'
  : m.includes('bad_dates') ? 'Pick a date range of up to one year.'
  : m.includes('app_settings_site_url') ? 'Enter the site address starting with https://, with nothing after the domain.'
  : m.includes('app_settings_policy_version') ? 'Use up to 60 letters, numbers, dots, dashes or underscores, with no spaces.'
  : m.includes('customer_exists') ? 'This email already belongs to a client. Choose “Same client” or “A different person”.'
  : m.includes('reason_required') ? 'Please give a reason.'
  : m.includes('converted') ? 'A project was started from this enquiry, so it can’t be deleted.'
  : m.includes('bad_meeting') ? 'Choose a meeting type, a date and a time.'
  : m.includes('projects_final_price') ? 'The final amount must be the quoted amount less the discount.'
  : m.includes('former_employee') ? 'This person was deleted, so their record can’t be changed.'
  : m.includes('not_found') ? 'This was changed or removed in the meantime. Please reload.'
  : m.includes('not_allowed') ? 'You don’t have permission to do that.'
  : m.includes('payments_reference') ? 'A payment with that reference is already recorded, so it wasn’t counted twice.'
  : m.includes('foreign key') ? 'This is still linked to other records (payments, team or projects), so it can’t be deleted.'
  : m.includes('duplicate') ? 'That web address is already used. Please choose another.'
  : m.includes('row-level security') || m.includes('permission') ? 'You don’t have permission to do that.'
  : m.includes('violates') ? 'Please check the fields: something is missing, too long, or doesn’t fit this type.'
  : 'Something went wrong. Please try again.';
// Row-level security hides rows instead of failing, so a write that touched nothing was not allowed.
// A staff sign-in lasts 12 hours. When it has ended, a failed save says so; the screen (and the draft on it) stays,
// and signing in again in another tab refreshes the session here too, so pressing Save again works.
const EXPIRED = 'Your sign-in has ended, so this wasn’t saved. Your changes are still on this screen: open /admin in a new tab, sign in, then come back and save again.';
async function save(p: PromiseLike<{ data: any; error: any }>) {
  const { data, error } = await p;
  if (error || !data?.length) {
    const live = (await sb.rpc('is_staff')).data;
    return msg(!live ? EXPIRED : error ? why(error.message) : why('permission')), null;
  }
  msg();
  return data as Row[];
}
const upd = (table: string, id: string, patch: Row, key = 'id') => sb.from(table).update(patch).eq(key, id).select();
const remove = (table: string, id: string, what: string) =>
  btn('Delete', async () => {
    if (confirm(`Delete this ${what}? This can’t be undone.`) && (await save(sb.from(table).delete().eq('id', id).select()))) route();
  });

// Required fields get a red * (with "(required)" for screen readers) and the form gets one line saying so (D94).
function markRequired(form: HTMLElement) {
  const req = [...form.querySelectorAll<HTMLInputElement>('[required]')];
  for (const i of req) {
    const label = i.closest('label') ?? (i.id ? q(`label[for="${i.id}"]`, form) : null);
    if (label && !q('.req-star', label)) label.append(' ', h('span', { class: 'req-star', 'aria-hidden': 'true' }, '*'), h('span', { class: 'sr-only' }, '(required)'));
  }
  if (req.length && !q('.req-note', form)) form.prepend(h('p', { class: 'req-note' }, 'Fields marked * are required'));
}

function onSubmit(form: HTMLElement, fn: (f: Record<string, string>, form: HTMLFormElement) => Promise<unknown>) {
  markRequired(form);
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

// ===== Sign-in: password, then an emailed link or code (both checked by the database) =====
const view = (name: string) => document.querySelectorAll<HTMLElement>('[data-view]').forEach((v) => (v.hidden = v.dataset.view !== name));
let email = '';
// Supabase's default email has a sign-in link, not a code. The link comes back here (/admin) with the session in
// the address; that session counts as the emailed-code step and finishes the login (finish_admin_login).
let fromLink = /access_token=/.test(arrived);
let linkFailed = /error_code=|error=/.test(arrived);

function boot() {
  onSubmit(q('[data-form="password"]'), async (f) => {
    email = f.email.trim();
    // Each Supabase sign-in call carries a fresh "I am human" token once the captcha is on (DECISIONS D81).
    const human = () => captchaToken(q('[data-captcha]'));
    const { error } = await sb.auth.signInWithPassword({ email, password: f.password, options: { captchaToken: await human() } });
    if (error) return msg(captchaFailed(error.message) ? 'Please complete the “I am human” check and try again.' : 'That email and password don’t match.');
    const { data: ok } = await sb.rpc('begin_admin_login');
    await sb.auth.signOut({ scope: 'local' });
    if (!ok) return msg('This account doesn’t have admin access.');
    const { error: sent } = await sb.auth.signInWithOtp({ email, options: { shouldCreateUser: false, emailRedirectTo: `${location.origin}/admin`, captchaToken: await human() } });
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
  if (new URLSearchParams(location.search).has('reset')) { view('password'); msg('Your password is changed. Please sign in with the new one.'); }
  q('[data-logout]').addEventListener('click', async () => { await sb.auth.signOut({ scope: 'local' }); location.hash = ''; location.reload(); });
  start();
}

async function start() {
  const { data: { session } } = await sb.auth.getSession();
  let { data: ok } = session ? await sb.rpc('is_staff') : { data: false };
  if (session && !ok && fromLink) {
    fromLink = false;
    if ((await sb.rpc('finish_admin_login')).data) ok = (await sb.rpc('is_staff')).data;
    if (!ok) {
      await sb.auth.signOut({ scope: 'local' });
      view('password');
      return msg('That sign-in link took longer than 10 minutes, or a newer one was sent. Please sign in again.');
    }
  }
  if (!ok && linkFailed) {
    linkFailed = false;
    view('password');
    return msg('That sign-in link has expired or was already used. Please sign in again to get a new one.');
  }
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
const fill = (el: Element, ...kids: Kid[]) => el.replaceChildren(...(kids.flat(9 as 1).filter(Boolean) as Node[]));
const show = (...kids: Kid[]) => fill(panel(), ...kids);
const PANELS: Record<string, (sub?: string) => Promise<unknown>> = { enquiries, projects: projectsPanel, clients: clientsPanel, reviews, catalog, work, editor: website, finance: money, mine, analytics: analyticsPanel, reports: reportsPanel, privacy: privacyPanel, employees, history, account };
const tabs = () => [...AREAS.filter(([a]) => can(a, 'view')).map(([a, l]) => [a, l]),
  ...(can('finance', 'view') ? [] : [['mine', 'My work']]), ...(['founder', 'cofounder'].includes(me.role) ? [['reports', 'Reports and emails'], ['privacy', 'Privacy requests']] : []),
  ['account', 'Your password']];

async function route() {
  const ids = tabs().map(([id]) => id);
  const [hashId, sub] = location.hash.slice(1).split('/');   // #enquiries/<id> opens one enquiry
  const id = ids.includes(hashId) ? hashId : ids[0];
  document.querySelectorAll('[data-tabs] a').forEach((a) =>
    a.getAttribute('href') === `#${id}` ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current'));
  msg();
  show(h('p', { class: 'muted' }, 'Loading…'));
  await PANELS[id](id === hashId ? sub : undefined);
}
addEventListener('hashchange', () => me && route());

const names = async (table: string, col = 'name', key = 'id') =>
  Object.fromEntries(((await sb.from(table).select(`${key}, ${col}`)).data ?? []).map((r: Row) => [r[key], r[col]]));
// Staff names, with "(Former employee)" after anyone whose login was deleted: their past work keeps their name.
const staffNames = async () => Object.fromEntries(((await sb.from('staff').select('user_id, name, deleted_at')).data ?? [])
  .map((r: Row) => [r.user_id, r.deleted_at ? `${r.name} (Former employee)` : r.name]));
const empty = (rows: Row[] | null, text: string) => (rows?.length ? null : h('p', { class: 'muted' }, text));

// ===== Enquiries (Admin v2 Slice 3, FR-301–304): list, enquiry page, Start project =====
const MEETING: Row = { call: 'Call', online: 'Online meeting', in_person: 'In person' };
const ENQ_STATUSES: [string, string][] = [['new', 'New'], ['reviewing', 'Reviewing'], ['contacted', 'Contacted (waiting for reply)'],
  ['rescheduled', 'Re-scheduled'], ['another_meeting', 'One more meet'], ['closed', 'Closed (not made a customer)']];
const enqStatus = (s: string) => (s === 'converted' ? 'Became a customer' : ENQ_STATUSES.find(([v]) => v === s)?.[1] ?? s);
let enqPage = 0, enqEarlier = PAGE_SIZE;

// Database functions that return nothing: true when done, otherwise the message is shown (and an ended sign-in named).
async function rpcDone(fn: string, args: Row) {
  const { error } = await sb.rpc(fn, args);
  if (!error) return msg(), true;
  const live = (await sb.rpc('is_staff')).data;
  return msg(!live ? EXPIRED : why(error.message)), false;
}

// One meeting's fields: type, date and time (IST). Used by Reschedule and One more meet.
const meetingFields = (prefix: string, type = 'call') => [
  h('div', { class: 'field' }, h('label', { for: `${prefix}-type` }, 'Meeting type'),
    opts(Object.entries(MEETING) as [string, string][], type, { id: `${prefix}-type`, name: 'type' })),
  input({ name: 'date', label: 'Date', type: 'date', required: true }, '', {}),
  input({ name: 'time', label: 'Time (IST)', type: 'time', required: true }, '', {}),
].map((el, i) => (i ? retarget(el, prefix) : el));
// input() names its fields f-<name>; two forms on one page need their own ids.
function retarget(el: HTMLElement, prefix: string) {
  el.querySelectorAll('[id]').forEach((x) => { const id = `${prefix}-${x.id}`; el.querySelector(`[for="${x.id}"]`)?.setAttribute('for', id); x.id = id; });
  return el;
}

const SOURCE: Row = { website: '', manual: 'Added by hand', import: 'Imported' };
type LeadFilter = 'open' | 'closed' | 'deleted';
let enqFilter: LeadFilter = 'open';

async function enquiries(sub?: string) {
  if (sub === 'add') return addLeads();
  if (sub) return enquiryPage(sub);
  const base = sb.from('enquiries').select('id, name, urgent, status, source, preferred_at, flexible_window, created_at, deleted_at')
    .order('created_at', { ascending: false }).limit(2000);
  const query = enqFilter === 'deleted' ? base.not('deleted_at', 'is', null)
    : enqFilter === 'closed' ? base.is('deleted_at', null).eq('status', 'closed')
    : base.is('deleted_at', null).not('status', 'in', '(closed,converted)');   // converted leads live in Clients and Projects
  const [{ data, error }, meet] = await Promise.all([query, sb.from('enquiry_meetings').select('enquiry_id, at')]);
  if (error || meet.error) return msg(why((error ?? meet.error)!.message));
  const { upcoming, none, earlier } = orderEnquiries(data as any[], meet.data ?? []);
  const row = (e: Row) => h('li', null, h('a', { class: 'item enq-row', href: `#enquiries/${e.id}` },
    h('strong', null, e.name),
    h('span', { class: 'enq-tags' }, e.urgent ? h('span', { class: 'urgent' }, 'Urgent') : null, SOURCE[e.source] ? h('span', { class: 'tag' }, SOURCE[e.source]) : null),
    h('span', { class: 'enq-when' }, e.next ? when(e.next) : e.last ? when(e.last) : e.flexible_window ? `Generally free: ${e.flexible_window}` : 'No meeting yet'),
    h('span', { class: 'tag' }, enqStatus(e.status))));
  const pages = Math.max(1, Math.ceil(upcoming.length / PAGE_SIZE));
  enqPage = Math.min(enqPage, pages - 1);
  const go = (n: number) => () => { enqPage = n; enquiries(); };
  const filters: [LeadFilter, string][] = [['open', 'Open'], ['closed', 'Closed'], ...(can('enquiries', 'delete') ? [['deleted', 'Deleted (last 30 days)'] as [LeadFilter, string]] : [])];
  const intro: Record<LeadFilter, string> = {
    open: 'Soonest meeting first. A lead stays here until a project starts; then it moves to Clients and Projects.',
    closed: 'Leads closed without becoming a customer. Change the status on a lead to reopen it.',
    deleted: 'Deleted as spam or scam. Open one to restore it; after 30 days it is erased.',
  };
  show(
    h('div', { class: 'row' }, h('h2', null, 'Leads'),
      can('enquiries', 'add') && h('a', { class: 'btn', href: '#enquiries/add' }, 'Add / Import')),
    h('nav', { class: 'chips', 'aria-label': 'Which leads' }, filters.map(([k, label]) =>
      h('button', { type: 'button', class: 'chip', 'aria-pressed': String(enqFilter === k), onclick: () => { enqFilter = k; enqPage = 0; enquiries(); } }, label))),
    h('p', { class: 'muted' }, intro[enqFilter]),
    scopeNote('enquiries', 'Showing the leads assigned to you.'),
    !data.length && h('p', { class: 'empty' }, enqFilter === 'open'
      ? 'No open leads. They arrive from the “Tell us about your project” form, and you can add them with Add / Import.'
      : enqFilter === 'closed' ? 'No closed leads.' : 'Nothing was deleted in the last 30 days.'),
    upcoming.length > 0 && [h('h3', null, 'Upcoming meetings'), h('ul', { class: 'list' }, pageOf(upcoming, enqPage).map(row))],
    pages > 1 && h('nav', { class: 'row pager', 'aria-label': 'Pages of upcoming meetings' },
      btn('Previous', go(enqPage - 1)), h('span', { 'aria-live': 'polite' }, `Page ${enqPage + 1} of ${pages}`), btn('Next', go(enqPage + 1))),
    none.length > 0 && [h('h3', null, `No meeting yet (${none.length})`), h('ul', { class: 'list' }, none.slice(0, enqEarlier).map(row)),
      none.length > enqEarlier && btn('Show more', () => { enqEarlier += PAGE_SIZE; enquiries(); })],
    earlier.length > 0 && h('details', { class: 'earlier' }, h('summary', null, `Earlier (${earlier.length})`),
      h('ul', { class: 'list' }, earlier.slice(0, enqEarlier).map(row)),
      earlier.length > enqEarlier && btn('Show more', () => { enqEarlier += PAGE_SIZE; enquiries(); })),
  );
  const pagerBtns = panel().querySelectorAll<HTMLButtonElement>('.pager button');
  if (pagerBtns.length) { pagerBtns[0].disabled = enqPage === 0; pagerBtns[1].disabled = enqPage >= pages - 1; }
}

// wa.me needs the country code: a 10-digit Indian mobile gets 91 in front.
const waNumber = (phone: string) => { const d = phone.replace(/\D/g, ''); return d.length === 10 ? `91${d}` : d.replace(/^0+/, ''); };

async function enquiryPage(id: string) {
  const [{ data: e, error }, notes, meets, offs, people, project, canvas] = await Promise.all([
    sb.from('enquiries').select('*').eq('id', id).maybeSingle(),
    sb.from('enquiry_notes').select('*').eq('enquiry_id', id).order('created_at', { ascending: false }),
    sb.from('enquiry_meetings').select('*').eq('enquiry_id', id).order('at'),
    names('offerings'), staffNames(),
    can('projects', 'view') ? sb.from('projects').select('id').eq('enquiry_id', id).maybeSingle() : Promise.resolve({ data: null }),
    sb.from('lead_canvas').select('*').eq('enquiry_id', id).maybeSingle(),
  ]);
  const back = h('a', { class: 'link', href: '#enquiries' }, '← All leads');
  if (error) return msg(why(error.message));
  if (!e) return show(back, h('p', { class: 'empty' }, 'This lead no longer exists. It may have been erased after a privacy request or 30 days after deletion.'));
  const converted = e.status === 'converted' || !!project.data;
  const edit = can('enquiries', 'edit') && !e.deleted_at;
  const again = () => enquiryPage(id);
  const assignable = can('enquiries', 'manage') && !e.deleted_at && me.scopes?.enquiries !== 'mine';
  const pick = assignable ? ((await sb.from('staff').select('user_id, name').eq('active', true).is('deleted_at', null).order('name')).data ?? []) : [];
  const assignField = h('label', { class: 'check' }, 'Assigned to', assignable
    ? opts([['', 'Nobody'], ...pick.map((x: Row) => [x.user_id, x.name] as [string, string]),
      ...(e.assigned_to && !pick.some((x: Row) => x.user_id === e.assigned_to) ? [[e.assigned_to, people[e.assigned_to] ?? 'Someone else'] as [string, string]] : [])],
    e.assigned_to ?? '', { class: 'inline', onchange: async (ev: Event) => { if (await save(upd('enquiries', id, { assigned_to: (ev.target as HTMLSelectElement).value || null }))) again(); } })
    : h('strong', null, e.assigned_to ? (e.assigned_to === me.user_id ? 'You' : people[e.assigned_to] ?? 'Someone else') : 'Nobody'));

  const statusField = h('label', { class: 'check' }, 'Status', converted ? h('strong', null, enqStatus('converted'))
    : opts(ENQ_STATUSES, e.status, { class: 'inline', disabled: !edit,
      onchange: async (ev: Event) => { if (await save(upd('enquiries', id, { status: (ev.target as HTMLSelectElement).value }))) again(); } }));
  const reach = h('div', { class: 'row' },
    e.phone && h('a', { class: 'btn', href: `tel:${e.phone.replace(/[^\d+]/g, '')}` }, `Call ${formatPhone(e.phone)}`),
    e.phone && h('a', { class: 'btn btn--quiet', href: `https://wa.me/${waNumber(e.phone)}`, target: '_blank', rel: 'noopener' },
      'WhatsApp', h('span', { class: 'sr-only' }, ' (opens in a new tab)')),
    e.email && h('a', { class: 'btn btn--quiet', href: `mailto:${e.email}` }, 'Email'),
    statusField, assignField);

  // Notes canvas: free writing that saves itself (a second after you stop typing, and when you leave the field or page).
  const saved = h('span', { class: 'muted', role: 'status' }, canvas.data ? `Saved ${when(canvas.data.updated_at)}` : '');
  const area = h('textarea', { class: 'canvas', id: 'f-canvas', maxlength: 20000, disabled: !edit, value: canvas.data?.body ?? '',
    'aria-describedby': 'canvas-help' }) as HTMLTextAreaElement;
  let timer = 0, last = area.value, exists = !!canvas.data;
  const store = async () => {
    clearTimeout(timer);
    if (area.value === last || !edit) return;
    const body = area.value;
    saved.textContent = 'Saving…';
    const { error: err } = exists
      ? await sb.from('lead_canvas').update({ body, updated_at: new Date().toISOString(), updated_by: me.user_id }).eq('enquiry_id', id)
      : await sb.from('lead_canvas').insert({ enquiry_id: id, body, updated_by: me.user_id });
    if (err) { saved.textContent = 'Not saved. Check your connection; your text is still here.'; return; }
    exists = true; last = body;
    saved.textContent = `Saved ${when(new Date().toISOString())}`;
  };
  area.addEventListener('input', () => { clearTimeout(timer); timer = window.setTimeout(store, 1000); saved.textContent = 'Unsaved changes'; });
  area.addEventListener('blur', store);
  addEventListener('pagehide', store, { once: true });

  const callForm = edit && onSubmit(h('form', { class: 'form', novalidate: true },
    h('h4', null, 'Log a call'),
    h('fieldset', null,
      input({ name: 'date', label: 'Date', type: 'date', required: true }, today(), {}),
      input({ name: 'time', label: 'Time (IST)', type: 'time', required: true }, new Date(Date.now() + 19800e3).toISOString().slice(11, 16), {}),
      input({ name: 'they_said', label: 'What they said', type: 'textarea', max: 2000 }, '', {}),
      input({ name: 'i_said', label: 'What I said', type: 'textarea', max: 2000 }, '', {})),
    h('button', { class: 'btn btn--quiet', type: 'submit' }, 'Add to call log')), async (f) => {
    if (!f.they_said.trim() && !f.i_said.trim()) return msg('Write what they said, what you said, or both.');
    const row = { enquiry_id: id, kind: 'call', call_at: fromLocal(`${f.date}T${f.time}`), they_said: f.they_said.trim() || null, i_said: f.i_said.trim() || null, author: me.user_id };
    if (await save(sb.from('enquiry_notes').insert(row).select())) { await store(); again(); }
  });
  const log = (notes.data ?? []).map((n: Row) => h('li', null,
    h('span', { class: 'muted' }, `${when(n.kind === 'call' ? n.call_at : n.created_at)} · ${n.kind === 'call' ? 'Call' : n.kind === 'system' ? 'Change' : 'Note'} · ${people[n.author] ?? 'Former staff'}`),
    n.kind === 'call' ? [n.they_said && h('p', null, h('strong', null, 'They said: '), n.they_said), n.i_said && h('p', null, h('strong', null, 'I said: '), n.i_said)]
      : h('p', null, n.body)));

  const allMeetings = [
    ...(e.preferred_at ? [[when(e.preferred_at), MEETING[e.meeting_type], e.source === 'website' ? 'Requested on the form' : 'Set here']] : []),
    ...(e.call_slot_at ? [[when(e.call_slot_at), 'Call', 'Short call before the in-person meeting']] : []),
    ...(meets.data ?? []).map((x: Row) => [when(x.at), MEETING[x.type], `Added by ${people[x.created_by] ?? 'staff'}`]),
  ];
  const reschedule = edit && !converted && onSubmit(h('form', { class: 'form', novalidate: true },
    h('h4', null, e.preferred_at ? 'Reschedule' : 'Set a meeting'), h('fieldset', null, ...meetingFields('re', e.meeting_type ?? 'call')),
    h('p', { class: 'help' }, 'Sets the status to Re-scheduled and keeps the old time in the log.'),
    h('button', { class: 'btn btn--quiet', type: 'submit' }, e.preferred_at ? 'Reschedule' : 'Set meeting')), async (f) => {
    if (await rpcDone('reschedule_enquiry', { p_id: id, p_type: f.type, p_at: fromLocal(`${f.date}T${f.time}`) })) again();
  });
  const another = edit && !converted && e.preferred_at && onSubmit(h('form', { class: 'form', novalidate: true },
    h('h4', null, 'One more meet'), h('fieldset', null, ...meetingFields('more')),
    h('button', { class: 'btn btn--quiet', type: 'submit' }, 'Add meeting')), async (f) => {
    const ok = await save(sb.from('enquiry_meetings').insert({ enquiry_id: id, type: f.type, at: fromLocal(`${f.date}T${f.time}`), created_by: me.user_id }).select());
    if (ok && (await save(upd('enquiries', id, { status: 'another_meeting' })))) again();
  });
  const del = can('enquiries', 'delete') && !e.deleted_at && !converted && h('details', { class: 'danger-zone' },
    h('summary', null, 'Delete as spam or scam'),
    onSubmit(h('form', { class: 'form', novalidate: true },
      input({ name: 'reason', label: 'Reason', required: true, max: 500, help: 'Hidden from Leads and kept in History. You can restore it for 30 days; then it is erased.' }, '', {}),
      h('button', { class: 'btn btn--danger', type: 'submit' }, 'Delete lead')), async (f) => {
      if (await rpcDone('delete_enquiry', { p_id: id, p_reason: f.reason })) location.hash = '#enquiries';
    }));
  const restorable = e.deleted_at && Date.parse(e.deleted_at) > Date.now() - 30 * 86400e3;
  const startable = !converted && !e.deleted_at && can('enquiries', 'approve') && can('enquiries', 'edit');

  show(back,
    h('div', { class: 'row' }, h('h2', null, e.name), e.urgent && h('span', { class: 'urgent' }, 'Urgent'),
      SOURCE[e.source] && h('span', { class: 'tag' }, `${SOURCE[e.source]}${e.source_detail ? `: ${e.source_detail}` : ''}`), h('span', { class: 'tag' }, enqStatus(e.status))),
    e.deleted_at && h('div', { class: 'item' },
      h('p', null, h('strong', null, 'Deleted as spam or scam '), `on ${when(e.deleted_at)}: ${e.deleted_reason ?? ''}`),
      restorable && can('enquiries', 'delete') && btn('Restore lead', async () => { if (await rpcDone('restore_enquiry', { p_id: id })) again(); }, false)),
    reach,
    h('section', { class: 'item' }, h('h3', null, 'Details'), dl([
      ['Business', e.business], ['Email', e.email], ['Phone', e.phone],
      ['Services', (e.offering_ids ?? []).map((x: string) => offs[x] ?? 'Removed item').join(', ')],
      ['The problem', e.description], ['Requirements', e.requirements], ['Urgent', e.urgent ? 'Yes' : ''],
      ['Generally free', e.flexible_window], ['Heard about us', e.referral],
      [e.source === 'website' ? 'Sent' : 'Added', when(e.created_at)],
    ])),
    h('section', { class: 'item' }, h('div', { class: 'row' }, h('h3', null, h('label', { for: 'f-canvas' }, 'Notes')), saved),
      area, h('p', { class: 'help', id: 'canvas-help' }, 'Free writing for this lead. It saves itself as you type. Only staff see it.')),
    h('section', { class: 'item' }, h('h3', null, 'Call log'), callForm,
      log.length ? h('ol', { class: 'notes' }, log) : h('p', { class: 'muted' }, 'No calls logged yet.')),
    h('section', { class: 'item' }, h('h3', null, 'Meetings'),
      allMeetings.length ? table(['When', 'Type', ''], allMeetings) : h('p', { class: 'muted' }, 'No meeting yet.'), reschedule, another),
    del,
    h('div', { class: 'start-row' },
      converted ? (project.data ? btn('Open project', () => openProject(project.data!.id), false) : h('p', { class: 'muted' }, 'A project was started from this lead.'))
        : startable && h('button', { class: 'btn btn--big', type: 'button', onclick: async () => { await store(); setupProject(e); } }, 'Start project')));
}

// ----- Add / Import (D103) -----
function addLeads() {
  const back = h('a', { class: 'link', href: '#enquiries' }, '← All leads');
  if (!can('enquiries', 'add')) return show(back, h('p', { class: 'empty' }, 'You don’t have permission to add leads.'));
  const one = onSubmit(h('form', { class: 'form', novalidate: true },
    h('h3', null, 'Add one lead'),
    h('fieldset', null,
      input({ name: 'name', label: 'Name', required: true, max: 120 }, '', {}),
      phoneInput('phone', 'Phone'),
      input({ name: 'email', label: 'Email', type: 'email', max: 254 }, '', {}),
      input({ name: 'business', label: 'Business', max: 160 }, '', {}),
      input({ name: 'referral', label: 'Source (how they found us)', max: 200 }, '', {}),
      input({ name: 'notes', label: 'Notes', type: 'textarea', max: 20000 }, '', {})),
    h('button', { class: 'btn', type: 'submit' }, 'Add lead')), async (f) => {
    if (!f.phone.trim() && !f.email.trim()) return msg('Enter a phone number or an email.');
    const ph = readPhone(f, 'phone');
    if (ph.problem) return msg(ph.problem);
    const r = await sendLeads([{ row: 1, ...pick(f), phone: ph.phone ?? '' }], 'manual', '', false);
    if (r && r.rows[0].status === 'ok') { location.hash = '#enquiries'; return; }
    if (r) msg(`Not added: ${PROBLEM_TEXT[r.rows[0].status] ?? r.rows[0].status}.`);
  });

  const file = h('input', { type: 'file', id: 'f-file', accept: '.csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }) as HTMLInputElement;
  const work = h('div', { class: 'stack' });
  file.addEventListener('change', async () => {
    fill(work);
    const f = file.files?.[0];
    if (!f) return;
    if (f.size > MAX_BYTES) return msg('The file is larger than 5 MB. Split it into smaller files.');
    let grid: string[][];
    try { grid = await readLeadFile(f.name, new Uint8Array(await f.arrayBuffer())); } catch (err) { return msg((err as Error).message); }
    if (grid.length < 2) return msg('The file has no rows under the heading row.');
    if (grid.length - 1 > MAX_ROWS) return msg(`The file has ${grid.length - 1} rows; import at most 2,000 at a time.`);
    msg();
    importPreview(work, f.name, grid);
  });
  show(back, h('h2', null, 'Add or import leads'), one,
    h('section', { class: 'form' }, h('h3', null, 'Import a file'),
      h('div', { class: 'field field--full' }, h('label', { for: 'f-file' }, 'CSV or Excel (.xlsx) file, up to 5 MB and 2,000 rows'), file,
        h('span', { class: 'help' }, 'The first row must be the column headings. The file is read in your browser; only checked rows are sent.')),
      work));
}

const PROBLEM_TEXT: Row = { ok: 'Ready', duplicate: 'Already a lead or a client', already_imported: 'Already imported', name_missing: 'No name',
  contact_missing: 'No phone or email', bad_email: 'Email can’t receive mail', bad_phone: 'Phone isn’t valid', too_long: 'Too long' };
const pick = (f: Record<string, string>) => ({ name: f.name.trim(), phone: f.phone.trim(), email: f.email.trim().toLowerCase(),
  business: f.business.trim(), notes: f.notes.trim(), referral: f.referral.trim() });

async function sendLeads(rows: Row[], source: 'manual' | 'import', detail: string, dry: boolean) {
  const res = await fetch('/api/admin/leads', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${await token()}` },
    body: JSON.stringify({ rows, source, detail, dry_run: dry }) }).catch(() => null);
  const out = await res?.json().catch(() => null);
  if (!res?.ok) { msg(out?.error ?? 'Could not reach the server. Check your connection and try again.'); return null; }
  return out as { added: number; rows: { row: number; status: string }[] };
}

function importPreview(work: HTMLElement, fileName: string, grid: string[][]) {
  const headers = grid[0];
  let mapping = autoMap(headers);
  const result = h('div', { class: 'stack', 'aria-live': 'polite' });
  const selects = FIELDS.map(([field, label]) => h('div', { class: 'field' }, h('label', { for: `map-${field}` }, field === 'name' ? 'Name (required)' : label),
    opts([['', 'Not in this file'], ...headers.filter(Boolean).map((x) => [x, x] as [string, string])], mapping[field] ?? '', {
      id: `map-${field}`, onchange: (ev: Event) => { mapping = { ...mapping, [field]: (ev.target as HTMLSelectElement).value || undefined }; check(); } })));
  const check = async () => {
    if (!mapping.name) return fill(result, h('p', { class: 'form-error' }, 'Choose which column holds the name.'));
    const rows = checkRows(toLeads(grid, mapping));
    const ready = rows.filter((r) => !r.problem);
    fill(result, h('p', { class: 'muted' }, 'Checking against your leads and customers…'));
    const server = ready.length ? await sendLeads(ready.map(({ problem: _p, ...r }) => r), 'import', fileName, true) : { added: 0, rows: [] };
    if (!server) return fill(result);
    const status = new Map(server.rows.map((r) => [r.row, r.status]));
    const verdict = (r: (typeof rows)[number]) => r.problem ?? PROBLEM_TEXT[status.get(r.row) ?? 'ok'];
    const good = rows.filter((r) => !r.problem && status.get(r.row) === 'ok');
    const skipped = rows.filter((r) => !good.includes(r));
    const go = h('button', { class: 'btn', type: 'button', disabled: !good.length }, `Import ${good.length} lead${good.length === 1 ? '' : 's'}`);
    go.addEventListener('click', async () => {
      (go as HTMLButtonElement).disabled = true;
      const done = await sendLeads(good.map(({ problem: _p, ...r }) => r), 'import', fileName, false);
      (go as HTMLButtonElement).disabled = false;
      if (!done) return;
      fill(result, h('p', { class: 'item' }, h('strong', null, `${done.added} lead${done.added === 1 ? '' : 's'} imported`),
        ` from ${fileName}, tagged “Imported”.`, done.added < good.length ? ` ${good.length - done.added} changed in the meantime and were skipped.` : ''),
        h('a', { class: 'btn btn--quiet', href: '#enquiries' }, 'See the leads'));
    });
    fill(result, 
      h('p', null, h('strong', null, `${good.length} ready`), ` · ${skipped.length} will be skipped · ${rows.length} rows in the file`),
      table(['Row', 'Name', 'Phone', 'Email', 'Business', 'Check'], rows.slice(0, 10).map((r) => [String(r.row), r.name, r.phone, r.email, r.business, verdict(r)])),
      rows.length > 10 && h('p', { class: 'muted' }, `Showing the first 10 of ${rows.length} rows.`),
      skipped.length > 0 && h('details', { open: true }, h('summary', null, `Skipped rows (${skipped.length})`),
        h('ul', null, skipped.slice(0, 200).map((r) => h('li', null, `Row ${r.row}${r.name ? ` (${r.name})` : ''}: ${verdict(r)}`)))),
      h('div', { class: 'row' }, go, btn('Choose another file', () => { fill(work); (q('#f-file') as HTMLInputElement).value = ''; })));
  };
  fill(work, h('h4', null, `Match the columns of ${fileName}`), h('div', { class: 'map-grid' }, selects), result);
  check();
}

const openProject = (projectId: string) => { location.hash = `#projects/${projectId}`; };

// Project setup (FR-303): everything known from the enquiry is filled in; Save makes the customer and the project.
async function setupProject(e: Row) {
  const m = await loadMoney();
  if (!m) return;
  const matches = m.customers.filter((c) => c.email && c.email.toLowerCase() === e.email.toLowerCase());
  const t = termsOf(e.offering_ids ?? [], m);
  const staffList = m.pick;
  const num = (name: string, label: string, v: unknown, extra: Row = {}) => input({ name, label, type: 'number', ...extra }, v, {});
  const form = onSubmit(h('form', { class: 'form', novalidate: true },
    h('a', { class: 'link', href: `#enquiries/${e.id}` }, '← Back to the lead'),
    h('h2', null, `Start project for ${e.name}`),
    matches.length > 0 && h('fieldset', null, h('legend', null, 'This email already belongs to a client'),
      matches.map((c) => h('label', { class: 'check field--full' }, h('input', { type: 'radio', name: 'match', value: `existing:${c.id}`, required: true }),
        `Same client: ${c.name}${c.business ? ` (${c.business})` : ''}. Add this project to them.`)),
      h('label', { class: 'check field--full' }, h('input', { type: 'radio', name: 'match', value: 'different_person', required: true }),
        'A different person. Save them as a new client without this email, so they can’t see the other client’s projects.')),
    h('fieldset', null, h('legend', null, 'The project'),
      input({ name: 'title', label: 'Project title', required: true, max: 160 }, e.business || e.name, {}),
      input({ name: 'description', label: 'Description', type: 'textarea', max: 4000 }, e.description, {}),
      input({ name: 'requirements', label: 'Requirements', type: 'textarea', required: true, max: 4000 }, e.requirements, {}),
      h('div', { class: 'field field--full' }, h('span', { class: 'label' }, 'Services and products'),
        h('div', { class: 'chips' }, m.offerings.map((o) => h('label', { class: 'chip' },
          h('input', { type: 'checkbox', name: 'offering', value: o.id, checked: (e.offering_ids ?? []).includes(o.id) }), o.name)))),
      input({ name: 'deliverables', label: 'Deliverables, one per line', type: 'textarea', max: 4000 }, '', {}),
      input({ name: 'started_on', label: 'Start date', type: 'date' }, '', {}),
      input({ name: 'target_on', label: 'Target delivery date', type: 'date' }, '', {})),
    h('fieldset', null, h('legend', null, 'Team'),
      staffList.length ? staffList.map(([sid, name]) => h('div', { class: 'team-row field--full' },
        h('label', { class: 'check' }, h('input', { type: 'checkbox', name: `on_${sid}` }), name),
        can('finance', 'add') && h('input', { name: `fee_${sid}`, 'aria-label': `${name}: agreed fee (₹)`, placeholder: 'Agreed fee (₹)', class: 'inline-input', inputmode: 'decimal' }),
        h('label', { class: 'check' }, h('input', { type: 'radio', name: 'lead', value: sid }), 'Lead')))
        : h('p', { class: 'muted' }, 'Add employees under Employees to assign them.')),
    h('fieldset', null, h('legend', null, 'Quote'), quoteFields()),
    h('fieldset', { disabled: !can('finance', 'manage') }, h('legend', null, 'Payment terms'), termsFields(t),
      h('p', { class: 'help field--full' }, can('finance', 'manage') ? 'Filled from the service’s default terms. The trial length is set per project.' : 'Changing payment terms needs the Money Manage box; the service’s defaults are used.')),
    h('fieldset', null, h('legend', null, 'Delivery and ownership'),
      num('revision_limit', 'Revisions included', ''), num('support_months', 'Support after delivery (months)', ''),
      h('p', { class: 'help field--full' }, REVISIONS_HELP),
      h('div', { class: 'field' }, h('label', { for: 'f-owner' }, 'Who owns the code and design after full payment'),
        opts([['client', 'Client'], ['protonics', 'Protonics'], ['shared', 'Shared']], 'client', { id: 'f-owner', name: 'code_owner' })),
      h('div', { class: 'field' }, h('label', { for: 'f-hosting' }, 'Hosting and domain owned by'),
        opts([['client', 'Client'], ['protonics', 'Protonics']], 'client', { id: 'f-hosting', name: 'hosting_owner' })),
      input({ name: 'access_needed', label: 'Access needed from the client (logins, brand files)', type: 'textarea', max: 1000 }, '', {})),
    h('fieldset', null, h('legend', null, 'Client contact and billing'),
      input({ name: 'contact_name', label: 'Contact for approvals: name', max: 120 }, e.name, {}),
      phoneInput('contact_phone', 'Contact for approvals: phone', e.phone),
      h('div', { class: 'field' }, h('label', { for: 'f-updates' }, 'Send project updates by'),
        opts([['whatsapp', 'WhatsApp'], ['email', 'Email']], 'whatsapp', { id: 'f-updates', name: 'updates_via' })),
      input({ name: 'gst', label: 'GST number (if they need a GST invoice)', max: 15 }, '', {}),
      input({ name: 'invoice_name', label: 'Name on the invoice, if different', max: 160 }, '', {})),
    h('fieldset', null, h('legend', null, 'After delivery'),
      h('label', { class: 'check field--full' }, h('input', { type: 'checkbox', name: 'recurring' }), 'A recurring service follows (for example monthly maintenance)'),
      h('p', { class: 'help field--full' }, 'Set up its plan under Money → Subscriptions for now; it will be created from here in a later update.'),
      input({ name: 'notes', label: 'Internal notes (never shown to the client)', type: 'textarea', max: 4000 }, '', {})),
    h('div', { class: 'row' }, h('button', { class: 'btn', type: 'submit' }, 'Create project'), btn('Cancel', () => enquiryPage(e.id))),
  ), async (f, el) => {
    const q = readQuote(f);
    if (typeof q === 'string') return msg(q);
    const contact = readPhone(f, 'contact_phone');
    if (contact.problem) return msg(`Contact for approvals: ${contact.problem}`);
    const terms = can('finance', 'manage') ? readTerms(f) : undefined;
    if (typeof terms === 'string') return msg(terms);
    const data = new FormData(el);
    const team = staffList.filter(([sid]) => data.has(`on_${sid}`)).map(([sid]) => ({ staff_id: sid, fee: toPaise(f[`fee_${sid}`] || '0') ?? 0, lead: f.lead === sid }));
    if (f.lead && !team.some((x) => x.lead)) return msg('The lead must also be ticked as on the team.');
    const n = (k: string) => (f[k] === '' || f[k] == null ? null : Number(f[k]));
    const [match, customerId] = (f.match ?? 'new').split(':');
    const payload: ProjectSetup = {
      enquiry_id: e.id, match: match as ProjectSetup['match'], customer_id: customerId,
      title: f.title.trim(), description: f.description.trim(), requirements: f.requirements.trim(),
      offering_ids: data.getAll('offering').map(String),
      deliverables: f.deliverables.split('\n').map((x) => x.trim()).filter(Boolean),
      started_on: f.started_on, target_on: f.target_on,
      resources_price: q.resources, wages_price: q.wages, maintenance_price: q.maintenance, discount_pct: q.discount, terms,
      revision_limit: n('revision_limit'), support_months: n('support_months'), code_owner: f.code_owner,
      approval_contact: { name: f.contact_name.trim(), phone: contact.phone ?? '' },
      extra: { gst: f.gst.trim(), invoice_name: f.invoice_name.trim(), hosting_owner: f.hosting_owner, access_needed: f.access_needed.trim(),
        updates_via: f.updates_via, recurring: 'recurring' in f },
      notes: f.notes.trim(), team,
    };
    const { data: pid, error } = await sb.rpc('convert_enquiry', { p: payload });
    if (error) return msg(why(error.message));
    openProject(pid as string);
  });
  window.history.replaceState(null, '', `#enquiries/${e.id}`);
  show(form);
}

// What convert_enquiry receives (migration 0011): the contract between this form and the database.
type ProjectSetup = {
  enquiry_id: string; match: 'new' | 'existing' | 'different_person'; customer_id?: string;
  title: string; description: string; requirements: string; offering_ids: string[]; deliverables: string[];
  started_on: string; target_on: string; resources_price: number; wages_price: number; maintenance_price: number; discount_pct: number; terms?: Terms;
  revision_limit: number | null; support_months: number | null; code_owner: string;
  approval_contact: { name: string; phone: string }; extra: Row; notes: string;
  team: { staff_id: string; fee: number; lead: boolean }[];
};

const LABELS: [string, string][] = [['client', 'Client'], ['verified', 'Verified user'], ['public', 'Public']];
async function reviews() {
  const { data, error } = await sb.from('reviews').select('*').order('created_at', { ascending: false }).limit(200);
  if (error) return msg(why(error.message));
  const first: Row = { pending: 0, approved: 1, rejected: 2 };
  data.sort((a: Row, b: Row) => first[a.status] - first[b.status]);
  const mod = can('reviews', 'approve');
  const set = (id: string, patch: Row) => save(upd('reviews', id, patch)).then((ok) => ok && route());
  const stars = (name: string, v = 5) => opts(['5', '4', '3', '2', '1'].map((n) => [n, `${n} of 5`] as [string, string]), String(v), { name, class: 'inline', 'aria-label': 'Stars' });
  const add = can('reviews', 'add') && h('details', { class: 'item' }, h('summary', null, 'Add a review received offline'),
    onSubmit(h('form', { class: 'form', novalidate: true },
      h('fieldset', null,
        input({ name: 'name', label: 'Their name', required: true, max: 80 }, '', {}),
        h('div', { class: 'field' }, h('span', { class: 'label' }, 'Stars'), stars('rating')),
        input({ name: 'body', label: 'What they said, in their words', type: 'textarea', required: true, max: 2000 }, '', {}),
        mod && h('label', { class: 'check field--full' }, h('input', { type: 'checkbox', name: 'approve' }), 'Approve now (show it on the site)')),
      h('p', { class: 'help' }, 'Only add what a real customer said, for example on WhatsApp or by phone. Adding it is recorded in History.'),
      h('button', { class: 'btn', type: 'submit' }, 'Add review')), async (f) => {
      const row = { name: f.name.trim(), rating: Number(f.rating), body: f.body.trim(), status: mod && 'approve' in f ? 'approved' : 'pending' };
      if (await save(sb.from('reviews').insert(row).select('id'))) route();
    }));
  // Fixing a review's text (spelling, a phone number they typed) without changing what they meant.
  const editText = (r: Row, p: HTMLElement) => {
    const area = h('textarea', { class: 'canvas', maxlength: 2000, value: r.body, 'aria-label': `Text of ${r.name}'s review` }) as HTMLTextAreaElement;
    p.replaceWith(h('div', { class: 'stack' }, area, h('div', { class: 'row' },
      btn('Save text', () => area.value.trim() && set(r.id, { body: area.value.trim() }), false), btn('Cancel', route))));
  };
  show(h('h2', null, 'Reviews'), add, empty(data, 'No reviews yet.'), data.map((r: Row) => {
    const text = h('p', null, r.body);
    return h('article', { class: 'item' },
      h('div', { class: 'row' }, h('strong', null, r.name), h('span', { class: 'tag' }, cap(r.status)),
        r.featured && h('span', { class: 'tag' }, 'Featured'), h('span', null, `${r.rating} of 5 stars`)),
      text,
      dl([['Email (private)', r.email], ['Sent', when(r.created_at)], ['Moderated', when(r.moderated_at)]]),
      h('div', { class: 'row' },
        h('label', { class: 'check' }, 'Label', opts(LABELS, r.label, {
          class: 'inline', disabled: !mod, onchange: (ev: Event) => save(upd('reviews', r.id, { label: (ev.target as HTMLSelectElement).value })),
        })),
        can('reviews', 'manage') && toggle('reviews', r.id, 'featured', r.featured, true, 'Feature on the homepage', route),
        can('reviews', 'edit') && btn('Fix text', () => editText(r, text)),
        mod && r.status !== 'approved' && btn('Approve', () => set(r.id, { status: 'approved' }), false),
        mod && r.status !== 'rejected' && btn('Reject', () => set(r.id, { status: 'rejected' })),
        can('reviews', 'delete') && remove('reviews', r.id, 'review')));
  }));
}

// ===== Catalog and Our Work: one generic editor =====
type Field = { name: string; label: string; type?: string; list?: (string | [string, string])[]; ref?: string; required?: boolean; max?: number; help?: string; need?: string };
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
    { name: 'featured', label: 'Feature on the homepage', type: 'check', need: 'manage' },
  ] },
};

const COMMON: Row = { 1: 'US', 7: 'RU', 39: 'IT', 44: 'GB', 47: 'NO', 61: 'AU', 212: 'MA', 262: 'RE', 358: 'FI', 590: 'GP', 599: 'CW' };   // codes shared by countries
function phoneInput(name: string, label: string, value?: string | null, required = false) {
  const [code, local] = splitPhone(value);
  const iso = COMMON[code] ?? COUNTRIES.find(([, , c]) => c === code)?.[0] ?? 'IN';
  return h('div', { class: 'field' }, h('label', { for: `f-${name}` }, label),
    h('div', { class: 'phone' }, opts(COUNTRIES.map(([i, n, c]) => [i, `${n} (+${c})`] as [string, string]), iso, { name: `${name}_cc`, 'aria-label': `${label}: country code` }),
      h('input', { id: `f-${name}`, name, type: 'tel', inputmode: 'tel', maxlength: 20, required, value: local })));
}
// An empty, optional number is null; otherwise E.164 or what to fix.
const readPhone = (f: Record<string, string>, name: string) =>
  (f[name]?.trim() ? toE164(dialCode(f[`${name}_cc`]), f[name]) : { phone: null, problem: null });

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
      h('strong', null, r.name ?? r.title), h('span', { class: 'tag' }, state(r)), r.enabled === false && h('span', { class: 'tag' }, 'Disabled: hidden from the site'),
      r.kind && h('span', { class: 'muted' }, cap(r.kind)),
      table === 'offerings' && can('catalog', 'manage') && btn(r.enabled === false ? 'Enable' : 'Disable', async () => {
        if (await save(upd('offerings', r.id, { enabled: r.enabled === false }))) catalog();
      }),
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
  const policy = table === 'offerings' && row.id
    ? (await sb.from('offering_policies').select('policy').eq('offering_id', row.id).maybeSingle()).data?.policy ?? null : null;
  const note = status();
  const choice = !row.publish_at ? 'draft' : isLive(row) ? 'now' : 'at';
  const radio = (v: string, label: string) => h('label', { class: 'check' }, h('input', { type: 'radio', name: 'publish', value: v, checked: choice === v }), label);

  const form = onSubmit(h('form', { class: 'form', novalidate: true },
    h('h2', null, row.id ? row.name ?? row.title : `New ${s.one}`),
    ro && h('p', null, locked ? 'This is live or scheduled, so changing it needs the Approve (publish) box.' : 'You can view this but not change it.'),
    h('fieldset', { disabled: ro }, s.fields.map((f) => {
      const el = input(f, row[f.name], refs);
      if (f.need && !can(s.area, f.need)) el.querySelectorAll<HTMLInputElement>('input, select, textarea').forEach((x) => (x.disabled = true));
      return el;
    })),
    table === 'offerings' && policyFields(policy, row.kind ?? 'service'),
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
      if (fd.need && !can(s.area, fd.need)) continue;   // not this person's to change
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
    let pol: Terms | string | null = null;
    if (table === 'offerings' && can('finance', 'manage')) {
      pol = readTerms(f, 'pol_');
      if (typeof pol === 'string') return msg(pol);
    }
    const saved = await save(row.id ? upd(table, row.id, out) : sb.from(table).insert(out).select());
    if (saved && pol && !(await save(sb.from('offering_policies').upsert({ offering_id: saved[0].id, policy: pol }).select()))) return;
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
    staffNames(),
  ]);
  if (d.error || v.error) return msg(why((d.error ?? v.error)!.message));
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
          edit && can('editor', 'delete') && btn('Remove', () => { if (confirm(`Remove “${styleName(s)}” from the draft?`)) { draft.splice(i, 1); mark(); renderList(); editBox.replaceChildren(); } })));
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

  const adder = edit && can('editor', 'add') && (() => {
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
    !pub && edit && h('p', { class: 'muted' }, 'Publishing needs the Website Approve box. Save your draft and ask someone who can publish to review it.'),
    listBox, adder, editBox,
    h('section', { class: 'stack' }, h('h2', null, 'Published versions'),
      empty(versions, 'Nothing published yet.'),
      versions.map((x) => h('div', { class: 'item row' },
        h('strong', null, isLive(x) ? (x === live ? 'Live now' : 'Earlier') : 'Scheduled'),
        h('span', { class: 'muted' }, `${when(x.publish_at)} · by ${who[x.published_by] ?? 'a staff member'}${x.restored_from ? ` · restored from #${x.restored_from}` : ''}`),
        h('span', { class: 'tag' }, `#${x.id}`),
        can('editor', 'manage') && x !== live && isLive(x) && btn('Restore', async () => {
          if (!confirm(`Make version #${x.id} live again? This publishes a copy now; nothing else changes.`)) return;
          if (await save(sb.from('page_versions').insert({ page: 'home', sections: x.sections, restored_from: x.id }).select())) await website();
        })))),
  );
  renderList();
}

// ===== Money (slice 10, REQUIREMENTS §17–23) =====
// Amounts are paise; src/lib/money.ts does the schedule, trial and refund maths. Company money needs a 'finance'
// permission; employees get "My work" instead (assigned projects without prices, and their own pay).
type Money = {
  customers: Row[]; projects: Row[]; payments: Row[]; empPay: Row[]; expenses: Row[]; assignments: Row[];
  offerings: Row[]; staff: Row; people: Row[]; pick: [string, string][]; team: Row[]; reviews: { approved: number; pending: number | null };
  subs: Row[]; dues: Row[]; alerts: Row[]; tasks: Row[]; labels: Row[]; settings: Row; queued: number;
};
let moneyView = 'dashboard';
const founderish = () => me.role === 'founder' || me.role === 'cofounder';
const net = (pays: Row[]) => pays.reduce((a, p) => a + (p.kind === 'refund' ? -p.amount : p.amount), 0);
const total = (rows: Row[], k = 'amount') => rows.reduce((a, r) => a + Number(r[k] ?? 0), 0);
const today = () => new Date(Date.now() + 19800e3).toISOString().slice(0, 10); // IST date
const rupees = (p?: number | null) => (p == null ? '' : (p / 100).toFixed(2).replace(/\.00$/, ''));
const termsOf = (offeringIds: string[], m: Money): Terms =>
  m.offerings.find((o) => offeringIds.includes(o.id) && o.payment_policy)?.payment_policy ?? SERVICE_TERMS;
const termsText = (t: Terms) => (t.service
  ? `Service terms: Resources in advance, 5% after design approval, the balance within ${t.balanceDays ?? 5} days after a ${t.trialDays ?? 14}-day trial`
  : `Product terms: ${t.advancePct ?? 0}% advance, balance within ${t.balanceDays ?? 5} days of delivery`);
// The three parts of a service quote, the discount and the final amount; used by Start project and the project form.
const QUOTE_HELP = 'Resources: what the project needs bought or paid for (paid in advance, not refunded). Wages: the work. Maintenance: support after delivery.';
function quoteFields(p: Row = {}) {
  const final = h('output', { class: 'final' }, '—');
  const money = (name: string, label: string) => input({ name, label: `${label} (₹)`, required: true }, rupees(p[name]), {});
  const box = h('div', { class: 'field field--full stack' },
    h('div', { class: 'map-grid' }, money('resources_price', 'Resources'), money('wages_price', 'Wages'), money('maintenance_price', 'Maintenance'),
      input({ name: 'discount', label: 'Discount %', type: 'number', help: '0 to 100, up to two decimals.' }, p.discount_pct ?? 0, {})),
    h('p', { class: 'help' }, QUOTE_HELP),
    h('p', null, 'Final amount: ', final));
  box.addEventListener('input', () => {
    const r = readQuote(Object.fromEntries([...box.querySelectorAll<HTMLInputElement>('input')].map((i) => [i.name, i.value])));
    final.textContent = typeof r === 'string' ? '—' : `${inr(r.final)}${r.discount ? ` (${inr(r.quoted)} less ${r.discount}%)` : ''}`;
  });
  box.dispatchEvent(new Event('input'));
  return box;
}
// The quote from the form, or what to fix.
function readQuote(f: Record<string, string>) {
  const [resources, wages, maintenance] = ['resources_price', 'wages_price', 'maintenance_price'].map((k) => toPaise(f[k] ?? ''));
  const discount = Number(f.discount || 0);
  if (resources == null || wages == null || maintenance == null) return 'Enter Resources, Wages and Maintenance in rupees (0 if none), like 20000 or 20,000.50.';
  if (!(discount >= 0 && discount <= 100) || !/^\d+(\.\d{1,2})?$/.test(String(f.discount || 0))) return 'Enter a discount from 0 to 100, with up to two decimals.';
  const q = quote({ resources, wages, maintenance, discountPct: discount });
  return q.problem ?? { resources, wages, maintenance, discount, quoted: q.quoted, final: q.final };
}
// Payment terms fields (Money Manage). Services use the new terms; products keep the normal policy.
const termsFields = (t: Terms, prefix = '') => [
  h('label', { class: 'check field--full' }, h('input', { type: 'checkbox', name: `${prefix}service`, checked: t.service !== false }),
    'Service terms: Resources in advance, 5% after design approval, the balance after the trial. Untick for product terms (an advance %, the balance after delivery).'),
  input({ name: `${prefix}trialDays`, label: 'Trial days', type: 'number' }, t.trialDays ?? 14, {}),
  input({ name: `${prefix}balanceDays`, label: 'Days to pay the balance', type: 'number' }, t.balanceDays ?? 5, {}),
  input({ name: `${prefix}advancePct`, label: 'Advance % (product terms)', type: 'number' }, t.advancePct ?? '', {}),
];
function readTerms(f: Record<string, string>, prefix = ''): Terms | string {
  const n = (k: string) => (f[prefix + k] === '' || f[prefix + k] == null ? undefined : Number(f[prefix + k]));
  const t: Terms = { service: `${prefix}service` in f, trialDays: n('trialDays') ?? 14, balanceDays: n('balanceDays') ?? 5 };
  if (n('advancePct') != null) t.advancePct = n('advancePct');
  if (!t.service && t.advancePct == null) return 'For product terms, enter the advance %.';
  return t;
}
const REVISIONS_HELP = 'Revisions included: how many rounds of changes the agreed price covers. Revisions used: how many of those rounds have been done so far.';

function table(heads: string[], rows: Kid[][]) {
  return h('div', { class: 'scroll' }, h('table', { class: 'data' },
    h('thead', null, h('tr', null, heads.map((x) => h('th', { scope: 'col' }, x)))),
    h('tbody', null, rows.length ? rows.map((r) => h('tr', null, r.map((c) => h('td', null, c))))
      : h('tr', null, h('td', { colspan: heads.length, class: 'muted' }, 'Nothing yet.')))));
}

async function loadMoney(): Promise<Money | null> {
  const r = await Promise.all([
    sb.from('customers').select('*').order('name'),
    sb.from('projects').select('*').order('created_at', { ascending: false }),
    sb.from('payments').select('*').order('paid_on', { ascending: false }),
    sb.from('employee_payments').select('*').order('paid_on', { ascending: false }),
    sb.from('expenses').select('*').order('spent_on', { ascending: false }),
    sb.from('assignments').select('*'),
    sb.from('offerings').select('id, name').order('name'),
    sb.from('offering_policies').select('*'),
    sb.from('subscriptions').select('*').order('created_at', { ascending: false }),
    sb.from('dues').select('*').order('due_on', { ascending: false }),
    sb.from('alerts').select('*').order('created_at', { ascending: false }).limit(100),
    sb.from('billing_tasks').select('*').order('created_at', { ascending: false }).limit(200),
    sb.from('customer_labels').select('*'),
    sb.from('app_settings').select('*'),
    sb.from('staff').select('user_id, name, active, deleted_at').order('name'),
    sb.from('project_team').select('*'),
  ]);
  const bad = r.find((x) => x.error);
  if (bad) return msg(why(bad.error!.message)), null;
  const [customers, projects, payments, empPay, expenses, assignments, offeringRows, policies, subs, dues, alerts, tasks, labels, settingRows, people, team] = r.map((x) => x.data ?? []);
  const offerings = offeringRows.map((o: Row) => ({ ...o, payment_policy: policies.find((p: Row) => p.offering_id === o.id)?.policy }));
  const settings = Object.fromEntries(settingRows.map((x: Row) => [x.key, x.value]));
  const queued = (await sb.from('email_queue').select('id', { count: 'exact', head: true }).is('sent_at', null)).count ?? 0;
  const approved = (await sb.from('public_reviews').select('id', { count: 'exact', head: true })).count ?? 0;
  const pending = can('reviews', 'view') ? (await sb.from('reviews').select('id', { count: 'exact', head: true }).eq('status', 'pending')).count : null;
  // Staff rows are visible only to people who can see Employees; the project team view names everyone on a project.
  const staff: Row = Object.fromEntries([...team, ...people].map((x: Row) => [x.staff_id ?? x.user_id, x.name + (x.former || x.deleted_at ? ' (Former employee)' : '')]));
  const pick = people.filter((x: Row) => x.active && !x.deleted_at).map((x: Row) => [x.user_id, x.name] as [string, string]);
  return { customers, projects, payments, empPay, expenses, assignments, offerings, staff, people, pick, team, reviews: { approved, pending },
    subs, dues, alerts, tasks, labels, settings, queued };
}

async function money() {
  const m = await loadMoney();
  if (!m) return;
  const todo = pendingTasks(m).length;
  const views: [string, string][] = [['dashboard', 'Dashboard'], ['subscriptions', 'Subscriptions'], ['payments', 'Payments'],
    ['alerts', todo ? `Alerts and tasks (${todo})` : 'Alerts and tasks'], ['team', 'Team pay'], ['expenses', 'Expenses']];
  const go = (k: string) => { moneyView = k; money(); };
  const VIEWS: Record<string, (m: Money) => Kid> = { dashboard, subscriptions: subscriptionList, payments: paymentList, alerts: alertList, team: teamPay, expenses: expenseList };
  show(h('div', { class: 'row' }, h('h2', null, 'Money'), h('span', { class: 'tag' }, 'Provisional: accounting rules pending')),
    scopeNote('finance', 'Showing the money of projects you’re on.'),
    h('nav', { class: 'chips', 'aria-label': 'Money sections' }, views.map(([k, l]) =>
      h('button', { type: 'button', class: 'chip', 'aria-pressed': String(moneyView === k), onclick: () => go(k) }, l))),
    VIEWS[moneyView](m));
}

// Dashboard: totals since the start; each opens its dated breakdown (REQUIREMENTS §17).
function dashboard(m: Money) {
  const customer = (id: string) => m.customers.find((c) => c.id === id)?.name ?? '';
  const title = (id: string) => m.projects.find((p) => p.id === id)?.title ?? '';
  const revenue = net(m.payments);
  const todo = pendingTasks(m).length;
  const overdue = m.dues.filter((d) => !d.paid_on && d.due_on < today());
  const spent = total(m.expenses);
  const months = [...new Set([...m.payments.map((p) => p.paid_on.slice(0, 7)), ...m.expenses.map((e) => e.spent_on.slice(0, 7))])].sort().reverse();
  const completed = m.projects.filter((p) => isDone(p.status));
  const delivered = m.projects.filter((p) => p.delivered_on);
  const cards: [string, string, string, () => Kid][] = [
    ['completed', 'Completed projects', String(completed.length), () => table(['Completed', 'Project', 'Customer', 'Agreed price'],
      completed.map((p) => [p.completed_on ?? '', p.title, customer(p.customer_id), p.agreed_price != null ? inr(p.agreed_price) : '']))],
    ['delivered', 'Delivered projects', String(delivered.length), () => table(['Delivered', 'Project', 'Customer', 'Status'],
      delivered.map((p) => [p.delivered_on, p.title, customer(p.customer_id), statusLabel(p.status)]))],
    ['reviews', 'Reviews', String(m.reviews.approved), () => h('p', null,
      `${m.reviews.approved} approved and shown on the site${m.reviews.pending != null ? `; ${m.reviews.pending} waiting for moderation` : ''}.`)],
    ['revenue', 'Revenue', inr(revenue), () => [
      table(['Date', 'For', 'Payment or refund', 'Method', 'Amount'], m.payments.map((p) => [p.paid_on, payFor(m, p), cap(p.kind), cap(p.method), inr(p.kind === 'refund' ? -p.amount : p.amount)])),
      h('h3', null, 'By project'),
      table(['Project', 'Services', 'Agreed', 'Received'], m.projects.map((p) => [p.title, p.offering_ids.map((id: string) => m.offerings.find((o) => o.id === id)?.name).filter(Boolean).join(', '),
        p.agreed_price != null ? inr(p.agreed_price) : '', inr(net(m.payments.filter((x) => x.project_id === p.id)))]))]],
    ['expenses', 'Expenses', inr(spent), () => table(['Date', 'Category', 'Project', 'Amount'],
      m.expenses.map((e) => [e.spent_on, e.category, title(e.project_id), inr(e.amount)]))],
    ['profit', 'Profit', inr(revenue - spent), () => table(['Month', 'Revenue', 'Expenses', 'Profit'], months.map((mo) => {
      const r = net(m.payments.filter((p) => p.paid_on.startsWith(mo)));
      const e = total(m.expenses.filter((x) => x.spent_on.startsWith(mo)));
      return [mo, inr(r), inr(e), inr(r - e)];
    }))],
  ];
  const detail = h('section', { class: 'stack', 'aria-live': 'polite' });
  const grid = h('div', { class: 'stats' }, cards.map(([k, label, value]) => h('button', {
    type: 'button', class: 'stat', 'aria-pressed': 'false', onclick: (e: Event) => {
      grid.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b === e.currentTarget)));
      const c = cards.find((x) => x[0] === k)!;
      detail.replaceChildren(h('h3', null, c[1]), ...[c[3]()].flat(9 as 1).filter(Boolean) as Node[]);
    },
  }, h('span', { class: 'muted' }, label), h('strong', null, value))));
  const notice = (todo || overdue.length) ? h('div', { class: 'item row' },
    todo ? h('span', { class: 'urgent' }, `${todo} billing task(s) to confirm`) : null,
    overdue.length ? h('span', null, `${overdue.length} overdue due(s), ${inr(total(overdue))}`) : null,
    btn('Open alerts and tasks', () => { moneyView = 'alerts'; money(); })) : null;
  return [notice, grid, h('p', { class: 'muted' }, 'Totals since the start. Revenue is payments received minus refunds; profit is revenue minus expenses. Select a total for its breakdown.'), detail];
}

// ===== Projects and Clients (Admin v2 Addendum 2): their own tabs. Payments and fees stay with Money. =====
type ProjFilter = 'active' | 'finished' | 'all';
let projFilter: ProjFilter = 'active', projSearch = '', clientSearch = '', newProjectFor = '';
const finished = (p: Row) => isDone(p.status) || isClosed(p.status);
const teamNames = (m: Money, id: string) => m.team.filter((t) => t.project_id === id)
  .map((t) => `${t.name}${t.is_lead ? ' (lead)' : ''}${t.former ? ' (Former employee)' : ''}`).join(', ');
const paidFor = (m: Money, id: string) => (can('finance', 'view') ? net(m.payments.filter((x) => x.project_id === id)) : null);
const clientName = (m: Money, id: string) => { const c = m.customers.find((x) => x.id === id); return c ? (c.business ? `${c.name} (${c.business})` : c.name) : ''; };
const notVisible = (what: string, back: string) => show(h('p', { class: 'empty' }, `This ${what} isn’t there, or it isn’t visible to you.`), h('a', { class: 'link', href: back }, '← Back'));
const scopeNote = (area: string, text: string) => me.role === 'employee' && me.scopes?.[area] === 'mine' && h('p', { class: 'muted' }, text);

// One project in a list: stage, client, team, money (only for people who see Money) and the next or overdue date.
function projectRow(m: Money, p: Row) {
  const st = stageOf(p.status);
  const paid = paidFor(m, p.id);
  const due = deadlines(p, today(), paid);
  const late = due.find((d) => d.overdue);
  const next = due.find((d) => d.on >= today());
  return h('li', null, h('a', { class: 'item proj-row', href: `#projects/${p.id}` },
    h('span', { class: 'proj-main' }, h('strong', null, p.title), h('span', { class: 'muted' }, clientName(m, p.customer_id))),
    h('span', { class: 'proj-stage' }, st.step ? h('progress', { max: st.of, value: st.step, 'aria-label': `Stage ${st.step} of ${st.of}` }) : null,
      h('span', { class: 'tag' }, statusLabel(p.status))),
    h('span', { class: 'muted' }, teamNames(m, p.id) || 'No team yet'),
    paid != null && h('span', null, p.agreed_price != null ? `${inr(paid)} of ${inr(p.agreed_price)}` : 'Price not agreed'),
    late ? h('span', { class: 'urgent' }, `Overdue: ${late.label}, ${late.on}`) : next ? h('span', null, `${next.label}: ${next.on}`) : null));
}

async function projectsPanel(sub?: string) {
  const m = await loadMoney();
  if (!m) return;
  if (sub === 'new') return projectForm(m);
  if (sub) { const p = m.projects.find((x) => x.id === sub); return p ? projectForm(m, p) : notVisible('project', '#projects'); }
  const list = h('ul', { class: 'list' });
  const draw = () => {
    const rows = m.projects.filter((p) => (projFilter === 'all' || (projFilter === 'finished') === finished(p))
      && matchesSearch({ ...m.customers.find((c) => c.id === p.customer_id), title: p.title }, projSearch));
    fill(list, rows.length ? rows.map((p) => projectRow(m, p))
      : h('li', { class: 'empty' }, m.projects.length ? 'No projects match.' : 'No projects yet. Start one from a lead, or with New project.'));
  };
  const filters: [ProjFilter, string][] = [['active', 'Active'], ['finished', 'Finished or cancelled'], ['all', 'All']];
  const nav = h('nav', { class: 'chips', 'aria-label': 'Which projects' }, filters.map(([k, label]) => h('button', {
    type: 'button', class: 'chip', 'aria-pressed': String(projFilter === k),
    onclick: (e: Event) => { projFilter = k; nav.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b === e.currentTarget))); draw(); },
  }, label)));
  show(h('div', { class: 'row' }, h('h2', null, 'Projects'), can('projects', 'add') && h('a', { class: 'btn', href: '#projects/new', onclick: () => { newProjectFor = ''; } }, 'New project')),
    nav,
    h('input', { type: 'search', class: 'search', placeholder: 'Search by project, client, email or phone', 'aria-label': 'Search projects', value: projSearch,
      oninput: (e: Event) => { projSearch = (e.target as HTMLInputElement).value; draw(); } }),
    scopeNote('projects', 'Showing the projects you’re on the team of.'),
    list);
  draw();
}

// Progress, deadlines and team at the top of a project page.
function projectSummary(m: Money, p: Row) {
  const st = stageOf(p.status);
  const due = deadlines(p, today(), paidFor(m, p.id));
  const again = () => projectsPanel(p.id);
  const stage = can('projects', 'approve')
    ? h('label', { class: 'check' }, 'Stage', opts(STATUS_CHOICES.some(([v]) => v === p.status) ? STATUS_CHOICES : [...STATUS_CHOICES, [p.status, statusLabel(p.status)]], p.status, {
      class: 'inline', onchange: async (ev: Event) => { if (await save(upd('projects', p.id, { status: (ev.target as HTMLSelectElement).value }))) again(); } }))
    : h('span', { class: 'tag' }, statusLabel(p.status));
  const team = m.team.filter((t) => t.project_id === p.id);
  const choose = can('projects', 'manage') && onSubmit(h('form', { class: 'row', novalidate: true },
    opts([['', 'Add to the team…'], ...m.pick.filter(([id]) => !team.some((t) => t.staff_id === id))], '', { name: 'staff_id', class: 'inline', 'aria-label': 'Team member', required: true }),
    h('button', { class: 'btn btn--quiet', type: 'submit' }, 'Add')), async (f) => {
    if (await save(sb.from('assignments').insert({ project_id: p.id, staff_id: f.staff_id, fee: 0 }).select('project_id'))) again();
  });
  return h('section', { class: 'item' },
    h('div', { class: 'row' }, h('h2', null, p.title), stage),
    can('projects', 'approve') && h('p', { class: 'help' }, 'Changing the stage fills in its date if it is empty. “Delivered” starts the trial.'),
    h('p', null, 'Client: ', can('clients', 'view') ? h('a', { class: 'link', href: `#clients/${p.customer_id}` }, clientName(m, p.customer_id)) : clientName(m, p.customer_id)),
    st.step ? h('ol', { class: 'stages', 'aria-label': 'Progress' }, STATUS_CHOICES.filter(([v]) => v !== 'refund_requested').map(([, label], i) =>
      h('li', { class: i + 1 < st.step ? 'done' : i + 1 === st.step ? 'now' : null, 'aria-current': i + 1 === st.step ? 'step' : null }, label)))
      : h('p', null, h('strong', null, statusLabel(p.status)), ': this project has left the normal stages.'),
    h('h3', null, 'Deadlines'),
    due.length ? h('ul', { class: 'plain' }, due.map((d) => h('li', null, `${d.label}: ${d.on}`, d.overdue && [' ', h('span', { class: 'urgent' }, 'Overdue')])))
      : h('p', { class: 'muted' }, 'No dates yet. Add a target delivery date below.'),
    h('h3', null, 'Team'),
    team.length ? h('ul', { class: 'plain' }, team.map((t) => h('li', null, `${t.name}${t.is_lead ? ' (lead)' : ''}${t.former ? ' (Former employee)' : ''} `,
      can('projects', 'manage') && btn('Remove', async () => {
        if (confirm(`Remove ${t.name} from this project?`) && (await save(sb.from('assignments').delete().eq('project_id', p.id).eq('staff_id', t.staff_id).select('project_id')))) again();
      }))))
      : h('p', null, 'No one assigned yet.'),
    choose,
    can('projects', 'manage') && !can('finance', 'add') && h('p', { class: 'help' }, 'People added here have no fee yet; someone with Money access sets fees and can remove people who have one.'));
}

async function clientsPanel(sub?: string): Promise<unknown> {
  const m = await loadMoney();
  if (!m) return;
  if (sub === 'new') return show(h('a', { class: 'link', href: '#clients' }, '← All clients'), clientForm(m));
  if (sub) { const c = m.customers.find((x) => x.id === sub); return c ? clientPage(m, c) : notVisible('client', '#clients'); }
  const row = (c: Row) => {
    const l = m.labels.find((x) => x.id === c.id) ?? {};
    const ps = m.projects.filter((p) => p.customer_id === c.id);
    return h('li', null, h('a', { class: 'item proj-row', href: `#clients/${c.id}` },
      h('span', { class: 'proj-main' }, h('strong', null, c.name), c.business && h('span', { class: 'muted' }, c.business)),
      h('span', { class: 'enq-tags' }, l.verified && h('span', { class: 'tag' }, 'Verified email'), l.late_flag && h('span', { class: 'urgent' }, 'Late payer'),
        l.good_history && h('span', { class: 'tag' }, 'Good payment history')),
      h('span', { class: 'muted' }, `${ps.length} project(s), ${ps.filter((p) => !finished(p)).length} active`)));
  };
  const list = h('ul', { class: 'list' });
  const draw = () => {
    const rows = m.customers.filter((c) => matchesSearch(c, clientSearch));
    fill(list, rows.length ? rows.map(row)
      : h('li', { class: 'empty' }, m.customers.length ? 'No clients match.' : 'No clients yet. A client is added when a project starts from a lead, or with New client.'));
  };
  show(h('div', { class: 'row' }, h('h2', null, 'Clients'), can('clients', 'add') && h('a', { class: 'btn', href: '#clients/new' }, 'New client')),
    h('input', { type: 'search', class: 'search', placeholder: 'Search by name, business, email or phone', 'aria-label': 'Search clients', value: clientSearch,
      oninput: (e: Event) => { clientSearch = (e.target as HTMLInputElement).value; draw(); } }),
    scopeNote('clients', 'Showing the clients of projects you’re on the team of.'),
    list,
    can('finance', 'view') && h('p', { class: 'muted' }, 'Labels are internal. Late payer: 3 missed due dates in 6 months. Good payment history: has paid, and never missed a due date.'));
  draw();
}

function clientPage(m: Money, c: Row) {
  const ps = m.projects.filter((p) => p.customer_id === c.id);
  const pays = m.payments.filter((x) => ps.some((p) => p.id === x.project_id));
  const title = (id: string) => ps.find((p) => p.id === id)?.title ?? '';
  show(h('a', { class: 'link', href: '#clients' }, '← All clients'),
    h('div', { class: 'row' }, h('h2', null, c.name), c.business && h('span', { class: 'tag' }, c.business)),
    h('div', { class: 'row' }, h('h3', null, 'Projects'),
      can('projects', 'add') && h('a', { class: 'btn btn--quiet', href: '#projects/new', onclick: () => { newProjectFor = c.id; } }, 'New project for this client')),
    h('ul', { class: 'list' }, ps.length ? ps.map((p) => projectRow(m, p)) : h('li', { class: 'empty' }, 'No projects yet.')),
    can('finance', 'view') && [h('h3', null, 'Payments'),
      h('p', null, `Received ${inr(net(pays))} across ${ps.length} project(s), after refunds.`),
      table(['Date', 'Project', 'Type', 'Method', 'Reference', 'Amount'], pays.map((x) => [x.paid_on, title(x.project_id), cap(x.kind), cap(x.method), x.reference ?? '', inr(x.amount)])),
      can('finance', 'add') && ps.length > 0 && paymentForm(ps, () => clientsPanel(c.id))],
    clientForm(m, c));
}

// A label or setting that saves as soon as it is ticked.
const toggle = (table: string, id: string, col: string, on: boolean, allowed: boolean, label: string, done: () => unknown) =>
  h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: on, disabled: !allowed,
    onchange: async (e: Event) => { if (await save(upd(table, id, { [col]: (e.target as HTMLInputElement).checked }))) done(); else (e.target as HTMLInputElement).checked = on; } }), label);

function clientForm(m: Money, c: Row = {}): Kid {
  const ro = !can('clients', c.id ? 'edit' : 'add');
  const flags = c.id && h('div', { class: 'stack' },
    toggle('customers', c.id, 'late_flag', c.late_flag, can('clients', 'approve'), 'Late payer (internal label; set automatically, can be changed by hand and is logged in History)', () => clientsPanel(c.id)),
    toggle('customers', c.id, 'portal_off', !!c.portal_off, can('clients', 'manage'), 'Portal access off: they can’t see their projects at /account', () => clientsPanel(c.id)));
  return [flags, onSubmit(h('form', { class: 'form', novalidate: true },
    h('h3', null, c.id ? 'Client details' : 'New client'),
    h('fieldset', { disabled: ro },
      input({ name: 'name', label: 'Name', required: true, max: 120 }, c.name, {}),
      input({ name: 'business', label: 'Business', max: 160 }, c.business, {}),
      input({ name: 'email', label: 'Email', type: 'email' }, c.email, {}),
      phoneInput('phone', 'Phone', c.phone),
      input({ name: 'notes', label: 'Notes', type: 'textarea', max: 2000 }, c.notes, {})),
    h('div', { class: 'row' }, !ro && h('button', { class: 'btn', type: 'submit' }, 'Save'),
      c.id && can('clients', 'delete') && btn('Delete', async () => {
        if (confirm('Delete this client? Only possible while they have no projects or subscriptions.') && (await save(sb.from('customers').delete().eq('id', c.id).select()))) location.hash = '#clients';
      }))),
  async (f) => {
    const ph = readPhone(f, 'phone');
    if (ph.problem) return msg(ph.problem);
    const out: Row = { name: f.name.trim(), business: f.business.trim() || null, email: f.email.trim() || null, phone: ph.phone, notes: f.notes.trim() || null };
    const saved = await save(c.id ? upd('customers', c.id, out) : sb.from('customers').insert(out).select());
    if (!saved) return;
    if (c.id) clientsPanel(c.id); else location.hash = `#clients/${saved[0].id}`;
  })];
}

// Record a customer payment or refund: on a project page (one project), a client page (choose the project), or
// Money → Payments (choose the client, then one of their projects).
function paymentForm(projects: Row[], done: () => unknown, clients?: Row[]) {
  const choices = (list: Row[]) => [['', 'Choose…'], ...list.map((p) => [p.id, p.title] as [string, string])].map(([v, l]) => h('option', { value: v }, l));
  const project = opts([['', 'Choose…'], ...projects.map((p) => [p.id, p.title] as [string, string])], '', { id: 'f-pay-proj', name: 'project_id', required: true });
  return onSubmit(h('form', { class: 'form', novalidate: true },
    h('h4', null, 'Record a payment or refund'),
    h('fieldset', null,
      clients && h('div', { class: 'field' }, h('label', { for: 'f-pay-client' }, 'Client'),
        opts([['', 'Choose…'], ...clients.map((c) => [c.id, c.business ? `${c.name} (${c.business})` : c.name] as [string, string])], '', {
          id: 'f-pay-client', required: true, onchange: (e: Event) => fill(project, ...choices(projects.filter((p) => p.customer_id === (e.target as HTMLSelectElement).value))),
        })),
      (clients || projects.length > 1) && h('div', { class: 'field' }, h('label', { for: 'f-pay-proj' }, 'Project'), project),
      h('div', { class: 'field' }, h('label', { for: 'f-kind' }, 'Type'), opts([['payment', 'Payment received'], ['refund', 'Refund paid out']], 'payment', { id: 'f-kind', name: 'kind' })),
      input({ name: 'amount', label: 'Amount (₹)', required: true }, '', {}),
      h('div', { class: 'field' }, h('label', { for: 'f-method' }, 'Method'), opts([['upi', 'UPI'], ['bank_transfer', 'Bank transfer'], ['payment_link', 'Payment link'], ['gateway', 'Payment gateway (not set up yet)']], 'upi', { id: 'f-method', name: 'method' })),
      input({ name: 'paid_on', label: 'Date', type: 'date', required: true }, today(), {}),
      input({ name: 'reference', label: 'Reference (UTR or transaction id)', max: 120 }, '', {}),
      input({ name: 'note', label: 'Note', max: 500 }, '', {})),
    h('div', { class: 'row' }, h('button', { class: 'btn', type: 'submit' }, 'Record'))), async (f) => {
    const amount = toPaise(f.amount);
    if (!amount) return msg('Enter the amount in rupees, like 4000 or 4,000.50.');
    const row = { project_id: f.project_id ?? projects[0].id, kind: f.kind, amount, method: f.method, paid_on: f.paid_on, reference: f.reference.trim() || null, note: f.note.trim() || null };
    if (await save(sb.from('payments').insert(row).select())) done();
  });
}

function projectForm(m: Money, p: Row = {}) {
  const ro = !can('projects', p.id ? 'edit' : 'add');
  const moneyOk = can('finance', 'view');
  const terms: Terms = p.terms ?? SERVICE_TERMS;
  const older = p.resources_price == null && p.agreed_price != null;   // a project priced before the three parts
  const note = status();
  const date = (name: string, label: string) => input({ name, label, type: 'date' }, p[name], {});
  const num = (name: string, label: string, v: unknown, help?: string) => input({ name, label, type: 'number', help }, v, {});
  const form = onSubmit(h('form', { class: 'form', novalidate: true },
    h('h3', null, p.id ? 'Details' : 'New project'),
    h('fieldset', { disabled: ro },
      h('div', { class: 'field' }, h('label', { for: 'f-cust' }, 'Customer'),
        opts([['', 'Choose…'], ...m.customers.map((c) => [c.id, c.business ? `${c.name} (${c.business})` : c.name] as [string, string])], p.customer_id ?? newProjectFor, { id: 'f-cust', name: 'customer_id', required: true }),
        !m.customers.length && h('span', { class: 'help' }, 'Add the client first under Clients.')),
      input({ name: 'title', label: 'Project title', required: true, max: 160 }, p.title, {}),
      h('div', { class: 'field field--full' }, h('span', { class: 'label' }, 'Services and products'),
        h('div', { class: 'chips' }, m.offerings.map((o) => h('label', { class: 'chip' },
          h('input', { type: 'checkbox', name: 'offering', value: o.id, checked: (p.offering_ids ?? []).includes(o.id) }), o.name)))),
      // Prices and terms are money: people without Money access neither see nor overwrite them.
      moneyOk && [older && h('p', { class: 'help field--full' }, `This project has a single agreed price, ${inr(p.agreed_price)}. Leave the three parts empty to keep it, or fill them in to use the new quote.`),
        quoteFields(p)],
      date('started_on', 'Approved to start'), date('target_on', 'Target delivery date'), date('design_approved_on', 'Design approved'), date('delivered_on', 'Delivered'),
      date('completed_on', 'Completed'), date('rejected_on', 'Rejected on'),
      num('support_months', 'Support (months)', p.support_months), num('revision_limit', 'Revisions included', p.revision_limit), num('revisions_used', 'Revisions used', p.revisions_used ?? 0),
      h('p', { class: 'help field--full' }, REVISIONS_HELP),
      input({ name: 'notes', label: 'Notes (decisions agreed on WhatsApp, etc.)', type: 'textarea', max: 4000 }, p.notes, {})),
    moneyOk && h('fieldset', { disabled: ro || !can('finance', 'manage') },
      h('legend', null, 'Accepted payment terms'),
      h('p', { class: 'help field--full' }, p.id ? 'Copied when the project was created; changing a service’s default never changes this. The trial length is set here, per project.' : 'Filled from the chosen service’s default when saved.'),
      termsFields(terms),
      !can('finance', 'manage') && h('p', { class: 'help field--full' }, 'Changing payment terms needs the Money Manage box.')),
    note,
    h('div', { class: 'row' }, !ro && h('button', { class: 'btn', type: 'submit' }, 'Save'),
      p.id && can('projects', 'delete') && btn('Delete', async () => {
        if (confirm('Delete this project? Only possible while it has no payments or team.') && (await save(sb.from('projects').delete().eq('id', p.id).select()))) location.hash = '#projects';
      })),
  ), async (f, el) => {
    const offering_ids = new FormData(el).getAll('offering').map(String);
    // The quote's three parts set the final amount (D112); left empty, an older single price stays as it was.
    const blank = ['resources_price', 'wages_price', 'maintenance_price'].every((k) => !f[k]?.trim());
    const q = moneyOk && !blank ? readQuote(f) : null;
    if (typeof q === 'string') return msg(q);
    const n = (k: string) => (f[k] === '' || f[k] == null ? null : Number(f[k]));
    const out: Row = {
      customer_id: f.customer_id, title: f.title.trim(), offering_ids,
      ...(q ? { resources_price: q.resources, wages_price: q.wages, maintenance_price: q.maintenance, quoted_price: q.quoted, discount_pct: q.discount, agreed_price: q.final }
        : moneyOk && blank && !older ? { agreed_price: null } : {}),
      started_on: f.started_on || null, target_on: f.target_on || null, design_approved_on: f.design_approved_on || null, delivered_on: f.delivered_on || null,
      completed_on: f.completed_on || null, rejected_on: f.rejected_on || null,
      support_months: n('support_months'), revision_limit: n('revision_limit'), revisions_used: n('revisions_used') ?? 0, notes: f.notes.trim() || null,
    };
    if (can('finance', 'manage') && moneyOk && p.id) {
      const t = readTerms(f);
      if (typeof t === 'string') return msg(t);
      out.terms = t;
    }
    if (!p.id) out.terms = termsOf(offering_ids, m);
    const saved = await save(p.id ? upd('projects', p.id, out) : sb.from('projects').insert(out).select());
    if (!saved) return;
    if (!p.id) window.history.replaceState(null, '', `#projects/${saved[0].id}`);
    const fresh = await loadMoney();
    if (fresh) projectForm(fresh, saved[0]);
  });
  show(h('a', { class: 'link', href: '#projects' }, '← All projects'), p.id && projectSummary(m, p), form, p.id && can('finance', 'view') && projectMoney(m, p));
}

// The money side of one project: schedule, trial, refunds, support, payments and the team.
function projectMoney(m: Money, p: Row) {
  const pays = m.payments.filter((x) => x.project_id === p.id);
  const paid = net(pays);
  const team = m.assignments.filter((a) => a.project_id === p.id);
  const t: Terms = p.terms;
  const add = can('finance', 'add');
  const trialEnd = t.service && p.delivered_on ? trialEndsOn(p.delivered_on, t) : null;
  const pr = p.agreed_price != null ? progress(p.agreed_price, t, paid, p) : null;
  const refreshTo = async () => { const fresh = await loadMoney(); if (fresh) projectForm(fresh, m.projects.find((x) => x.id === p.id) ?? p); };

  const payForm = add && paymentForm([p], refreshTo);

  const staffOpts = m.pick;
  const assignForm = add && onSubmit(h('form', { class: 'row', novalidate: true },
    opts([['', 'Add a team member…'], ...staffOpts], '', { name: 'staff_id', 'aria-label': 'Team member', class: 'inline', required: true }),
    h('input', { name: 'fee', 'aria-label': 'Agreed fee (₹)', placeholder: 'Agreed fee (₹)', required: true, class: 'inline-input' }),
    h('button', { class: 'btn btn--quiet', type: 'submit' }, 'Add')), async (f) => {
    const fee = toPaise(f.fee);
    if (fee == null) return msg('Enter the fee in rupees.');
    if (await save(sb.from('assignments').insert({ project_id: p.id, staff_id: f.staff_id, fee }).select())) refreshTo();
  });

  return h('section', { class: 'stack' },
    h('h3', null, 'Payments'),
    h('p', null, termsText(t)),
    p.agreed_price == null ? h('p', { class: 'muted' }, 'Add the agreed price to see the payment schedule.') : [
      table(['Stage', '%', 'Amount', 'Due'], schedule(p.agreed_price, t, p).map((s) => [s.label, `${s.pct}%`, inr(s.amount), s.due_on ?? ''])),
      h('p', null, `Received ${inr(paid)} of ${inr(p.agreed_price)}.`,
        isClosed(p.status) ? ` ${statusLabel(p.status)}: no further payments are due.`
          : pr?.next ? ` Next: ${pr.nextLabel}, ${inr(pr.dueNow)} due${pr.due_on ? ` by ${pr.due_on}` : ''}.` : ' Fully paid.'),
    ],
    trialEnd && h('p', null, `Trial ends ${trialEnd}.`,
      ['delivered', 'trial'].includes(p.status) && today() > trialEnd ? h('strong', null, ' Trial ended: decision needed (no automatic action).') : null),
    t.service && ['rejected', 'refund_requested'].includes(p.status) && p.rejected_on && p.agreed_price != null && (() => {
      const r = refundPlan(p.agreed_price, p.rejected_on);
      return [h('h4', null, 'Rejected during the trial'),
        h('p', null, h('strong', null, 'Stop the service and revoke access.'), ` Refund ${inr(r.refund)} (the 5% paid at design approval) by ${r.due_on}. Resources${p.resources_price ? ` (${inr(p.resources_price)})` : ''} are not refunded, and the balance is not owed. Record the refund when it is paid.`)];
    })(),
    p.delivered_on && p.support_months != null && h('p', null, `Support until ${addMonths(p.delivered_on, p.support_months)}.`),
    p.revision_limit != null && h('p', null, `Revisions: ${p.revisions_used ?? 0} of ${p.revision_limit} used.`),
    table(['Date', 'Type', 'Method', 'Reference', 'Amount'], pays.map((x) => [x.paid_on, cap(x.kind), cap(x.method), x.reference ?? '', inr(x.amount)])),
    payForm,
    h('h3', null, 'Team'),
    h('p', null, `${team.length} on this project · total employee cost ${inr(total(team, 'fee'))}. Finishing a project never marks anyone as paid.`),
    table(['Team member', 'Agreed fee', 'Paid', 'Outstanding', 'Payments'], team.map((a) => {
      const theirs = m.empPay.filter((x) => x.project_id === p.id && x.staff_id === a.staff_id);
      return [m.staff[a.staff_id] ?? '', inr(a.fee), inr(total(theirs)), inr(Math.max(0, a.fee - total(theirs))), theirs.map((x) => `${x.paid_on}: ${inr(x.amount)}`).join(', ')];
    })),
    assignForm,
    add && team.length > 0 && empPayForm(m, p.id, team.map((a) => [a.staff_id, m.staff[a.staff_id] ?? ''] as [string, string]), refreshTo));
}

function empPayForm(m: Money, projectId: string | null, people: [string, string][], done: () => unknown) {
  return onSubmit(h('form', { class: 'form', novalidate: true },
    h('h4', null, projectId ? 'Pay a team member for this project' : 'Record employee pay'),
    h('fieldset', null,
      h('div', { class: 'field' }, h('label', { for: 'f-who' }, 'Employee'), opts([['', 'Choose…'], ...people], '', { id: 'f-who', name: 'staff_id', required: true })),
      !projectId && h('div', { class: 'field' }, h('label', { for: 'f-proj' }, 'Project (empty for monthly pay)'),
        opts([['', 'None: monthly pay'], ...m.projects.map((x) => [x.id, x.title] as [string, string])], '', { id: 'f-proj', name: 'project_id' })),
      input({ name: 'amount', label: 'Amount (₹)', required: true }, '', {}),
      input({ name: 'paid_on', label: 'Date paid', type: 'date', required: true }, today(), {}),
      input({ name: 'note', label: 'Note', max: 500 }, '', {})),
    h('div', { class: 'row' }, h('button', { class: 'btn', type: 'submit' }, 'Record payment'))), async (f) => {
    const amount = toPaise(f.amount);
    if (!amount) return msg('Enter the amount in rupees.');
    const row = { staff_id: f.staff_id, project_id: projectId ?? (f.project_id || null), amount, paid_on: f.paid_on, note: f.note.trim() || null };
    if (await save(sb.from('employee_payments').insert(row).select())) done();
  });
}

// All customer payments, plus statement import with the duplicate check (REQUIREMENTS §19, DECISIONS D36).
function paymentList(m: Money) {
  const title = (id: string) => m.projects.find((p) => p.id === id)?.title ?? '';
  const preview = h('div');
  const importer = can('finance', 'add') && h('section', { class: 'item' },
    h('h3', null, 'Import a bank or UPI statement'),
    h('p', { class: 'muted' }, 'A CSV file with the columns: date, amount, method, reference, project, note. The project must match a project title exactly. Payments already recorded are skipped.'),
    h('p', { class: 'muted' }, 'Payment gateway: not connected yet (provider pending). Record gateway payments by hand for now.'),
    h('label', { class: 'btn btn--quiet' }, 'Choose a CSV file', h('input', { type: 'file', accept: '.csv,text/csv', class: 'sr-only', onchange: async (e: Event) => {
      const file = (e.target as HTMLInputElement).files?.[0];
      if (!file) return;
      let rows: ReturnType<typeof parsePaymentsCsv>;
      try { rows = parsePaymentsCsv(await file.text(), m.projects as { id: string; title: string }[], m.payments as Parameters<typeof parsePaymentsCsv>[2]); } catch (err) { return msg((err as Error).message); }
      const fresh = rows.filter((r) => r.status === 'new');
      preview.replaceChildren(
        table(['Line', 'Result', 'Project', 'Date', 'Amount', 'Reference'], rows.map((r) => [String(r.line), r.status === 'new' ? 'New' : r.status === 'duplicate' ? 'Duplicate, skipped' : `Error: ${r.reason}`,
          r.row ? title(r.row.project_id) : '', r.row?.paid_on ?? '', r.row ? inr(r.row.amount) : '', r.row?.reference ?? ''])),
        fresh.length ? btn(`Import ${fresh.length} new payment(s)`, async () => {
          if (await save(sb.from('payments').insert(fresh.map((r) => r.row)).select())) money();
        }, false) : h('p', { class: 'muted' }, 'Nothing new to import.'));
    } })),
    preview);
  const adding = h('div');
  return h('section', { class: 'stack' }, h('div', { class: 'row' }, h('h3', null, 'Customer payments'),
      can('finance', 'add') && m.projects.length > 0 && btn('Add payment', () => fill(adding, paymentForm(m.projects, money, m.customers.filter((c) => m.projects.some((p) => p.customer_id === c.id)))), false)),
    adding,
    h('p', { class: 'muted' }, 'Record payments one at a time here, or import a statement below. Subscription payments are recorded on the subscription’s dues.'),
    table(['Date', 'For', 'Type', 'Method', 'Reference', 'Recorded', 'Amount'],
      m.payments.map((p) => [p.paid_on, payFor(m, p), cap(p.kind), cap(p.method), p.reference ?? '', p.source === 'import' ? 'Imported' : 'By hand', inr(p.amount)])),
    importer);
}

function teamPay(m: Money) {
  const title = (id: string | null) => (id ? m.projects.find((p) => p.id === id)?.title ?? '' : 'Monthly pay');
  return h('section', { class: 'stack' }, h('h3', null, 'Team pay'),
    table(['Date', 'Employee', 'Project', 'Amount', 'Note'], m.empPay.map((x) => [x.paid_on, m.staff[x.staff_id] ?? '', title(x.project_id), inr(x.amount), x.note ?? ''])),
    can('finance', 'add') && empPayForm(m, null, m.people.filter((x) => !x.deleted_at).map((x) => [x.user_id, x.name] as [string, string]), money));
}

function expenseList(m: Money) {
  const title = (id: string | null) => (id ? m.projects.find((p) => p.id === id)?.title ?? '' : '');
  const form = can('finance', 'add') && onSubmit(h('form', { class: 'form', novalidate: true },
    h('h4', null, 'Add an expense'),
    h('fieldset', null,
      input({ name: 'category', label: 'Category', required: true, max: 60, help: 'For example: hosting, software, travel.' }, '', {}),
      input({ name: 'amount', label: 'Amount (₹)', required: true }, '', {}),
      input({ name: 'spent_on', label: 'Date', type: 'date', required: true }, today(), {}),
      h('div', { class: 'field' }, h('label', { for: 'f-xp' }, 'Project (optional)'), opts([['', 'None'], ...m.projects.map((x) => [x.id, x.title] as [string, string])], '', { id: 'f-xp', name: 'project_id' })),
      input({ name: 'note', label: 'Note', max: 500 }, '', {})),
    h('div', { class: 'row' }, h('button', { class: 'btn', type: 'submit' }, 'Add'))), async (f) => {
    const amount = toPaise(f.amount);
    if (!amount) return msg('Enter the amount in rupees.');
    if (await save(sb.from('expenses').insert({ category: f.category.trim(), amount, spent_on: f.spent_on, project_id: f.project_id || null, note: f.note.trim() || null }).select())) money();
  });
  return h('section', { class: 'stack' }, h('h3', null, 'Expenses'),
    h('p', { class: 'muted' }, 'Employee pay appears here automatically; change it under Team pay.'),
    table(['Date', 'Category', 'Project', 'Amount', ''], m.expenses.map((e) => [e.spent_on, e.category, title(e.project_id), inr(e.amount),
      e.employee_payment_id ? 'From Team pay' : can('finance', 'delete') ? remove('expenses', e.id, 'expense') : ''])),
    form);
}

// Employees without finance access: their assigned projects (no prices) and their own pay (REQUIREMENTS §15, §18).
async function mine() {
  const [p, a, pay] = await Promise.all([
    sb.from('my_projects').select('*'), sb.from('assignments').select('*').eq('staff_id', me.user_id),
    sb.from('employee_payments').select('*').eq('staff_id', me.user_id).order('paid_on', { ascending: false }),
  ]);
  const projects = p.data ?? [];
  const pays = pay.data ?? [];
  show(h('h2', null, 'My work'),
    h('h3', null, 'My projects'), empty(projects, 'You aren’t assigned to any project yet.'),
    table(['Project', 'Customer', 'Status', 'My fee', 'Paid to me', 'Outstanding'], projects.map((x: Row) => {
      const fee = (a.data ?? []).find((y: Row) => y.project_id === x.id)?.fee ?? 0;
      const got = total(pays.filter((y: Row) => y.project_id === x.id));
      return [x.title, x.customer_business || x.customer_name, statusLabel(x.status), inr(fee), inr(got), inr(Math.max(0, fee - got))];
    })),
    h('h3', null, 'My pay'), table(['Date', 'For', 'Amount'], pays.map((y: Row) => [y.paid_on, projects.find((x: Row) => x.id === y.project_id)?.title ?? 'Monthly pay', inr(y.amount)])));
}

// Per-service payment policy in the Catalog editor (REQUIREMENTS §21): founders and co-founder only.
function policyFields(saved: Terms | null, kind: string) {
  return h('fieldset', { disabled: !can('finance', 'manage') },
    h('legend', null, 'Default payment terms for new projects'),
    termsFields(saved ?? (kind === 'product' ? { service: false, balanceDays: 5 } : SERVICE_TERMS), 'pol_'),
    h('p', { class: 'help field--full' }, can('finance', 'manage') ? 'Existing projects keep the terms they were agreed on.' : 'Changing payment terms needs the Money Manage box.'));
}

// ===== Recurring billing (REQUIREMENTS §24–27) =====
// The daily check (src/worker.ts → billing_tick) creates dues, marks overdue ones and raises the tasks below.
// Nothing is stopped or restarted until a person confirms the task.
const INTERVALS: [string, string][] = [['weekly', 'Weekly'], ['monthly', 'Monthly'], ['quarterly', 'Quarterly'], ['half_yearly', 'Half-yearly'], ['yearly', 'Yearly'], ['custom', 'Custom (every N days)']];
const every = (s: Row) => (s.interval === 'custom' ? `every ${s.custom_days} days` : (INTERVALS.find(([k]) => k === s.interval)?.[1] ?? '').toLowerCase());
const subTitle = (m: Money, id: string) => m.subs.find((s) => s.id === id)?.title ?? '';
const customerName = (m: Money, id: string) => m.customers.find((c) => c.id === id)?.name ?? '';
// What a payment was for: a project, or one period of a subscription.
const payFor = (m: Money, p: Row) => {
  if (p.project_id) return m.projects.find((x) => x.id === p.project_id)?.title ?? '';
  const d = m.dues.find((x) => x.id === p.due_id);
  return d ? `${subTitle(m, d.subscription_id)} (${d.period_start} to ${d.period_end})` : '';
};
const duePaid = (m: Money, d: Row) => net(m.payments.filter((p) => p.due_id === d.id));
const dueState = (d: Row) => (d.paid_on ? `Paid ${d.paid_on}` : d.due_on < today()
  ? (d.grace_ends_on && d.grace_ends_on < today() ? `Overdue, grace ended ${d.grace_ends_on}` : `Overdue${d.grace_ends_on ? `, grace until ${d.grace_ends_on}` : ''}`)
  : 'Upcoming');
const pendingTasks = (m: Money) => m.tasks.filter((t) => t.status === 'pending');

function subscriptionList(m: Money) {
  return h('section', { class: 'stack' },
    h('div', { class: 'row' }, h('h3', null, 'Subscriptions'), can('finance', 'add') && btn('New subscription', () => subscriptionForm(m), false)),
    h('p', { class: 'muted' }, 'Recurring plans such as monthly maintenance. Dues are created automatically each day, up to a week ahead.'),
    empty(m.subs, 'No subscriptions yet.'),
    m.subs.map((s) => {
      const open = m.dues.filter((d) => d.subscription_id === s.id && !d.paid_on).sort((a, b) => a.due_on.localeCompare(b.due_on))[0];
      const late = open && open.due_on < today();
      return h('div', { class: 'item row' }, h('strong', null, s.title), h('span', { class: s.status === 'suspended' ? 'urgent' : 'tag' }, cap(s.status)),
        h('span', { class: 'muted' }, customerName(m, s.customer_id)), h('span', null, `${inr(s.amount)} ${every(s)}`),
        open && h('span', { class: late ? 'urgent' : 'muted' }, late ? `Overdue since ${open.due_on}` : `Next due ${open.due_on}`),
        btn('Open', () => subscriptionForm(m, s)));
    }));
}

function subscriptionForm(m: Money, s: Row = {}) {
  const ro = !can('finance', s.id ? 'edit' : 'add');
  const fixed = Boolean(s.id && m.dues.some((d) => d.subscription_id === s.id)); // the database locks the schedule too
  const note = status();
  const form = onSubmit(h('form', { class: 'form', novalidate: true },
    h('div', { class: 'row' }, h('h3', null, s.id ? s.title : 'New subscription'), s.id && h('span', { class: s.status === 'suspended' ? 'urgent' : 'tag' }, cap(s.status))),
    h('fieldset', { disabled: ro },
      h('div', { class: 'field' }, h('label', { for: 'f-scust' }, 'Customer'),
        opts([['', 'Choose…'], ...m.customers.map((c) => [c.id, c.business ? `${c.name} (${c.business})` : c.name] as [string, string])], s.customer_id ?? '', { id: 'f-scust', name: 'customer_id', required: true, disabled: Boolean(s.id) }),
        !m.customers.length && h('span', { class: 'help' }, 'Add the client first under Clients.')),
      input({ name: 'title', label: 'Plan name', required: true, max: 160, help: 'Shown to the customer in emails, for example “Website maintenance”.' }, s.title, {}),
      h('div', { class: 'field' }, h('label', { for: 'f-soff' }, 'Service (optional)'),
        opts([['', 'None'], ...m.offerings.map((o) => [o.id, o.name] as [string, string])], s.offering_id ?? '', { id: 'f-soff', name: 'offering_id' })),
      input({ name: 'amount', label: 'Amount per period (₹)', required: true, help: s.id ? 'A new amount applies to dues created from now on.' : undefined }, rupees(s.amount), {})),
    h('fieldset', { disabled: ro || fixed },
      h('legend', null, 'Schedule'),
      fixed && h('p', { class: 'help field--full' }, 'Fixed once dues exist. To change it, cancel this plan and create a new one.'),
      h('div', { class: 'field' }, h('label', { for: 'f-int' }, 'Billing interval'), opts(INTERVALS, s.interval ?? 'monthly', { id: 'f-int', name: 'interval' })),
      input({ name: 'custom_days', label: 'Days per period (custom only)', type: 'number' }, s.custom_days ?? '', {}),
      h('div', { class: 'field' }, h('label', { for: 'f-bt' }, 'When to bill'),
        opts([['before', 'At the start of each period'], ['after', 'At the end of each period']], s.bill_timing ?? 'before', { id: 'f-bt', name: 'bill_timing' })),
      input({ name: 'starts_on', label: 'Start date', type: 'date', required: true }, s.starts_on ?? today(), {})),
    h('fieldset', { disabled: ro },
      input({ name: 'grace_days', label: 'Grace period (days)', type: 'number', required: true, help: 'Days after the due date before a suspension task is created. Set per plan.' }, s.grace_days ?? '', {}),
      h('label', { class: 'check field--full' }, h('input', { type: 'checkbox', name: 'autopay', disabled: true, checked: s.autopay }), 'Autopay (placeholder: no payment gateway is connected yet)'),
      input({ name: 'notes', label: 'Notes', type: 'textarea', max: 2000 }, s.notes, {})),
    note,
    h('div', { class: 'row' }, !ro && h('button', { class: 'btn', type: 'submit' }, 'Save'), btn('Back', money),
      s.id && s.status !== 'cancelled' && can('finance', 'edit') && btn('Cancel plan', async () => {
        if (!confirm('Cancel this plan? No new dues will be created. Unpaid dues stay owed.')) return;
        if (!(await save(upd('subscriptions', s.id, { status: 'cancelled' })))) return;
        await sb.from('billing_tasks').update({ status: 'cancelled' }).eq('subscription_id', s.id).eq('status', 'pending');
        money();
      })),
  ), async (f) => {
    const amount = toPaise(f.amount);
    if (!amount) return msg('Enter the amount in rupees, like 2000 or 2,000.50.');
    if (f.grace_days === '') return msg('Enter the grace period in days (0 or more).');
    const out: Row = { title: f.title.trim(), offering_id: f.offering_id || null, amount, grace_days: Number(f.grace_days), notes: f.notes.trim() || null };
    if (!fixed) {
      if (f.interval === 'custom' && !Number(f.custom_days)) return msg('Enter the number of days per period.');
      Object.assign(out, { interval: f.interval, custom_days: f.interval === 'custom' ? Number(f.custom_days) : null, bill_timing: f.bill_timing, starts_on: f.starts_on });
    }
    if (!s.id) out.customer_id = f.customer_id;
    const saved = await save(s.id ? upd('subscriptions', s.id, out) : sb.from('subscriptions').insert(out).select());
    if (saved) { const fresh = await loadMoney(); if (fresh) subscriptionForm(fresh, saved[0]); }
  });
  show(form, s.id && dueList(m, s));
}

function dueList(m: Money, s: Row) {
  const dues = m.dues.filter((d) => d.subscription_id === s.id).sort((a, b) => b.due_on.localeCompare(a.due_on));
  const refresh = async () => { const fresh = await loadMoney(); if (fresh) subscriptionForm(fresh, fresh.subs.find((x) => x.id === s.id) ?? s); };
  const payForm = (d: Row) => onSubmit(h('form', { class: 'row', novalidate: true },
    h('input', { name: 'amount', 'aria-label': 'Amount (₹)', value: rupees(d.amount - duePaid(m, d)), required: true, class: 'inline-input' }),
    opts([['upi', 'UPI'], ['bank_transfer', 'Bank transfer'], ['payment_link', 'Payment link']], 'upi', { name: 'method', 'aria-label': 'Method', class: 'inline' }),
    h('input', { name: 'paid_on', type: 'date', 'aria-label': 'Date paid', value: today(), required: true, class: 'inline-input' }),
    h('input', { name: 'reference', 'aria-label': 'Reference (UTR)', placeholder: 'Reference (UTR)', maxlength: 120, class: 'inline-input' }),
    h('button', { class: 'btn btn--quiet', type: 'submit' }, 'Record payment')), async (f) => {
    const amount = toPaise(f.amount);
    if (!amount) return msg('Enter the amount in rupees.');
    if (await save(sb.from('payments').insert({ due_id: d.id, kind: 'payment', amount, method: f.method, paid_on: f.paid_on, reference: f.reference.trim() || null }).select())) refresh();
  });
  return h('section', { class: 'stack' },
    h('h3', null, 'Dues'),
    h('p', { class: 'muted' }, `${inr(s.amount)} ${every(s)}, billed at the ${s.bill_timing === 'before' ? 'start' : 'end'} of each period, ${s.grace_days}-day grace period.`),
    table(['Period', 'Due', 'Amount', 'Paid', 'Status'], dues.map((d) => [`${d.period_start} to ${d.period_end}`, d.due_on, inr(d.amount), inr(duePaid(m, d)),
      d.paid_on ? dueState(d) : h('div', { class: 'stack' }, h('span', { class: d.due_on < today() ? 'urgent' : 'muted' }, dueState(d)), can('finance', 'add') && payForm(d))])),
    !dues.length && h('p', { class: 'muted' }, 'The first due appears after the next daily check (06:00 India time), up to a week before it is due.'));
}

function alertList(m: Money) {
  const todo = pendingTasks(m);
  const done = m.tasks.filter((t) => t.status !== 'pending').slice(0, 20);
  const close = (t: Row, status: 'done' | 'cancelled') => async () => {
    const what = t.kind === 'suspend' ? 'stopped' : 'restarted';
    if (status === 'done' && !confirm(`Confirm the service has been ${what}? The plan will be marked ${t.kind === 'suspend' ? 'suspended' : 'active'}${t.kind === 'suspend' ? ' and the customer emailed' : ''}.`)) return;
    if (await save(upd('billing_tasks', t.id, { status }))) money();
  };
  const rolling = m.settings.late_flag_rolling_clear === true;
  return h('section', { class: 'stack' },
    h('h3', null, 'Tasks to confirm'),
    empty(todo, 'Nothing to confirm.'),
    todo.map((t) => h('div', { class: 'item' },
      h('div', { class: 'row' }, h('strong', null, t.kind === 'suspend' ? 'Stop the service' : 'Restart the service'),
        h('span', null, subTitle(m, t.subscription_id)), h('span', { class: 'muted' }, customerName(m, m.subs.find((s) => s.id === t.subscription_id)?.customer_id))),
      h('p', { class: 'muted' }, `${t.note ?? ''} Created ${when(t.created_at)}.`),
      can('finance', 'approve') && h('div', { class: 'row' },
        btn(t.kind === 'suspend' ? 'Done: service stopped' : 'Done: service restarted', close(t, 'done'), false),
        btn('Cancel task', close(t, 'cancelled'))))),
    done.length > 0 && [h('h4', null, 'Recently closed'),
      table(['Closed', 'Task', 'Plan', 'Result', 'By'], done.map((t) => [when(t.done_at), t.kind === 'suspend' ? 'Stop' : 'Restart', subTitle(m, t.subscription_id), cap(t.status), m.staff[t.done_by] ?? '']))],
    h('h3', null, 'Alerts'),
    table(['When', 'Alert', 'Details'], m.alerts.map((a) => [when(a.created_at), a.kind === 'overdue' ? 'Overdue' : a.kind === 'grace_expired' ? 'Grace ended' : 'Cleared', a.message])),
    h('p', { class: 'muted' }, `${m.queued} customer email(s) waiting. Automatic sending of these emails is not switched on yet (pending email setup).`),
    me.role === 'founder' || me.role === 'cofounder' ? h('div', { class: 'item' },
      h('h4', null, 'Late-payment flag'),
      h('p', { class: 'muted' }, 'A customer is flagged after 3 missed due dates in 6 months. By default the flag clears once everything overdue is paid.'),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: rolling, disabled: me.role !== 'founder' && me.role !== 'cofounder', onchange: async (e: Event) => {
        if (await save(upd('app_settings', 'late_flag_rolling_clear', { value: (e.target as HTMLInputElement).checked }, 'key'))) money();
      } }), 'Keep the flag until fewer than 3 due dates were missed in the last 6 months')) : null);
}

// ===== Analytics (REQUIREMENTS §30): this site's own events, with date filters =====
const daysAgo = (n: number) => new Date(Date.now() + 19800e3 - n * 864e5).toISOString().slice(0, 10);
let range = { from: daysAgo(29), to: daysAgo(0) };
async function analyticsPanel() {
  const { data: a, error } = await sb.rpc('analytics', { p_from: range.from, p_to: range.to });
  if (error) return msg(why(error.message));
  const go = (from: string, to: string) => { range = { from, to }; analyticsPanel(); };
  const preset = (days: number, label: string) => h('button', {
    type: 'button', class: 'chip', 'aria-pressed': String(range.from === daysAgo(days - 1) && range.to === daysAgo(0)), onclick: () => go(daysAgo(days - 1), daysAgo(0)),
  }, label);
  const pick = onSubmit(h('form', { class: 'row', novalidate: true },
    h('label', { class: 'check' }, 'From', h('input', { type: 'date', name: 'from', value: range.from, required: true, class: 'inline-input' })),
    h('label', { class: 'check' }, 'To', h('input', { type: 'date', name: 'to', value: range.to, required: true, class: 'inline-input' })),
    h('button', { class: 'btn btn--quiet', type: 'submit' }, 'Show')), async (f) => {
    if (f.to < f.from) return msg('The end date is before the start date.');
    go(f.from, f.to);
  });
  const t = a.totals;
  const stat = (label: string, value: number) => h('div', { class: 'stat stat--static' }, h('span', { class: 'muted' }, label), h('strong', null, String(value)));
  show(h('h2', null, 'Analytics'),
    h('nav', { class: 'chips', 'aria-label': 'Date range' }, preset(7, 'Last 7 days'), preset(30, 'Last 30 days'), preset(90, 'Last 90 days')),
    pick,
    h('div', { class: 'stats' }, stat('Visits', t.visits), stat('Visitors', t.visitors), stat('Service and product views', t.views),
      stat('Enquiries', t.enquiries), stat('Waitlist sign-ups', t.waitlist), stat('Downloads', t.downloads)),
    h('h3', null, 'By day'), table(['Day', 'Visits', 'Visitors', 'Enquiries'], a.days.map((d: Row) => [d.day, String(d.visits), String(d.visitors), String(d.enquiries)])),
    h('h3', null, 'Most-viewed services'), table(['Service', 'Views'], a.services.map((s: Row) => [s.name, String(s.views)])),
    h('h3', null, 'Popular products'), table(['Product', 'Views', 'Waitlist sign-ups', 'Downloads'], a.products.map((p: Row) => [p.name, String(p.views), String(p.waitlist), String(p.downloads)])),
    h('h3', null, 'Top pages'), table(['Page', 'Visits'], a.pages.map((p: Row) => [p.path, String(p.visits)])),
    h('p', { class: 'muted' }, 'Counted by this site itself, without cookies, in India time. A visitor is counted once per day, so someone who comes back on another day counts again. Search engine bots and admin pages are left out.'));
}

// ===== Reports and emails (founders): sending switch, email address for links, queue, today's report =====
const KIND: Row = { billing: 'Billing', report: 'Daily report', review_request: 'Review request', waitlist: 'Waitlist', privacy: 'Privacy request' };
async function reportsPanel() {
  if (!founderish()) return show(h('p', null, 'Only the founders can see this page.'));
  const head = { count: 'exact' as const, head: true };
  const startUtc = new Date(new Date().setUTCHours(0, 0, 0, 0)).toISOString();
  const r = await Promise.all([
    sb.from('app_settings').select('*'),
    sb.from('email_queue').select('id', head).eq('status', 'queued'),
    sb.from('email_queue').select('id', head).gte('sent_at', startUtc),
    sb.from('email_queue').select('id, to_email, subject, kind, status, created_at, sent_at, last_error').order('created_at', { ascending: false }).limit(30),
    sb.rpc('report_data', { p_day: today() }),
  ]);
  const bad = r.find((x) => x.error);
  if (bad) return msg(why(bad.error!.message));
  const settings = Object.fromEntries((r[0].data ?? []).map((x: Row) => [x.key, x.value]));
  const live = settings.customer_emails_live === true;
  const preview = fullReport(r[4].data);
  const site = onSubmit(h('form', { class: 'row', novalidate: true },
    h('label', { class: 'check' }, 'Address used in email links',
      h('input', { name: 'site_url', type: 'url', value: settings.site_url ?? '', required: true, class: 'inline-input', style: 'max-width: 360px' })),
    h('button', { class: 'btn btn--quiet', type: 'submit' }, 'Save')), async (f) => {
    const v = f.site_url.trim().replace(/\/+$/, '');
    if (!/^https:\/\/[a-z0-9.-]+(:[0-9]+)?$/.test(v)) return msg('Enter the site address starting with https://, with nothing after the domain.');
    if (await save(upd('app_settings', 'site_url', { value: v }, 'key'))) reportsPanel();
  });
  // Saved with every new consent (DECISIONS D69). Change it when a new Privacy Policy version is published.
  const policy = onSubmit(h('form', { class: 'row', novalidate: true },
    h('label', { class: 'check' }, 'Privacy Policy version',
      h('input', { name: 'version', value: settings.privacy_policy_version ?? '', required: true, maxlength: 60, class: 'inline-input', style: 'max-width: 240px' })),
    h('button', { class: 'btn btn--quiet', type: 'submit' }, 'Save')), async (f) => {
    if (await save(upd('app_settings', 'privacy_policy_version', { value: f.version.trim() }, 'key'))) reportsPanel();
  });
  show(h('h2', null, 'Reports and emails'),
    h('div', { class: 'item stack' },
      h('h3', null, 'Customer emails'),
      h('p', null, live ? 'On: queued emails go to customers.' : 'Off: queued emails go only to the founder’s own address. Everything else waits, and is dropped after 14 days (daily reports after one day).'),
      h('p', { class: 'muted' }, 'Turn this on only after the email domain is verified in Resend; until then Resend can deliver only to your own address.'),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: live, onchange: async (e: Event) => {
        const on = (e.target as HTMLInputElement).checked;
        if (on && !confirm('Send queued emails to customers from now on? Only do this once the domain is verified in Resend.')) return reportsPanel();
        if (await save(upd('app_settings', 'customer_emails_live', { value: on }, 'key'))) reportsPanel();
      } }), 'Send emails to customers'),
      site),
    h('div', { class: 'item stack' },
      h('h3', null, 'Privacy Policy version'),
      h('p', { class: 'muted' }, 'Saved with every consent given on the site’s forms. Change it when a new version of the Privacy Policy is published.'),
      policy),
    h('div', { class: 'stats' },
      h('div', { class: 'stat stat--static' }, h('span', { class: 'muted' }, 'Waiting to send'), h('strong', null, String(r[1].count ?? 0))),
      h('div', { class: 'stat stat--static' }, h('span', { class: 'muted' }, 'Sent today (limit 80)'), h('strong', null, String(r[2].count ?? 0)))),
    h('p', { class: 'muted' }, 'Emails go out every 30 minutes. The daily report is written at 9:30 PM India time for the founders and for employees whose report is switched on (under Employees).'),
    h('h3', null, 'Recent emails'),
    table(['Queued', 'Type', 'To', 'Subject', 'Status'], (r[3].data ?? []).map((m: Row) => [when(m.created_at), KIND[m.kind] ?? m.kind, m.to_email, m.subject,
      m.status === 'failed' ? h('div', { class: 'row' }, h('span', { class: 'urgent' }, 'Failed'),
        btn('Retry', async () => { if (await save(upd('email_queue', m.id, { status: 'queued', attempts: 0, last_error: null }))) reportsPanel(); }))
      : m.status === 'sent' ? `Sent ${when(m.sent_at)}` : cap(m.status)])),
    h('h3', null, 'Today’s report so far'),
    h('div', { class: 'item' }, h('strong', null, preview.subject), h('p', { class: 'report-text' }, preview.text)));
}

// ===== Privacy requests (DECISIONS D71–D74): carried out automatically; Done once any manual work is finished =====
const RESULT: [string, string][] = [['enquiries_erased', 'Enquiries erased'], ['reviews_anonymised', 'Reviews anonymised'], ['waitlists_left', 'Waitlists left'],
  ['emails_erased', 'Queued emails erased'], ['customer_records_kept', 'Customer records kept by law']];
async function privacyPanel() {
  if (!founderish()) return show(h('p', null, 'Only the founders can see this page.'));
  const { data, error } = await sb.from('privacy_requests').select('*').order('carried_out_at', { ascending: false }).limit(100);
  if (error) return msg(why(error.message));
  show(h('h2', null, 'Privacy requests'),
    h('p', { class: 'muted' }, 'Requests to withdraw consent or delete data are carried out automatically. Finish anything outside the website by hand (for example WhatsApp chats or Gmail), then mark the request done. Marking it done also clears the stored email.'),
    empty(data, 'No requests yet.'),
    data.map((r: Row) => h('article', { class: 'item' },
      h('div', { class: 'row' }, h('strong', null, r.kind === 'delete' ? 'Delete my data' : 'Withdraw consent'),
        h('span', { class: 'tag' }, r.status === 'done' ? 'Done' : 'Needs a check'), h('span', { class: 'muted' }, when(r.carried_out_at))),
      dl([['Email', r.email], ['Came from', r.source === 'account' ? 'Their account page' : 'Emailed link'],
        ['Login', r.result?.login_deleted ? 'Deleted' : r.result?.staff_login_kept ? 'Staff login, not deleted: handle by hand' : 'None'],
        ...RESULT.map(([k, label]) => [label, r.result?.[k] ? String(r.result[k]) : ''] as [string, string]), ['Marked done', when(r.done_at)]]),
      r.status === 'open' && h('div', { class: 'row' }, btn('Mark done', async () => {
        if (!confirm('Mark this request done? Do this once any manual work is finished. The stored email is cleared.')) return;
        const { data: ok, error: e } = await sb.rpc('privacy_request_done', { p_id: r.id });
        if (e || !ok) return msg(why(e?.message ?? 'not_allowed'));
        privacyPanel();
      }, false)))));
}

// ===== Employees =====
function grid(perms: string[], scopes: Row = {}) {
  const say = (area: string, a: string) => MEANING[`${area}:${a}`] ?? cap(a);
  // Ticking any box in a row also ticks View (nothing else works without seeing it); unticking View clears the row.
  const tidy = (e: Event) => {
    const box = e.target as HTMLInputElement;
    const row = [...box.closest('tr')!.querySelectorAll<HTMLInputElement>('input[name="perm"]')];
    if (box.value.endsWith(':view')) { if (!box.checked) row.forEach((x) => (x.checked = false)); }
    else if (box.checked) row.forEach((x) => { if (x.value.endsWith(':view')) x.checked = true; });
  };
  return h('div', { class: 'field field--full' }, h('div', { class: 'scroll' }, h('table', { class: 'perm', onchange: tidy },
    h('caption', { class: 'sr-only' }, 'Access permissions'),
    h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Area'), ACTIONS.map((a) => h('th', { scope: 'col' }, cap(a))), h('th', { scope: 'col' }, 'Whose'))),
    h('tbody', null, AREAS.map(([area, label, acts]) => h('tr', null, h('th', { scope: 'row' }, label),
      ACTIONS.map((a) => h('td', null, acts.includes(a) && h('input', {
        type: 'checkbox', name: 'perm', value: `${area}:${a}`, checked: perms.includes(`${area}:${a}`),
        title: say(area, a), 'aria-label': `${label}: ${say(area, a)}`,
      }))),
      h('td', null, SCOPED.includes(area) && opts([['all', 'All'], ['mine', 'Only assigned to them']], scopes[area] ?? 'all',
        { name: `scope_${area}`, class: 'inline', title: `Only assigned to them: ${WHOSE[area]}`, 'aria-label': `${label}: whose records` }))))))),
    h('details', { class: 'perm-help' }, h('summary', null, 'What Approve, Manage and Whose do'),
      h('ul', { class: 'plain' }, AREAS.map(([area, label]) => {
        const extra = Object.entries(MEANING).filter(([k]) => k.startsWith(`${area}:`)).map(([k, v]) => `${cap(k.split(':')[1])}: ${v}`);
        if (SCOPED.includes(area)) extra.push(`Only assigned to them: ${WHOSE[area]}`);
        return extra.length > 0 && h('li', null, h('strong', null, `${label}. `), extra.join(' · '));
      }))));
}

// The list: current people first, then former employees (deleted logins whose past work stays).
async function employees(sub?: string) {
  if (sub === 'new') return person();
  if (sub) return profile(sub);
  const { data, error } = await sb.from('staff').select('*').order('created_at');
  if (error) return msg(why(error.message));
  const row = (p: Row) => h('li', null, h('a', { class: 'item proj-row', href: `#employees/${p.user_id}` },
    h('span', { class: 'proj-main' }, h('strong', null, p.name)),
    h('span', { class: 'enq-tags' }, h('span', { class: 'tag' }, ROLE[p.role]),
      p.deleted_at ? h('span', { class: 'tag' }, 'Former employee') : !p.active && h('span', { class: 'tag' }, 'Deactivated'))));
  const current = data.filter((p: Row) => !p.deleted_at), former = data.filter((p: Row) => p.deleted_at);
  show(h('div', { class: 'row' }, h('h2', null, 'Employees'), can('employees', 'add') && h('a', { class: 'btn', href: '#employees/new' }, 'Add an employee')),
    h('p', { class: 'muted' }, 'Open someone to see their projects, on-time record, contributions and History.'),
    h('ul', { class: 'list' }, current.map(row)),
    former.length > 0 && h('details', { class: 'earlier' }, h('summary', null, `Former employees (${former.length})`), h('ul', { class: 'list' }, former.map(row))));
}

const REPORT: Row = { off: 'Off', limited: 'Limited', complete: 'Complete (includes company money)' };
// What someone may do, in words: "Leads: view, add · Projects: view (only assigned)".
const accessText = (p: Row) => (p.role !== 'employee' ? `Everything (${ROLE[p.role]})`
  : AREAS.map(([area, label, acts]) => {
    const held = acts.filter((a) => (p.perms ?? []).includes(`${area}:${a}`));
    return held.length ? `${label}: ${held.join(', ')}${SCOPED.includes(area) && p.scopes?.[area] === 'mine' ? ' (only assigned)' : ''}` : '';
  }).filter(Boolean).join(' · ') || 'No access yet');

// One person's page, from real records only (employee_profile in migration 0014).
async function profile(id: string) {
  const back = h('a', { class: 'link', href: '#employees' }, '← All employees');
  const { data: p, error } = await sb.rpc('employee_profile', { p_user: id });
  if (error) return error.message.includes('not_found') ? show(back, h('p', { class: 'empty' }, 'This person isn’t there.')) : msg(why(error.message));
  const former = !!p.deleted_at;
  const changeable = p.role === 'employee' && p.user_id !== me.user_id && !former;
  const editable = changeable && (can('employees', 'edit') || can('employees', 'manage') || can('employees', 'approve'));
  const ot = p.on_time ?? { delivered: 0, on_time: 0 };
  const contrib = Object.entries(p.contributions ?? {}) as [string, number][];
  const contribLabel = (k: string) => {
    if (k === 'calls_logged') return 'Calls logged on leads';
    const [entity, action] = k.split(':');
    return `${VERB[action] ?? cap(action)} ${ENTITY[entity] ?? entity}`;
  };
  const setActive = async (active: boolean) => {
    if (!active && !confirm(`Deactivate ${p.name}? They lose access at once and can’t sign in until you activate them again.`)) return;
    if (await save(upd('staff', p.user_id, { active }, 'user_id'))) profile(id);
  };
  const remove = async () => {
    if (!confirm(`Delete ${p.name}? Their login is removed and can’t be restored. Their past work stays, labelled “Former employee”.`)) return;
    const res = await fetch('/api/admin/staff', {
      method: 'DELETE', headers: { 'content-type': 'application/json', authorization: `Bearer ${await token()}` }, body: JSON.stringify({ user_id: p.user_id }),
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) return msg(out.error ?? why());
    location.hash = '#employees';
  };
  show(back,
    h('div', { class: 'row' }, h('h2', null, p.name), h('span', { class: 'tag' }, ROLE[p.role]),
      former ? h('span', { class: 'tag' }, 'Former employee') : !p.active && h('span', { class: 'tag' }, 'Deactivated')),
    h('section', { class: 'item' },
      dl([['Email', former ? '' : p.email], ['Joined', p.joined?.slice(0, 10)], ['Last signed in', when(p.last_sign_in) || (former ? '' : 'Not yet')],
        ['Left', former ? when(p.deleted_at) : ''], ['Daily report', p.role === 'employee' ? REPORT[p.report ?? 'off'] : ''], ['Access', former ? 'None (login deleted)' : accessText(p)]]),
      editable && h('div', { class: 'row' },
        btn('Edit details and permissions', () => person(p), false),
        can('employees', 'edit') && (p.active ? btn('Deactivate', () => setActive(false)) : btn('Activate', () => setActive(true))))),
    h('h3', null, 'Projects'),
    p.projects.length ? table(['Project', 'Role', 'Status', 'Started', 'Target', 'Delivered', ...(can('finance', 'view') ? ['Fee'] : [])],
      p.projects.map((x: Row) => [can('projects', 'view') ? h('a', { class: 'link', href: `#projects/${x.id}` }, x.title) : x.title, x.is_lead ? 'Lead' : 'Team',
        statusLabel(x.status), x.started_on ?? '', x.target_on ?? '', x.delivered_on ?? '', ...(can('finance', 'view') ? [x.fee != null ? inr(x.fee) : ''] : [])]))
      : h('p', { class: 'muted' }, 'Not on any project yet.'),
    h('h3', null, 'On time'),
    ot.delivered ? h('p', null, h('strong', null, `${Math.round((ot.on_time / ot.delivered) * 100)}%`),
      ` delivered on or before the target date (${ot.on_time} of ${ot.delivered} delivered project(s) that had a target date).`)
      : h('p', { class: 'muted' }, 'Not enough data yet: none of their projects has both a target date and a delivery date.'),
    h('h3', null, 'Contributions'),
    contrib.length ? table(['What', 'How many'], contrib.sort((a, b) => b[1] - a[1]).map(([k, n]) => [contribLabel(k), String(n)]))
      : h('p', { class: 'muted' }, 'No recorded changes yet.'),
    h('p', { class: 'muted' }, 'Counted from History: every change they saved, plus calls they logged on leads.'),
    p.history && [h('h3', null, 'History'),
      p.history.length ? h('ul', { class: 'notes' }, p.history.map((a: Row) => h('li', null,
        h('strong', null, `${VERB[a.action] ?? cap(a.action)} ${ENTITY[a.entity] ?? a.entity}`), a.title ? ` · ${a.title}` : '', h('span', { class: 'muted' }, ` · ${when(a.at)}`))))
        : h('p', { class: 'muted' }, 'Nothing recorded yet.'),
      p.history.length === 50 && h('p', { class: 'muted' }, 'The latest 50 changes. The History tab has everything.')],
    changeable && can('employees', 'delete') && h('details', { class: 'danger-zone' }, h('summary', null, 'Delete this employee'),
      h('p', null, 'Their login is removed and can’t be restored. Their projects, pay, notes and History stay, labelled “Former employee”. To pause their access instead, use Deactivate.'),
      h('button', { class: 'btn btn--danger', type: 'button', onclick: remove }, 'Delete employee')));
}

const STARTING_RIGHTS = ['reviews:view', 'reviews:approve'];   // new employees moderate reviews by default
function person(p?: Row) {
  const named = can('employees', p ? 'edit' : 'add');
  const rights = can('employees', 'manage'), reports = can('employees', 'approve');
  const ro = !named && !rights && !reports;
  show(onSubmit(h('form', { class: 'form', novalidate: true },
    h('h2', null, p ? p.name : 'Add an employee'),
    h('fieldset', { disabled: !named },
      input({ name: 'name', label: 'Name', required: true, max: 120 }, p?.name, {}),
      !p && input({ name: 'email', label: 'Email', type: 'email', required: true }, '', {}),
      !p && input({ name: 'password', label: 'Temporary password', type: 'password', required: true, help: 'At least 8 characters. Share it privately; they can change it after signing in.' }, '', {})),
    p && h('fieldset', { disabled: !reports }, h('div', { class: 'field field--full' }, h('label', { for: 'f-report' }, 'Daily report email'),
      opts([['off', 'Off'], ['limited', 'Limited: their assigned projects and permitted areas, no money'], ['complete', 'Complete: the founders’ report, including all company money']],
        p.report ?? 'off', { id: 'f-report', name: 'report' }),
      h('span', { class: 'help' }, reports ? 'Choosing Complete gives this person access to company-wide financial information.' : 'Changing this needs the Employees Approve box.'))),
    h('fieldset', { disabled: !rights },
      h('div', { class: 'field field--full' }, h('span', { class: 'label' }, 'Access permissions'),
        h('span', { class: 'help' }, rights ? 'Changes apply at once.' : `Changing permissions needs the Employees Manage box. ${p ? '' : 'They start with: Reviews, view and approve.'}`),
        grid(p?.perms ?? STARTING_RIGHTS, p?.scopes))),
    h('div', { class: 'row' }, !ro && h('button', { class: 'btn', type: 'submit' }, 'Save'),
      h('a', { class: 'btn btn--quiet', href: p ? `#employees/${p.user_id}` : '#employees', onclick: () => p && profile(p.user_id) }, 'Back')),
  ), async (f, form) => {
    // Only what this person may change is sent; the database checks each changed column again.
    const perms = rights ? new FormData(form).getAll('perm') : p?.perms ?? STARTING_RIGHTS;
    const scopes = rights ? Object.fromEntries(SCOPED.map((a) => [a, f[`scope_${a}`] === 'mine' ? 'mine' : 'all'])) : p?.scopes ?? {};
    if (p) return (await save(upd('staff', p.user_id, { ...(named ? { name: f.name.trim() } : {}), ...(rights ? { perms, scopes } : {}),
      ...(reports ? { report: f.report } : {}) }, 'user_id'))) && profile(p.user_id);
    if (f.password.length < 8) return msg('The temporary password needs at least 8 characters.');
    // Creating a login needs the service key, so this one step runs on the server (src/pages/api/admin/staff.ts).
    const res = await fetch('/api/admin/staff', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${await token()}` },
      body: JSON.stringify({ name: f.name.trim(), email: f.email.trim(), password: f.password, perms, scopes }),
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) return msg(out.error ?? why());
    location.hash = '#employees';
  }));
}

// ===== History (REQUIREMENTS §28) =====
const ENTITY: Row = { staff: 'employee', categories: 'category', offerings: 'service or product', offering_files: 'product file', work_posts: 'Our Work post', reviews: 'review', enquiries: 'enquiry', page_drafts: 'website draft', page_versions: 'website version',
  customers: 'customer', projects: 'project', offering_policies: 'service payment terms', subscriptions: 'subscription', dues: 'due',
  billing_tasks: 'billing task', app_settings: 'setting', privacy_requests: 'privacy request', retention: 'retention clean-up', email_queue: 'email', assignments: 'project team member', payments: 'customer payment', employee_payments: 'employee payment', expenses: 'expense' };
const VERB: Row = { insert: 'Added', update: 'Changed', delete: 'Deleted', erase: 'Carried out', done: 'Marked done:', retention: 'Ran' };
const short = (v: unknown) => { const t = typeof v === 'string' ? v : JSON.stringify(v); return t.length > 60 ? `${t.slice(0, 57)}…` : t; };
async function history() {
  const [{ data, error }, who] = await Promise.all([
    sb.from('audit_log').select('*').order('id', { ascending: false }).limit(200),
    staffNames(),
  ]);
  if (error) return msg(why(error.message));
  show(h('h2', null, 'History'), h('p', { class: 'muted' }, 'The latest 200 changes, newest first.'), scopeNote('history', 'Showing your own changes.'), empty(data, 'Nothing recorded yet.'),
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

// Offline notice: shown while the browser has no connection, so failed saves make sense.
const offline = q('[data-offline]');
const showOffline = () => { offline.hidden = navigator.onLine; };
addEventListener('online', showOffline); addEventListener('offline', showOffline); showOffline();

if (client) boot(); // without Supabase the page only shows a 'not connected' note
