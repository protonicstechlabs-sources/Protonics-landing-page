-- Admin v2 Slice 3 addendum (26 Oct): Leads work like a CRM. A lead page with a notes canvas and a dated call log,
-- leads added by hand, imported from CSV or Excel, or synced from a Google Sheet (DECISIONS D102–D104).
-- EXPAND ONLY (D93): safe to run while the current site is live; website enquiries keep every rule they had.
-- Run order: 0011 (done) → 0012 (this) → merge → 0013 (contract, after the deploy).
-- Rollback: supabase/rollbacks/0012_leads_crm_rollback.sql

-- ===== Where a lead came from =====
alter table enquiries add column source text not null default 'website' check (source in ('website', 'manual', 'import', 'sheet'));
alter table enquiries add column source_detail text check (length(source_detail) <= 200);   -- the file name, or the sheet and tab
alter table enquiries add column external_key text check (length(external_key) <= 300);     -- a sheet row's stable key: imported once
create unique index enquiries_external_key on enquiries (source, external_key) where external_key is not null;
create index enquiries_email on enquiries (lower(email));
-- Website enquiries keep their rules. Leads from Sai's own lists may have no meeting yet and only one way to reach them.
alter table enquiries alter column meeting_type drop not null;
alter table enquiries alter column email drop not null;
alter table enquiries alter column phone drop not null;
alter table enquiries drop constraint enquiries_check;
alter table enquiries add constraint enquiries_website_when
  check (source <> 'website' or preferred_at is not null or flexible_window is not null);
alter table enquiries add constraint enquiries_contact check (
  (source = 'website' and email is not null and phone is not null and meeting_type is not null)
  or (source <> 'website' and (email is not null or phone is not null)));

-- ===== Notes canvas: one free-writing page per lead, autosaved =====
-- Not in History: autosave writes every few seconds. The dated call log below is the record.
create table lead_canvas (
  enquiry_id uuid primary key references enquiries (id) on delete cascade,
  body text not null default '' check (length(body) <= 20000),
  updated_at timestamptz not null default now(),
  updated_by uuid default auth.uid() references staff (user_id) on delete set null
);
create index lead_canvas_updated_by on lead_canvas (updated_by);
alter table lead_canvas enable row level security;
create policy lead_canvas_read on lead_canvas for select using ((select has_perm('enquiries', 'view')));
create policy lead_canvas_add on lead_canvas for insert with check ((select has_perm('enquiries', 'edit')) and updated_by = (select auth.uid()));
create policy lead_canvas_edit on lead_canvas for update using ((select has_perm('enquiries', 'edit')))
  with check ((select has_perm('enquiries', 'edit')) and updated_by = (select auth.uid()));
revoke all on lead_canvas from anon;
revoke delete on lead_canvas from authenticated;

-- ===== Call log: dated entries "what they said / what I said" in the same append-only notes =====
alter table enquiry_notes add column kind text not null default 'note' check (kind in ('note', 'call', 'system'));
alter table enquiry_notes add column call_at timestamptz;
alter table enquiry_notes add column they_said text check (length(they_said) <= 2000);
alter table enquiry_notes add column i_said text check (length(i_said) <= 2000);
alter table enquiry_notes drop constraint enquiry_notes_body_check;
alter table enquiry_notes add constraint enquiry_notes_content check (
  (kind <> 'call' and length(btrim(body)) between 1 and 2000)
  or (kind = 'call' and length(body) <= 2000 and call_at is not null
      and (nullif(btrim(they_said), '') is not null or nullif(btrim(i_said), '') is not null)));
alter table enquiry_notes alter column body set default '';

-- ===== Adding leads: by hand, from a file, or from the Google Sheet =====
-- p_rows: [{ name, email, phone, business, notes, referral, key }], at most 2,000. Each row is checked again here:
-- a name, an email or phone in the right format, and not already a lead or a customer (same email, or the same
-- last 10 phone digits). With p_dry_run nothing is written: the answer says what would happen to each row.
-- Staff need enquiries:add. The Google Sheet sync runs as the server (no user), which anon can't call.
create function lead_phone_key(p text) returns text
language sql immutable as $$ select nullif(right(regexp_replace(coalesce(p, ''), '\D', '', 'g'), 10), '') $$;

create function add_leads(p_rows jsonb, p_source text, p_detail text, p_dry_run boolean default false) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r record; v_name text; v_email text; v_phone text; v_key text; v_reason text; v_id uuid;
  seen_email text[] := '{}'; seen_phone text[] := '{}'; out jsonb := '[]'; added int := 0;
begin
  if auth.uid() is not null and not has_perm('enquiries', 'add') then raise exception 'not_allowed'; end if;
  if p_source not in ('manual', 'import', 'sheet') then raise exception 'bad_source'; end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 2000 then raise exception 'too_many_rows'; end if;
  for r in select value as v, ordinality as n from jsonb_array_elements(p_rows) with ordinality loop
    v_name := nullif(btrim(r.v ->> 'name'), '');
    v_email := lower(nullif(btrim(r.v ->> 'email'), ''));
    v_phone := nullif(btrim(r.v ->> 'phone'), '');
    v_key := nullif(btrim(r.v ->> 'key'), '');
    v_reason := case
      when v_key is not null and exists (select 1 from enquiries e where e.source = p_source and e.external_key = v_key) then 'already_imported'
      when v_name is null then 'name_missing'
      when length(v_name) > 120 or length(coalesce(r.v ->> 'business', '')) > 160 or length(coalesce(r.v ->> 'notes', '')) > 20000
        or length(coalesce(r.v ->> 'referral', '')) > 200 then 'too_long'
      when v_email is null and v_phone is null then 'contact_missing'
      when v_email is not null and not (v_email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' and length(v_email) <= 254) then 'bad_email'
      when v_phone is not null and v_phone !~ '^[0-9+()\s-]{7,20}$' then 'bad_phone'
      when (v_email is not null and (v_email = any (seen_email)
              or exists (select 1 from enquiries e where lower(e.email) = v_email)
              or exists (select 1 from customers c where lower(c.email) = v_email)))
        or (lead_phone_key(v_phone) is not null and (lead_phone_key(v_phone) = any (seen_phone)
              or exists (select 1 from enquiries e where lead_phone_key(e.phone) = lead_phone_key(v_phone))
              or exists (select 1 from customers c where lead_phone_key(c.phone) = lead_phone_key(v_phone)))) then 'duplicate'
    end;
    if v_reason is null then
      seen_email := seen_email || coalesce(v_email, ''); seen_phone := seen_phone || coalesce(lead_phone_key(v_phone), '');
      if not p_dry_run then
        insert into enquiries (name, business, email, phone, referral, source, source_detail, external_key, status)
        values (v_name, nullif(btrim(r.v ->> 'business'), ''), v_email, v_phone, nullif(btrim(r.v ->> 'referral'), ''),
                p_source, left(p_detail, 200), v_key, 'new')
        returning id into v_id;
        if nullif(btrim(r.v ->> 'notes'), '') is not null then
          insert into lead_canvas (enquiry_id, body, updated_by) values (v_id, btrim(r.v ->> 'notes'), auth.uid());
        end if;
      end if;
      added := added + 1;
    end if;
    out := out || jsonb_build_object('row', r.n, 'status', case when v_reason is null then 'ok' else v_reason end);
  end loop;
  if not p_dry_run and added > 0 then
    insert into audit_log (action, entity, detail) values ('import', 'enquiries', jsonb_build_object('title',
      format('%s lead(s) added %s', added, case p_source when 'manual' then 'by hand' when 'import' then 'from the file ' || coalesce(p_detail, '')
        else 'from the Google Sheet ' || coalesce(p_detail, '') end), 'source', p_source, 'added', added));
  end if;
  return jsonb_build_object('added', added, 'rows', out);
end $$;
revoke execute on function add_leads(jsonb, text, text, boolean) from public, anon;
grant execute on function add_leads(jsonb, text, text, boolean) to authenticated, service_role;

-- ===== Google Sheet sync settings (D104): founders choose the sheet; the server writes the status =====
insert into app_settings (key, value) values
  ('lead_sheet', 'null'),          -- { sheet_id, tab, mapping: { name: "Header", … } }
  ('lead_sheet_status', 'null');   -- { last_sync_at, added, skipped, error }

-- ===== Reschedule notes are system entries in the log =====
create or replace function reschedule_enquiry(p_id uuid, p_type text, p_at timestamptz) returns void
language plpgsql security definer set search_path = public as $$
declare old record; label jsonb := '{"call": "Call", "online": "Online meeting", "in_person": "In person"}';
begin
  if not has_perm('enquiries', 'edit') then raise exception 'not_allowed'; end if;
  if p_type not in ('call', 'online', 'in_person') or p_at is null then raise exception 'bad_meeting'; end if;
  select meeting_type, preferred_at, flexible_window into old from enquiries where id = p_id and deleted_at is null;
  if not found then raise exception 'not_found'; end if;
  update enquiries set meeting_type = p_type, preferred_at = p_at, status = 'rescheduled' where id = p_id;
  insert into enquiry_notes (enquiry_id, author, kind, body) values (p_id, auth.uid(), 'system', format('Rescheduled from %s, %s to %s, %s.',
    label ->> old.meeting_type, coalesce(ist_label(old.preferred_at), old.flexible_window, 'no time'), label ->> p_type, ist_label(p_at)));
end $$;

-- ===== Daily reports count website enquiries only; added and imported leads are not new enquiries =====
create or replace function report_data(p_day date) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  s timestamptz := p_day::timestamp at time zone 'Asia/Kolkata';
  e timestamptz := (p_day + 1)::timestamp at time zone 'Asia/Kolkata';
  ws timestamptz := (p_day - 6)::timestamp at time zone 'Asia/Kolkata';
  day jsonb; week jsonb;
begin
  -- The server (no user) or a founder; nobody else sees company-wide figures here.
  if auth.uid() is not null and not is_founder() then raise exception 'not_allowed'; end if;

  select jsonb_build_object(
    'enquiries', (select count(*) from enquiries where source = 'website' and created_at >= s and created_at < e),
    'urgent', (select count(*) from enquiries where source = 'website' and urgent and created_at >= s and created_at < e),
    'reviews_new', (select count(*) from reviews where created_at >= s and created_at < e),
    'reviews_approved', (select count(*) from reviews where status = 'approved' and moderated_at >= s and moderated_at < e),
    'reviews_pending', (select count(*) from reviews where status = 'pending'),
    'waitlist', (select count(*) from events where kind = 'waitlist' and at >= s and at < e),
    'downloads', (select count(*) from events where kind = 'download' and at >= s and at < e),
    'visits', (select count(*) from events where kind = 'visit' and at >= s and at < e),
    'visitors', (select count(distinct visitor) from events where kind = 'visit' and at >= s and at < e),
    'received', (select coalesce(sum(amount), 0) from payments where kind = 'payment' and paid_on = p_day),
    'refunded', (select coalesce(sum(amount), 0) from payments where kind = 'refund' and paid_on = p_day),
    'expenses', (select coalesce(sum(amount), 0) from expenses where spent_on = p_day),
    'started', (select count(*) from projects where started_on = p_day),
    'delivered', (select count(*) from projects where delivered_on = p_day),
    'completed', (select count(*) from projects where completed_on = p_day),
    'overdue_new', (select count(*) from dues where overdue_at >= s and overdue_at < e),
    'tasks_open', (select count(*) from billing_tasks where status = 'pending'),
    'changes', coalesce((
      select jsonb_agg(jsonb_build_object('name', who, 'count', n, 'areas', areas) order by n desc, who)
      from (select coalesce(st.name, 'System') as who, count(*) as n, array_agg(distinct a.entity order by a.entity) as areas
            from audit_log a left join staff st on st.user_id = a.actor
            where a.at >= s and a.at < e group by 1) x), '[]')
  ) into day;

  select jsonb_build_object(
    'enquiries', (select count(*) from enquiries where source = 'website' and created_at >= ws and created_at < e),
    'received', (select coalesce(sum(case kind when 'refund' then -amount else amount end), 0) from payments where paid_on between p_day - 6 and p_day),
    'expenses', (select coalesce(sum(amount), 0) from expenses where spent_on between p_day - 6 and p_day),
    'visits', (select count(*) from events where kind = 'visit' and at >= ws and at < e),
    'visitors', (select count(distinct visitor) from events where kind = 'visit' and at >= ws and at < e),
    'top_service', (select jsonb_build_object('name', o.name, 'views', count(*)) from events ev join offerings o on o.id = ev.offering_id
                    where ev.kind = 'view' and o.kind = 'service' and ev.at >= ws and ev.at < e group by o.name order by count(*) desc, o.name limit 1),
    'reviews_approved', (select count(*) from reviews where status = 'approved' and moderated_at >= ws and moderated_at < e),
    'unpaid_dues', (select count(*) from dues where paid_on is null and due_on <= p_day),
    'unpaid_amount', (select coalesce(sum(amount), 0) from dues where paid_on is null and due_on <= p_day),
    'new_customers', (select count(*) from customers where created_at >= ws and created_at < e)
  ) into week;

  return jsonb_build_object('day', p_day, 'today', day, 'week', week);
end $$;

create or replace function report_limited(p_day date, p_user uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  s timestamptz := p_day::timestamp at time zone 'Asia/Kolkata';
  e timestamptz := (p_day + 1)::timestamp at time zone 'Asia/Kolkata';
  perms text[] := (select st.perms from staff st where st.user_id = p_user);
begin
  return jsonb_build_object(
    'day', p_day,
    'projects', coalesce((
      select jsonb_agg(jsonb_build_object('title', p.title, 'status', p.status,
        'changes', (select count(*) from audit_log a where a.entity = 'projects' and a.entity_id = p.id::text and a.at >= s and a.at < e))
        order by p.title)
      from projects p join assignments asg on asg.project_id = p.id
      where asg.staff_id = p_user and p.status not in ('completed', 'cancelled', 'rejected', 'successful', 'refund_requested')), '[]'),
    'enquiries', case when 'enquiries:view' = any (perms) then (select count(*) from enquiries where source = 'website' and created_at >= s and created_at < e) end,
    'reviews_pending', case when 'reviews:view' = any (perms) then (select count(*) from reviews where status = 'pending') end,
    'waitlist', case when 'catalog:view' = any (perms) then (select count(*) from events where kind = 'waitlist' and at >= s and at < e) end
  );
end $$;
