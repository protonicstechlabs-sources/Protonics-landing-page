-- Admin v2 Addendum 2 (26 Oct): Projects and Clients as their own areas, a permission scope ("all" or "only my
-- assigned items") on each, employee profiles, Activate / Deactivate / Delete, and the Google Sheet sync removed.
-- Safe to run before the merge: founders and co-founders keep every right, and each employee who has a Money
-- permission gets the same Projects and Clients permission, so nobody loses access they have today.
-- (DECISIONS D105–D108.) Rollback: supabase/rollbacks/0014_team_rollback.sql

-- ===== Google Sheet sync removed (D105) =====
delete from app_settings where key in ('lead_sheet', 'lead_sheet_status');
drop index enquiries_external_key;
alter table enquiries drop column external_key;
alter table enquiries drop constraint enquiries_source_check;
alter table enquiries add constraint enquiries_source_check check (source in ('website', 'manual', 'import'));

-- ===== Scopes: for each area, "all" (default) or "mine" (only items assigned to you) (D106) =====
alter table staff add column scopes jsonb not null default '{}' check (jsonb_typeof(scopes) = 'object');
alter table staff add column deleted_at timestamptz;   -- the login was removed; past work stays, as "Former employee"

-- Projects and Clients become their own permission areas. Whoever has a Money permission today gets the same here.
update staff set perms = array(select distinct x from unnest(perms || array(
  select replace(p, 'finance:', a || ':') from unnest(perms) p, unnest(array['projects', 'clients']) a where p like 'finance:%')) x);

create function scope_all(area text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from staff s where s.user_id = auth.uid() and s.active and s.deleted_at is null
    and (s.role in ('founder', 'cofounder') or coalesce(s.scopes ->> area, 'all') = 'all'))
$$;
-- A project is "mine" when I'm on its team; a client is "mine" when I'm on the team of one of their projects.
create function sees_project(p_id uuid, action text) returns boolean
language sql stable security definer set search_path = public as $$
  select has_perm('projects', action)
    and (scope_all('projects') or exists (select 1 from assignments a where a.project_id = p_id and a.staff_id = auth.uid()))
$$;
create function sees_client(c_id uuid, action text) returns boolean
language sql stable security definer set search_path = public as $$
  select has_perm('clients', action)
    and (scope_all('clients') or exists (select 1 from projects p join assignments a on a.project_id = p.id
                                         where p.customer_id = c_id and a.staff_id = auth.uid()))
$$;

drop policy projects_read on projects; drop policy projects_add on projects; drop policy projects_edit on projects; drop policy projects_del on projects;
create policy projects_read on projects for select using (sees_project(id, 'view'));
create policy projects_add on projects for insert with check (has_perm('projects', 'add'));
create policy projects_edit on projects for update using (sees_project(id, 'edit')) with check (sees_project(id, 'edit'));
create policy projects_del on projects for delete using (sees_project(id, 'delete'));

drop policy customers_read on customers; drop policy customers_add on customers; drop policy customers_edit on customers; drop policy customers_del on customers;
create policy customers_read on customers for select using (sees_client(id, 'view'));
create policy customers_add on customers for insert with check (has_perm('clients', 'add'));
create policy customers_edit on customers for update using (sees_client(id, 'edit')) with check (sees_client(id, 'edit'));
create policy customers_del on customers for delete using (sees_client(id, 'delete'));

-- Who works on a project, without fees (fees stay Money). For anyone who can see the project.
create view project_team as
  select a.project_id, a.staff_id, a.is_lead, s.name, s.deleted_at is not null as former
  from assignments a join staff s on s.user_id = a.staff_id
  where sees_project(a.project_id, 'view');
revoke all on project_team from anon;
grant select on project_team to authenticated;

-- ===== Employees: deactivate, delete (D107) =====
-- Deleting removes the login (auth.users) but keeps the staff row, so past projects, pay, notes and History still
-- say who did them, labelled "Former employee". The staff row therefore no longer depends on the login.
alter table staff drop constraint staff_user_id_fkey;
create function guard_former_staff() returns trigger
language plpgsql as $$
begin
  if old.deleted_at is not null then raise exception 'former_employee'; end if;   -- a deleted employee stays deleted
  if new.deleted_at is not null then new.active := false; end if;
  return new;
end $$;
create trigger staff_former before update on staff for each row execute function guard_former_staff();

-- Signing in, permissions and scopes all require an active, not deleted staff row.
create or replace function has_perm(area text, action text) returns boolean
language sql stable security definer set search_path = public as $$
  select staff_session() and exists (
    select 1 from staff s
    where s.user_id = auth.uid() and s.active and s.deleted_at is null and (
      s.role = 'founder'
      or (s.role = 'cofounder' and not (area = 'catalog' and action = 'delete'))
      or (s.role = 'employee' and action <> 'publish' and (area || ':' || action) = any (s.perms))
    )
  )
$$;

-- ===== Employee profile (D108): from real records only =====
-- Projects and roles from assignments; on time = delivered on or before the target date, among delivered projects
-- that had a target; contributions = counts of their changes in History plus calls they logged; History itself
-- only for people allowed to see History. Fees only for people who can see Money.
create function employee_profile(p_user uuid) returns jsonb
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
    'history', case when has_perm('history', 'view') then coalesce((select jsonb_agg(jsonb_build_object('at', l.at, 'action', l.action,
        'entity', l.entity, 'title', l.detail ->> 'title') order by l.at desc) from (select * from audit_log where actor = s.user_id
        order by at desc limit 50) l), '[]') end
  ) into res;
  return res;
end $$;
revoke execute on function employee_profile(uuid), scope_all(text), sees_project(uuid, text), sees_client(uuid, text) from public, anon;
grant execute on function employee_profile(uuid), scope_all(text), sees_project(uuid, text), sees_client(uuid, text) to authenticated;

-- ===== Start project needs the Projects permission now (it was Money) =====
create or replace function convert_enquiry(p jsonb) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  e enquiries; v_customer uuid; v_project uuid;
  v_quoted bigint := nullif(p ->> 'quoted_price', '')::bigint;
  v_discount numeric := coalesce(nullif(p ->> 'discount_pct', '')::numeric, 0);
  t jsonb;
begin
  if not (has_perm('projects', 'add') and has_perm('enquiries', 'edit')) then raise exception 'not_allowed'; end if;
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

-- ===== Adding and importing leads, without the sheet (D105) =====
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
