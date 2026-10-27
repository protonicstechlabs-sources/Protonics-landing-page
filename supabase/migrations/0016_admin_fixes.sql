-- Admin fixes (27 Oct, Sai). Every box in the employee grid has a meaning the database checks; Whose on Money and
-- History; Enable/Disable for services and products; client portal access on or off; phone numbers in E.164 form;
-- service payment terms (Resources in advance, 5% at design approval, the balance after the trial).
-- Safe to run before the merge: nobody loses a right, and the old admin keeps saving.
-- (DECISIONS D112–D116.) Rollback: supabase/rollbacks/0016_admin_fixes_rollback.sql

-- ===== Every box is real (D114). Analytics and History are view-only areas. =====
create or replace function valid_perms() returns text[] language sql immutable as $$
  select array(select a || ':' || x from unnest(array['enquiries', 'projects', 'clients', 'reviews', 'catalog', 'work', 'editor', 'finance', 'employees']) a,
               unnest(array['view', 'add', 'edit', 'delete', 'approve', 'manage']) x)
    || '{analytics:view,history:view}'::text[]
$$;
-- Rights that used to sit under another box stay with the same people.
update staff set perms = array(select distinct x from unnest(perms
    || case when 'employees:edit' = any (perms) then '{employees:manage}'::text[] else '{}' end
    || case when 'enquiries:edit' = any (perms) then '{enquiries:manage}'::text[] else '{}' end
    || case when 'enquiries:edit' = any (perms) and 'projects:add' = any (perms) then '{enquiries:approve}'::text[] else '{}' end
    || case when 'projects:edit' = any (perms) then '{projects:approve}'::text[] else '{}' end
    || case when 'clients:edit' = any (perms) then '{clients:approve}'::text[] else '{}' end
    || case when 'work:edit' = any (perms) then '{work:manage}'::text[] else '{}' end
    || case when 'editor:edit' = any (perms) then '{editor:add,editor:delete}'::text[] else '{}' end) x);

-- Approve on Catalog, Our Work or Website lets an employee publish (D114; replaces "employees never publish").
create or replace function has_perm(area text, action text) returns boolean
language sql stable security definer set search_path = public as $$
  select staff_session() and exists (
    select 1 from staff s
    where s.user_id = auth.uid() and s.active and s.deleted_at is null and (
      s.role = 'founder'
      or (s.role = 'cofounder' and not (area = 'catalog' and action = 'delete'))
      or (s.role = 'employee' and (area || ':' || case action when 'publish' then 'approve' else action end) = any (s.perms))
    )
  )
$$;

-- Which box a changed column needs. Arguments: the box for any changed column, then column / box pairs
-- ('-' = no check beyond row-level security). Each table's "<table>_guard" trigger sorts before its other
-- triggers, so it sees only what the person changed, not dates or stamps filled in after it.
create function guard_columns() returns trigger
language plpgsql security definer set search_path = public as $$
declare o jsonb := to_jsonb(old); n jsonb := to_jsonb(new); k text; need text; i int;
begin
  if auth.uid() is null then return new; end if;   -- the server and scheduled jobs
  for k in select key from jsonb_each(n) where n -> key is distinct from o -> key loop
    need := tg_argv[0];
    for i in 1 .. tg_nargs - 1 by 2 loop
      if tg_argv[i] = k then need := tg_argv[i + 1]; end if;
    end loop;
    if need <> '-' and not has_perm(split_part(need, ':', 1), split_part(need, ':', 2)) then raise exception 'not_allowed'; end if;
  end loop;
  return new;
end $$;

-- Leads: Manage assigns, Delete deletes and restores, Approve starts a project (convert_enquiry below).
create trigger enquiries_guard before update on enquiries for each row execute function guard_columns('enquiries:edit',
  'assigned_to', 'enquiries:manage', 'deleted_at', 'enquiries:delete', 'deleted_by', 'enquiries:delete', 'deleted_reason', 'enquiries:delete');
drop policy enq_edit on enquiries;
create policy enq_edit on enquiries for update
  using ((select has_perm('enquiries', 'edit')) or (select has_perm('enquiries', 'manage')))
  with check ((select has_perm('enquiries', 'edit')) or (select has_perm('enquiries', 'manage')));

-- Projects: Approve changes the stage; Manage chooses the team (without fees); terms need Money Manage.
create trigger projects_guard before update on projects for each row execute function guard_columns('projects:edit',
  'status', 'projects:approve', 'terms', 'finance:manage');
drop policy projects_edit on projects;
create policy projects_edit on projects for update
  using (sees_project(id, 'edit') or sees_project(id, 'approve')) with check (sees_project(id, 'edit') or sees_project(id, 'approve'));
create policy assignments_team_add on assignments for insert with check (sees_project(project_id, 'manage') and fee = 0);
create policy assignments_team_edit on assignments for update using (sees_project(project_id, 'manage')) with check (sees_project(project_id, 'manage'));
create policy assignments_team_del on assignments for delete using (sees_project(project_id, 'manage') and fee = 0);
create trigger assignments_guard before update on assignments for each row execute function guard_columns('-', 'fee', 'finance:edit');

-- Clients: Approve sets the Late payer label; Manage turns their portal access on or off.
alter table customers add column portal_off boolean not null default false;
create trigger customers_guard before update on customers for each row execute function guard_columns('clients:edit',
  'late_flag', 'clients:approve', 'portal_off', 'clients:manage');
drop policy customers_edit on customers;
create policy customers_edit on customers for update
  using (sees_client(id, 'edit') or sees_client(id, 'approve') or sees_client(id, 'manage'))
  with check (sees_client(id, 'edit') or sees_client(id, 'approve') or sees_client(id, 'manage'));

-- Reviews: Add (received offline), Edit (fix the text), Approve, Manage (feature on the homepage).
alter table reviews add column featured boolean not null default false;
create or replace view public_reviews as
  select id, name, rating, body, label, work_post_id, offering_id, created_at, featured from reviews where status = 'approved';
create trigger reviews_guard before update on reviews for each row execute function guard_columns('reviews:edit',
  'status', 'reviews:approve', 'label', 'reviews:approve', 'featured', 'reviews:manage');
drop policy rev_moderate on reviews;
create policy rev_moderate on reviews for update
  using (has_perm('reviews', 'approve') or has_perm('reviews', 'edit') or has_perm('reviews', 'manage'))
  with check (has_perm('reviews', 'approve') or has_perm('reviews', 'edit') or has_perm('reviews', 'manage'));
create policy rev_add on reviews for insert with check (has_perm('reviews', 'add')
  and (status = 'pending' or has_perm('reviews', 'approve')) and (not featured or has_perm('reviews', 'manage')));

-- Catalog: Approve publishes (has_perm above); Manage enables or disables an item. Disabled = hidden from the site.
alter table offerings add column enabled boolean not null default true;
create trigger offerings_guard before update on offerings for each row execute function guard_columns('catalog:edit', 'enabled', 'catalog:manage');
drop policy off_read on offerings;
create policy off_read on offerings for select using ((is_live(publish_at) and enabled) or (select has_perm('catalog', 'view')));
drop policy off_edit on offerings;
create policy off_edit on offerings for update
  using (has_perm('catalog', 'edit') or has_perm('catalog', 'manage')) with check (has_perm('catalog', 'edit') or has_perm('catalog', 'manage'));
-- The enquiry form can't ask about a disabled service.
create function enquiry_offerings_enabled() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from offerings o where o.id = any (new.offering_ids) and not o.enabled) then raise exception 'unknown_offering'; end if;
  return new;
end $$;
create trigger enquiries_offerings before insert on enquiries for each row execute function enquiry_offerings_enabled();

-- Our Work: Approve publishes; Manage features a post on the homepage.
create trigger work_posts_guard before update on work_posts for each row execute function guard_columns('work:edit', 'featured', 'work:manage');
drop policy work_edit on work_posts;
create policy work_edit on work_posts for update
  using (has_perm('work', 'edit') or has_perm('work', 'manage')) with check (has_perm('work', 'edit') or has_perm('work', 'manage'));

-- Website: Add and Delete add or remove sections in the draft; Approve publishes; Manage restores an older version.
create function guard_sections() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then return new; end if;
  if exists (select 1 from jsonb_array_elements(new.sections) x
             where not exists (select 1 from jsonb_array_elements(old.sections) y where y ->> 'id' = x ->> 'id'))
     and not has_perm('editor', 'add') then raise exception 'not_allowed'; end if;
  if exists (select 1 from jsonb_array_elements(old.sections) y
             where not exists (select 1 from jsonb_array_elements(new.sections) x where x ->> 'id' = y ->> 'id'))
     and not has_perm('editor', 'delete') then raise exception 'not_allowed'; end if;
  return new;
end $$;
create trigger page_drafts_sections before update on page_drafts for each row execute function guard_sections();
drop policy versions_publish on page_versions;
create policy versions_publish on page_versions for insert
  with check (has_perm('editor', case when restored_from is null then 'publish' else 'manage' end));

-- Money: Approve confirms billing tasks (0015); Manage changes payment terms (was founders only).
drop policy policies_add on offering_policies; drop policy policies_edit on offering_policies; drop policy policies_del on offering_policies;
create policy policies_add on offering_policies for insert with check (has_perm('finance', 'manage'));
create policy policies_edit on offering_policies for update using (has_perm('finance', 'manage')) with check (has_perm('finance', 'manage'));
create policy policies_del on offering_policies for delete using (has_perm('finance', 'manage'));

-- Employees: Edit (name, active), Delete, Manage (permissions and Whose), Approve (daily report emails).
create or replace function guard_former_staff() returns trigger
language plpgsql as $$
declare k text;
begin
  if old.deleted_at is not null then raise exception 'former_employee'; end if;   -- a deleted employee stays deleted
  if new.deleted_at is not null then new.active := false; end if;
  if auth.uid() is null then return new; end if;
  for k in select key from jsonb_each(to_jsonb(new)) where to_jsonb(new) -> key is distinct from to_jsonb(old) -> key loop
    if not has_perm('employees', case when new.deleted_at is not null then 'delete' when k in ('perms', 'scopes') then 'manage'
                                      when k = 'report' then 'approve' else 'edit' end) then
      raise exception 'not_allowed';
    end if;
  end loop;
  return new;
end $$;
-- A new employee gets more than the standard starting rights (reviews: view, approve) or a report only if the
-- person adding them may give those.
create or replace function guard_report() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or tg_op <> 'INSERT' then return new; end if;   -- changes: guard_former_staff
  if (new.report <> 'off' and not has_perm('employees', 'approve'))
     or ((not new.perms <@ '{reviews:view,reviews:approve}' or exists (select 1 from jsonb_each_text(new.scopes) where value <> 'all')) and not has_perm('employees', 'manage')) then
    raise exception 'not_allowed';
  end if;
  return new;
end $$;
drop policy staff_edit on staff;
create policy staff_edit on staff for update
  using ((has_perm('employees', 'edit') or has_perm('employees', 'delete') or has_perm('employees', 'manage') or has_perm('employees', 'approve'))
         and role = 'employee' and user_id <> auth.uid())
  with check ((has_perm('employees', 'edit') or has_perm('employees', 'delete') or has_perm('employees', 'manage') or has_perm('employees', 'approve'))
         and role = 'employee' and user_id <> auth.uid());

-- ===== Whose on Money and History (D115) =====
-- Money "mine": payments, fees and expenses of projects the person is on; nothing that has no project.
create function sees_money(p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select scope_all('finance') or (p_project is not null and exists (select 1 from assignments a where a.project_id = p_project and a.staff_id = auth.uid()))
$$;
-- Restrictive policies narrow the existing ones (row-level security joins them with AND).
create policy payments_whose on payments as restrictive for all using (sees_money(project_id)) with check (sees_money(project_id));
create policy expenses_whose on expenses as restrictive for all using (sees_money(project_id)) with check (sees_money(project_id));
create policy assignments_whose on assignments as restrictive for all
  using (sees_money(project_id) or staff_id = auth.uid()) with check (sees_money(project_id) or staff_id = auth.uid());
create policy emp_pay_whose on employee_payments as restrictive for all
  using (sees_money(project_id) or staff_id = auth.uid()) with check (sees_money(project_id) or staff_id = auth.uid());
create policy subs_whose on subscriptions as restrictive for all using ((select scope_all('finance'))) with check ((select scope_all('finance')));
create policy dues_whose on dues as restrictive for all using ((select scope_all('finance')));
create policy alerts_whose on alerts as restrictive for all using ((select scope_all('finance')));
create policy tasks_whose on billing_tasks as restrictive for all using ((select scope_all('finance')));
create policy queue_whose on email_queue as restrictive for all using ((select scope_all('finance')));
-- History "mine": only their own changes.
create policy audit_whose on audit_log as restrictive for select using ((select scope_all('history')) or actor = (select auth.uid()));
revoke execute on function sees_money(uuid) from public, anon;
grant execute on function sees_money(uuid) to authenticated;

-- ===== Phones in E.164 form (D113): "+919840011111". src/lib/phone.ts has the same rules. =====
create function to_e164(p text) returns text
language sql immutable set search_path = public as $$
  select case when d ~ '^[1-9][0-9]{7,14}$' and (d !~ '^91' or length(d) = 12) then '+' || d end
  from (select case
      when t like '+%' then g
      when g like '00%' then substr(g, 3)
      when length(g) = 10 then '91' || g
      when length(g) = 11 and g like '0%' then '91' || substr(g, 2)
      when length(g) = 12 and g like '91%' then g
      else '' end as d
    from (select btrim(coalesce(p, '')) as t, regexp_replace(coalesce(p, ''), '\D', '', 'g') as g) a) b
$$;
do $$
declare bad int;
begin
  select count(*) into bad from (select phone from enquiries union all select phone from customers) x
  where phone is not null and to_e164(phone) is null;
  if bad > 0 then
    raise exception '% phone number(s) can’t be read as a phone number with a country code. Correct them in Leads or Clients, then run this again.', bad;
  end if;
end $$;
update enquiries set phone = to_e164(phone) where phone is not null and phone <> to_e164(phone);
update customers set phone = to_e164(phone) where phone is not null and phone <> to_e164(phone);
update projects set approval_contact = jsonb_set(approval_contact, '{phone}', to_jsonb(to_e164(approval_contact ->> 'phone')))
  where to_e164(approval_contact ->> 'phone') is not null and approval_contact ->> 'phone' <> to_e164(approval_contact ->> 'phone');
-- Every way in (the site, imports, the admin) is saved the same way.
create function phone_e164() returns trigger
language plpgsql as $$
begin
  new.phone := coalesce(to_e164(new.phone), new.phone);
  return new;
end $$;
create trigger enquiries_phone before insert or update of phone on enquiries for each row execute function phone_e164();
create trigger customers_phone before insert or update of phone on customers for each row execute function phone_e164();
alter table enquiries add constraint enquiries_phone_e164 check (phone is null or (phone ~ '^\+[1-9][0-9]{7,14}$' and (phone !~ '^\+91' or length(phone) = 13)));
alter table customers add constraint customers_phone_e164 check (phone is null or (phone ~ '^\+[1-9][0-9]{7,14}$' and (phone !~ '^\+91' or length(phone) = 13)));

-- ===== Service payment terms (D112): Resources in advance, 5% after design approval, the balance after the trial =====
-- A service quote has three parts. Products keep the normal policy (an advance %, the balance after delivery).
alter table projects add column resources_price bigint check (resources_price >= 0);
alter table projects add column wages_price bigint check (wages_price >= 0);
alter table projects add column maintenance_price bigint check (maintenance_price >= 0);
alter table projects add constraint projects_quote_parts check (
  (resources_price is null and wages_price is null and maintenance_price is null)
  or (resources_price is not null and wages_price is not null and maintenance_price is not null
      and quoted_price = resources_price + wages_price + maintenance_price));
alter table projects add constraint projects_quote_fits check (
  resources_price is null or agreed_price is null or resources_price + round(agreed_price * 5 / 100.0) <= agreed_price);
-- Terms: {"service": true, "trialDays", "balanceDays"} or {"service": false, "advancePct", "balanceDays"}.
update projects set terms = jsonb_strip_nulls(jsonb_build_object('service', (terms ->> 'trial')::boolean, 'trialDays', terms -> 'trialDays',
  'advancePct', terms -> 'advancePct', 'balanceDays', terms -> 'balanceDays')) where terms ? 'trial';
update offering_policies set policy = jsonb_strip_nulls(jsonb_build_object('service', (policy ->> 'trial')::boolean, 'trialDays', policy -> 'trialDays',
  'advancePct', policy -> 'advancePct', 'balanceDays', policy -> 'balanceDays')) where policy ? 'trial';
alter table projects alter column terms set default '{"service": true, "trialDays": 14, "balanceDays": 5}';
-- New projects copy the service's default terms unless the person may set terms (Money Manage).
create or replace function guard_terms() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' and auth.uid() is not null and not has_perm('finance', 'manage') then
    new.terms := coalesce(
      (select p.policy from offering_policies p join offerings o on o.id = p.offering_id
       where p.offering_id = any (new.offering_ids) order by o.name limit 1),
      '{"service": true, "trialDays": 14, "balanceDays": 5}');
  end if;
  return new;   -- changing terms later needs Money Manage (projects_guard)
end $$;

-- Start project takes the three parts and needs Leads Approve (copied from 0014; only those lines change).
create or replace function convert_enquiry(p jsonb) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  e enquiries; v_customer uuid; v_project uuid;
  v_parts boolean := p ? 'resources_price';   -- a service quote in three parts (D112); older callers send quoted_price
  v_quoted bigint := case when p ? 'resources_price'
    then coalesce(nullif(p ->> 'resources_price', '')::bigint, 0) + coalesce(nullif(p ->> 'wages_price', '')::bigint, 0)
         + coalesce(nullif(p ->> 'maintenance_price', '')::bigint, 0)
    else nullif(p ->> 'quoted_price', '')::bigint end;
  v_discount numeric := coalesce(nullif(p ->> 'discount_pct', '')::numeric, 0);
  t jsonb;
begin
  if not (has_perm('enquiries', 'approve') and has_perm('enquiries', 'edit')) then raise exception 'not_allowed'; end if;   -- Leads Approve (D114)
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
                        quoted_price, discount_pct, agreed_price, resources_price, wages_price, maintenance_price, terms, revision_limit, support_months, code_owner,
                        deliverables, approval_contact, extra, notes, status)
  values (v_customer, e.id, p ->> 'title', nullif(p ->> 'description', ''), nullif(p ->> 'requirements', ''),
          coalesce((select array_agg(x::uuid) from jsonb_array_elements_text(p -> 'offering_ids') x), '{}'),
          nullif(p ->> 'started_on', '')::date, nullif(p ->> 'target_on', '')::date,
          v_quoted, v_discount, case when v_quoted is null then null else v_quoted - round(v_quoted * v_discount / 100) end,
          case when v_parts then coalesce(nullif(p ->> 'resources_price', '')::bigint, 0) end,
          case when v_parts then coalesce(nullif(p ->> 'wages_price', '')::bigint, 0) end,
          case when v_parts then coalesce(nullif(p ->> 'maintenance_price', '')::bigint, 0) end,
          coalesce(p -> 'terms', '{"service": true, "trialDays": 14, "balanceDays": 5}'),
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

-- Imported or hand-added leads: a phone must read as an international number (copied from 0014).
create or replace function add_leads(p_rows jsonb, p_source text, p_detail text, p_dry_run boolean default false) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r record; v_name text; v_email text; v_phone text; v_reason text; v_id uuid;
  seen_email text[] := '{}'; seen_phone text[] := '{}'; out jsonb := '[]'; added int := 0;
begin
  if auth.uid() is not null and not has_perm('enquiries', 'add') then raise exception 'not_allowed'; end if;
  if p_source not in ('manual', 'import') then raise exception 'bad_source'; end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 2000 then raise exception 'too_many_rows'; end if;
  for r in select value as v, ordinality as n from jsonb_array_elements(p_rows) with ordinality loop
    v_name := nullif(btrim(r.v ->> 'name'), '');
    v_email := lower(nullif(btrim(r.v ->> 'email'), ''));
    v_phone := nullif(btrim(r.v ->> 'phone'), '');
    v_reason := case
      when v_name is null then 'name_missing'
      when length(v_name) > 120 or length(coalesce(r.v ->> 'business', '')) > 160 or length(coalesce(r.v ->> 'notes', '')) > 20000
        or length(coalesce(r.v ->> 'referral', '')) > 200 then 'too_long'
      when v_email is null and v_phone is null then 'contact_missing'
      when v_email is not null and not (v_email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' and length(v_email) <= 254) then 'bad_email'
      when v_phone is not null and to_e164(v_phone) is null then 'bad_phone'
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
        insert into enquiries (name, business, email, phone, referral, source, source_detail, status)
        values (v_name, nullif(btrim(r.v ->> 'business'), ''), v_email, v_phone, nullif(btrim(r.v ->> 'referral'), ''),
                p_source, left(p_detail, 200), 'new')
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
      format('%s lead(s) added %s', added, case p_source when 'manual' then 'by hand' else 'from the file ' || coalesce(p_detail, '') end),
      'source', p_source, 'added', added));
  end if;
  return jsonb_build_object('added', added, 'rows', out);
end $$;

-- The client portal: hidden when portal access is off; shows the quote's parts (copied from 0011).
create or replace function client_projects() returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', p.id, 'title', p.title, 'status', p.status, 'description', p.description, 'requirements', p.requirements,
      'deliverables', p.deliverables, 'started_on', p.started_on, 'target_on', p.target_on,
      'design_approved_on', p.design_approved_on, 'delivered_on', p.delivered_on, 'completed_on', p.completed_on,
      'terms', p.terms, 'quoted_price', p.quoted_price, 'discount_pct', p.discount_pct, 'agreed_price', p.agreed_price,
      'resources_price', p.resources_price, 'wages_price', p.wages_price, 'maintenance_price', p.maintenance_price,
      'payments', (select coalesce(jsonb_agg(jsonb_build_object('kind', x.kind, 'amount', x.amount, 'method', x.method, 'paid_on', x.paid_on)
                     order by x.paid_on), '[]') from payments x where x.project_id = p.id))
      order by p.created_at desc), '[]')
  from projects p join customers c on c.id = p.customer_id
  where customer_ready()
    and not c.portal_off   -- Clients Manage can turn a client's portal access off (D114)
    and c.email is not null
    and lower(c.email) = (select lower(u.email) from auth.users u where u.id = auth.uid() and u.email_confirmed_at is not null)
$$;

-- The employee profile shows another person's History only with History "All" (copied from 0014).
create or replace function employee_profile(p_user uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare s staff; res jsonb;
begin
  if not has_perm('employees', 'view') then raise exception 'not_allowed'; end if;
  select * into s from staff where user_id = p_user;
  if not found then raise exception 'not_found'; end if;
  select jsonb_build_object(
    'user_id', s.user_id, 'name', s.name, 'role', s.role, 'active', s.active, 'deleted_at', s.deleted_at, 'joined', s.created_at,
    'perms', s.perms, 'scopes', s.scopes, 'report', s.report,
    'email', (select u.email from auth.users u where u.id = s.user_id),
    'last_sign_in', (select u.last_sign_in_at from auth.users u where u.id = s.user_id),
    'projects', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'title', p.title, 'status', p.status, 'is_lead', a.is_lead,
        'started_on', p.started_on, 'target_on', p.target_on, 'delivered_on', p.delivered_on,
        'fee', case when has_perm('finance', 'view') then a.fee end) order by p.created_at desc)
      from assignments a join projects p on p.id = a.project_id where a.staff_id = s.user_id), '[]'),
    'on_time', (select jsonb_build_object('delivered', count(*), 'on_time', count(*) filter (where p.delivered_on <= p.target_on))
      from assignments a join projects p on p.id = a.project_id
      where a.staff_id = s.user_id and p.delivered_on is not null and p.target_on is not null),
    'contributions', coalesce((select jsonb_object_agg(k, n) from (
        select l.entity || ':' || l.action as k, count(*) as n from audit_log l where l.actor = s.user_id group by 1
        union all select 'calls_logged', count(*) from enquiry_notes n where n.author = s.user_id and n.kind = 'call'
      ) c where n > 0), '{}'),
    'history', case when has_perm('history', 'view') and (scope_all('history') or s.user_id = auth.uid()) then coalesce((select jsonb_agg(jsonb_build_object('at', l.at, 'action', l.action,
        'entity', l.entity, 'title', l.detail ->> 'title') order by l.at desc) from (select * from audit_log where actor = s.user_id
        order by at desc limit 50) l), '[]') end
  ) into res;
  return res;
end $$;
