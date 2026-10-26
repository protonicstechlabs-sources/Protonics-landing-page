-- Admin v2 Slice 3: enquiry notes and extra meetings, reschedule, delete as spam (soft, 30 days), project setup
-- fields, enquiry → customer → project in one step, project statuses that set their own dates, and the client portal
-- (spec FR-301–306; DECISIONS D93, D95, D96).
-- EXPAND ONLY (D93): safe to run while the current site is live. Old project statuses keep working; the new ones are
-- allowed alongside. The remap and the unique customer email come later, in 0012 (run only after this slice is live).
-- Rollback: supabase/rollbacks/0011_enquiry_admin_rollback.sql

-- ===== Enquiries: new statuses, soft delete =====
alter table enquiries drop constraint enquiries_status_check;
alter table enquiries add constraint enquiries_status_check
  check (status in ('new', 'reviewing', 'contacted', 'rescheduled', 'another_meeting', 'closed', 'converted'));
alter table enquiries add column deleted_at timestamptz;
alter table enquiries add column deleted_by uuid references staff (user_id) on delete set null;
alter table enquiries add column deleted_reason text check (length(deleted_reason) <= 500);
create index enquiries_deleted_by on enquiries (deleted_by);
-- Staff change only the status directly; everything else goes through the functions below, which check the rules.
revoke update on enquiries from authenticated;
grant update (status) on enquiries to authenticated;

-- ===== Notes: timestamped, with the author; append-only =====
create table enquiry_notes (
  id uuid primary key default gen_random_uuid(),
  enquiry_id uuid not null references enquiries (id) on delete cascade,
  author uuid default auth.uid() references staff (user_id) on delete set null,
  body text not null check (length(btrim(body)) between 1 and 2000),
  created_at timestamptz not null default now()
);
create index enquiry_notes_enquiry on enquiry_notes (enquiry_id);
create index enquiry_notes_author on enquiry_notes (author);
alter table enquiry_notes enable row level security;
create policy enq_notes_read on enquiry_notes for select using ((select has_perm('enquiries', 'view')));
create policy enq_notes_add on enquiry_notes for insert
  with check ((select has_perm('enquiries', 'edit')) and author = (select auth.uid()));
revoke all on enquiry_notes from anon;
revoke update, delete on enquiry_notes from authenticated;

-- ===== Extra meetings ("One more meet") =====
create table enquiry_meetings (
  id uuid primary key default gen_random_uuid(),
  enquiry_id uuid not null references enquiries (id) on delete cascade,
  type text not null check (type in ('call', 'online', 'in_person')),
  at timestamptz not null,
  created_by uuid default auth.uid() references staff (user_id) on delete set null,
  created_at timestamptz not null default now()
);
create index enquiry_meetings_enquiry on enquiry_meetings (enquiry_id);
create index enquiry_meetings_created_by on enquiry_meetings (created_by);
alter table enquiry_meetings enable row level security;
create policy enq_meet_read on enquiry_meetings for select using ((select has_perm('enquiries', 'view')));
create policy enq_meet_add on enquiry_meetings for insert
  with check ((select has_perm('enquiries', 'edit')) and created_by = (select auth.uid()));
create policy enq_meet_del on enquiry_meetings for delete using ((select has_perm('enquiries', 'edit')));
revoke all on enquiry_meetings from anon;
revoke update on enquiry_meetings from authenticated;

create trigger audit_enquiry_notes after insert on enquiry_notes for each row execute function audit();
create trigger audit_enquiry_meetings after insert or delete on enquiry_meetings for each row execute function audit();

-- "Sun 25 Oct, 10:00 PM IST": how the admin shows a time in notes.
create function ist_label(t timestamptz) returns text
language sql immutable as $$ select to_char(t at time zone 'Asia/Kolkata', 'Dy DD Mon, HH12:MI AM') || ' IST' $$;

-- Reschedule: new type and time; the old ones are kept in a note (FR-302).
create function reschedule_enquiry(p_id uuid, p_type text, p_at timestamptz) returns void
language plpgsql security definer set search_path = public as $$
declare old record; label jsonb := '{"call": "Call", "online": "Online meeting", "in_person": "In person"}';
begin
  if not has_perm('enquiries', 'edit') then raise exception 'not_allowed'; end if;
  if p_type not in ('call', 'online', 'in_person') or p_at is null then raise exception 'bad_meeting'; end if;
  select meeting_type, preferred_at, flexible_window into old from enquiries where id = p_id and deleted_at is null;
  if not found then raise exception 'not_found'; end if;
  update enquiries set meeting_type = p_type, preferred_at = p_at, status = 'rescheduled' where id = p_id;
  insert into enquiry_notes (enquiry_id, author, body) values (p_id, auth.uid(), format('Rescheduled from %s, %s to %s, %s.',
    label ->> old.meeting_type, coalesce(ist_label(old.preferred_at), old.flexible_window, 'no time'), label ->> p_type, ist_label(p_at)));
end $$;

-- Delete as spam or scam: hidden, kept in History, restorable for 30 days, then erased by the retention step (D96).
create function delete_enquiry(p_id uuid, p_reason text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not has_perm('enquiries', 'delete') then raise exception 'not_allowed'; end if;
  if nullif(btrim(p_reason), '') is null then raise exception 'reason_required'; end if;
  if exists (select 1 from projects where enquiry_id = p_id) then raise exception 'converted'; end if;
  update enquiries set deleted_at = now(), deleted_by = auth.uid(), deleted_reason = left(btrim(p_reason), 500)
  where id = p_id and deleted_at is null;
  if not found then raise exception 'not_found'; end if;
end $$;

create function restore_enquiry(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not has_perm('enquiries', 'delete') then raise exception 'not_allowed'; end if;
  update enquiries set deleted_at = null, deleted_by = null, deleted_reason = null
  where id = p_id and deleted_at > now() - interval '30 days';
  if not found then raise exception 'not_found'; end if;
end $$;

-- ===== Projects: setup fields and the new statuses (old ones still allowed until 0012) =====
alter table projects add column enquiry_id uuid unique references enquiries (id) on delete set null;
alter table projects add column description text check (length(description) <= 4000);
alter table projects add column requirements text check (length(requirements) <= 4000);
alter table projects add column quoted_price bigint check (quoted_price >= 0);              -- paise
alter table projects add column discount_pct numeric(5, 2) not null default 0 check (discount_pct between 0 and 100);
alter table projects add column target_on date;
alter table projects add column deliverables text[] not null default '{}';
alter table projects add column code_owner text not null default 'client' check (code_owner in ('client', 'protonics', 'shared'));
alter table projects add column approval_contact jsonb check (approval_contact is null or jsonb_typeof(approval_contact) = 'object');
alter table projects add column extra jsonb not null default '{}' check (jsonb_typeof(extra) = 'object');  -- GST no., invoice name, …
alter table projects add column legacy_status text;   -- the pre-0012 status, so the remap can be undone exactly
-- The final amount the money maths uses (agreed_price) always equals quoted − quoted × discount%, to the paisa.
alter table projects add constraint projects_final_price
  check (quoted_price is null or agreed_price = quoted_price - round(quoted_price * discount_pct / 100));
alter table projects drop constraint projects_status_check;
alter table projects add constraint projects_status_check check (status in (
  'proposal', 'approved', 'design_approved', 'trial', 'successful', 'refund_requested',   -- new (D95)
  'active', 'delivered', 'completed', 'rejected', 'cancelled'));                          -- old, removed by 0012

-- Status sets the dates that the payment schedule reads (D95): approved → 20% due, design approved → 30%,
-- Delivered (saved as 'trial') starts the trial; the 50% falls due after it.
create function project_status_dates() returns trigger
language plpgsql as $$
declare today date := (now() at time zone 'Asia/Kolkata')::date;
begin
  if tg_op = 'UPDATE' and new.status is not distinct from old.status then return new; end if;
  if new.status in ('approved', 'design_approved', 'trial', 'successful') then new.started_on := coalesce(new.started_on, today); end if;
  if new.status in ('design_approved', 'trial', 'successful') then new.design_approved_on := coalesce(new.design_approved_on, today); end if;
  if new.status in ('trial', 'successful') then new.delivered_on := coalesce(new.delivered_on, today); end if;
  if new.status = 'successful' then new.completed_on := coalesce(new.completed_on, today); end if;
  if new.status = 'refund_requested' then new.rejected_on := coalesce(new.rejected_on, today); end if;
  return new;
end $$;
create trigger projects_status_dates before insert or update of status on projects for each row execute function project_status_dates();

alter table assignments add column is_lead boolean not null default false;
create unique index assignments_one_lead on assignments (project_id) where is_lead;   -- one lead per project
create index assignments_staff on assignments (staff_id);

alter table subscriptions add column project_id uuid references projects (id) on delete set null;
create index subscriptions_project on subscriptions (project_id);

create index customers_email on customers (lower(email));   -- made unique by 0012 once duplicates are merged

-- ===== Start project: enquiry → customer → project in one transaction (FR-304) =====
-- p: { enquiry_id, match: "existing" | "new" | "different_person", customer_id (for existing), title, description,
--      requirements, offering_ids[], started_on, target_on, quoted_price (paise), discount_pct, terms, revision_limit,
--      support_months, code_owner, deliverables[], approval_contact {name, phone}, extra {}, notes,
--      team [{ staff_id, fee (paise), lead }] }
-- "different_person": the enquiry's email belongs to an existing client but Sai says it's someone else, so the new
-- customer is saved without that email and can't see the client's projects (FR-304, doubt review).
create function convert_enquiry(p jsonb) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  e enquiries; v_customer uuid; v_project uuid;
  v_quoted bigint := nullif(p ->> 'quoted_price', '')::bigint;
  v_discount numeric := coalesce(nullif(p ->> 'discount_pct', '')::numeric, 0);
  t jsonb;
begin
  if not (has_perm('finance', 'add') and has_perm('enquiries', 'edit')) then raise exception 'not_allowed'; end if;
  select * into e from enquiries where id = (p ->> 'enquiry_id')::uuid and deleted_at is null;
  if not found then raise exception 'not_found'; end if;
  select id into v_project from projects where enquiry_id = e.id;
  if found then return v_project; end if;   -- already converted: nothing is created twice

  case p ->> 'match'
    when 'existing' then
      select id into v_customer from customers where id = (p ->> 'customer_id')::uuid;
      if not found then raise exception 'customer_not_found'; end if;
    when 'new', 'different_person' then
      if p ->> 'match' = 'new' and exists (select 1 from customers c where lower(c.email) = lower(e.email)) then
        raise exception 'customer_exists';   -- the form must ask "same client?" first
      end if;
      insert into customers (name, business, email, phone, enquiry_id, notes)
      values (e.name, e.business, case when p ->> 'match' = 'new' then lower(e.email) end, e.phone, e.id,
              case when p ->> 'match' = 'different_person'
                then 'Enquiry email matched an existing client, but this is a different person, so the email is not linked.' end)
      returning id into v_customer;
    else raise exception 'match_required';
  end case;

  insert into projects (customer_id, enquiry_id, title, description, requirements, offering_ids, started_on, target_on,
                        quoted_price, discount_pct, agreed_price, terms, revision_limit, support_months, code_owner,
                        deliverables, approval_contact, extra, notes, status)
  values (v_customer, e.id, p ->> 'title', nullif(p ->> 'description', ''), nullif(p ->> 'requirements', ''),
          coalesce((select array_agg(x::uuid) from jsonb_array_elements_text(p -> 'offering_ids') x), '{}'),
          nullif(p ->> 'started_on', '')::date, nullif(p ->> 'target_on', '')::date,
          v_quoted, v_discount, case when v_quoted is null then null else v_quoted - round(v_quoted * v_discount / 100) end,
          coalesce(p -> 'terms', '{"trial": true, "trialDays": 14, "balanceDays": 5}'),
          nullif(p ->> 'revision_limit', '')::int, nullif(p ->> 'support_months', '')::int, coalesce(nullif(p ->> 'code_owner', ''), 'client'),
          coalesce((select array_agg(btrim(x)) from jsonb_array_elements_text(p -> 'deliverables') x where btrim(x) <> ''), '{}'),
          case when jsonb_typeof(p -> 'approval_contact') = 'object' then p -> 'approval_contact' end,
          case when jsonb_typeof(p -> 'extra') = 'object' then p -> 'extra' else '{}' end,
          nullif(p ->> 'notes', ''), 'proposal')
  returning id into v_project;

  for t in select * from jsonb_array_elements(coalesce(p -> 'team', '[]')) loop
    insert into assignments (project_id, staff_id, fee, is_lead)
    values (v_project, (t ->> 'staff_id')::uuid, coalesce(nullif(t ->> 'fee', '')::bigint, 0), coalesce((t ->> 'lead')::boolean, false));
  end loop;

  update enquiries set status = 'converted' where id = e.id;
  return v_project;
end $$;

-- ===== Client portal (FR-306, D96): a signed-in client's own projects, read-only, safe fields only =====
-- Clients never read the tables themselves. Matched by their verified sign-in email; needs a finished
-- password + code (or Google) sign-in and recorded consent (customer_ready, D7, D70).
-- Never returned: internal notes, team and fees, extra (GST etc.), the approval contact, other customers.
create function client_projects() returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', p.id, 'title', p.title, 'status', p.status, 'description', p.description, 'requirements', p.requirements,
      'deliverables', p.deliverables, 'started_on', p.started_on, 'target_on', p.target_on,
      'design_approved_on', p.design_approved_on, 'delivered_on', p.delivered_on, 'completed_on', p.completed_on,
      'terms', p.terms, 'quoted_price', p.quoted_price, 'discount_pct', p.discount_pct, 'agreed_price', p.agreed_price,
      'payments', (select coalesce(jsonb_agg(jsonb_build_object('kind', x.kind, 'amount', x.amount, 'method', x.method, 'paid_on', x.paid_on)
                     order by x.paid_on), '[]') from payments x where x.project_id = p.id))
      order by p.created_at desc), '[]')
  from projects p join customers c on c.id = p.customer_id
  where customer_ready()
    and c.email is not null
    and lower(c.email) = (select lower(u.email) from auth.users u where u.id = auth.uid() and u.email_confirmed_at is not null)
$$;

revoke execute on function reschedule_enquiry(uuid, text, timestamptz), delete_enquiry(uuid, text), restore_enquiry(uuid),
  convert_enquiry(jsonb), client_projects() from public, anon;
grant execute on function reschedule_enquiry(uuid, text, timestamptz), delete_enquiry(uuid, text), restore_enquiry(uuid),
  convert_enquiry(jsonb), client_projects() to authenticated;

-- ===== Reports and review requests accept the new statuses too (old ones until 0012) =====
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
    'enquiries', case when 'enquiries:view' = any (perms) then (select count(*) from enquiries where created_at >= s and created_at < e) end,
    'reviews_pending', case when 'reviews:view' = any (perms) then (select count(*) from reviews where status = 'pending') end,
    'waitlist', case when 'catalog:view' = any (perms) then (select count(*) from events where kind = 'waitlist' and at >= s and at < e) end
  );
end $$;

create or replace function queue_review_requests(p_today date default (now() at time zone 'Asia/Kolkata')::date) returns int
language plpgsql security definer set search_path = public as $$
declare r record; n int := 0; site text := setting_text('site_url');
begin
  p_today := coalesce(p_today, (now() at time zone 'Asia/Kolkata')::date);
  for r in
    update projects p set review_requested_at = now()
    from customers c
    where c.id = p.customer_id and c.email is not null and p.review_requested_at is null
      and p.status in ('delivered', 'completed', 'trial', 'successful') and p.delivered_on is not null
      and (p.delivered_on + interval '1 month')::date <= p_today
      and (p.delivered_on + interval '1 month')::date > p_today - 14    -- don't send very late requests
      and not exists (select 1 from payments x where x.project_id = p.id and x.kind = 'refund')
    returning p.title, c.name, c.email
  loop
    perform queue_email(r.email, 'How did we do? ' || r.title,
      format(E'Hi %s,\n\nIt has been a month since we delivered %s. If you have a minute, we would be grateful for a short review:\n\n%s/reviews\n\nThank you.\n\nProtonics Tech Labs', r.name, r.title, site),
      'review_request');
    n := n + 1;
  end loop;
  return n;
end $$;

-- ===== Retention: projects now link enquiries too, and spam is erased 30 days after deletion (D96) =====
create or replace function retention_tick(p_live boolean default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  live boolean := coalesce(p_live, setting_text('retention_live') = 'true', false);
  site text := setting_text('site_url');
  enq uuid[]; idle uuid[]; erase uuid[]; n_wait int; n_notify int; n_clients int; n_log int; n_logins int; r record; v_email bigint; res jsonb;
begin
  -- 1. Enquiries that didn't become client work: 12 months after the last contact (their last change in History),
  --    or 30 days after being deleted as spam (D96). Client work is linked through a customer or a project (0011).
  select coalesce(array_agg(e.id), '{}') into enq from enquiries e
  where not exists (select 1 from customers c where c.enquiry_id = e.id)
    and not exists (select 1 from projects p where p.enquiry_id = e.id)
    and (greatest(e.created_at, (select max(a.at) from audit_log a where a.entity = 'enquiries' and a.entity_id = e.id::text))
           < now() - interval '12 months'
         or e.deleted_at < now() - interval '30 days');

  -- 2. Waitlist records: kept until the product is released and the person has been told.
  select count(*) into n_wait from waitlist where notified_at is not null;

  -- 3. Accounts: 3 years after the last sign-in (or sign-up, if they never signed in). Never staff logins.
  select coalesce(array_agg(u.id), '{}') into idle from auth.users u
  where coalesce(u.last_sign_in_at, u.created_at) < now() - interval '3 years'
    and not exists (select 1 from staff s where s.user_id = u.id);
  -- A notice counts while its email is queued or sent; an expired or failed one is sent again.
  select count(*) into n_notify from unnest(idle) i where not exists (
    select 1 from retention_notices n join email_queue q on q.id = n.email_id where n.user_id = i and q.status in ('queued', 'sent'));
  select coalesce(array_agg(n.user_id), '{}') into erase from retention_notices n join email_queue q on q.id = n.email_id
  where n.user_id = any (idle) and q.sent_at <= now() - interval '48 hours';

  -- 4. Client records (customers, projects, payments, refunds) are kept at least 8 years. Counted, never deleted here.
  select count(*) into n_clients from customers c
  where greatest(c.created_at,
          (select max(p.created_at) from projects p where p.customer_id = c.id),
          (select max(x.paid_on)::timestamptz from payments x join projects p on p.id = x.project_id where p.customer_id = c.id))
        < now() - interval '8 years';

  -- 5. Security records: the API request log and sign-in sessions, kept 180 days, then deleted.
  select count(*) into n_log from security_log where at < now() - interval '180 days';
  select count(*) into n_logins from logins where at < now() - interval '180 days';

  res := jsonb_build_object('live', live, 'enquiries_deleted', cardinality(enq), 'waitlist_records_deleted', n_wait,
    'accounts_inactive_3_years', cardinality(idle), 'account_notices_sent', n_notify, 'accounts_deleted', cardinality(erase),
    'client_records_past_8_years_kept', n_clients, 'security_records_deleted', n_log + n_logins);
  if not live then return res; end if;

  perform set_config('app.erasing', 'on', true);   -- History keeps no copy of what is deleted (audit())
  delete from enquiries where id = any (enq);
  update audit_log set detail = null where entity = 'enquiries' and entity_id = any (enq::text[]);
  delete from waitlist where notified_at is not null;
  delete from auth.users where id = any (erase);   -- their sessions, logins and remaining waitlists go with it
  perform set_config('app.erasing', '', true);
  delete from retention_notices n where not (n.user_id = any (idle)) or n.user_id = any (erase)   -- erased, or active again
    or not exists (select 1 from email_queue q where q.id = n.email_id and q.status in ('queued', 'sent'));
  delete from security_log where at < now() - interval '180 days';
  delete from logins where at < now() - interval '180 days';

  for r in select u.id, u.email from auth.users u
           where u.id = any (idle) and u.email is not null and not exists (select 1 from retention_notices n where n.user_id = u.id) loop
    insert into email_queue (to_email, subject, body, kind) values (r.email, 'Your Protonics account will be deleted',
      format(E'Hi,\n\nYou have not signed in to your Protonics Tech Labs account for 3 years. As our Privacy Policy says, we delete accounts after 3 years without activity.\n\nYour account and its waitlists will be deleted in 2 days or more. To keep your account, sign in before then:\n\n%s/login\n\nProtonics Tech Labs', site),
      'privacy') returning id into v_email;
    insert into retention_notices (user_id, email_id) values (r.id, v_email);
  end loop;

  if cardinality(enq) + n_wait + n_notify + cardinality(erase) + n_log + n_logins > 0 then
    insert into audit_log (action, entity, detail) values ('retention', 'retention', res || jsonb_build_object('title',
      format('%s enquiries deleted, %s released waitlist records deleted, %s account notices sent, %s accounts deleted, %s security records deleted',
        cardinality(enq), n_wait, n_notify, cardinality(erase), n_log + n_logins)));
  end if;
  return res;
end $$;
