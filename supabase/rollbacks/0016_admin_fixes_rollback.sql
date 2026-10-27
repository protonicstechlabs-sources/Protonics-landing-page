-- Rollback for 0016_admin_fixes.sql: the 0015 rules come back. Kept: the new columns (enabled, portal_off,
-- featured, the three quote parts, assigned_to) and phone numbers already converted to E.164; they are unused or
-- still valid under the old rules. Boxes that 0015 doesn't know are removed from staff.perms.

-- Restore the functions first (copied from the migrations that last defined them).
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
create or replace function guard_former_staff() returns trigger
language plpgsql as $$
begin
  if old.deleted_at is not null then raise exception 'former_employee'; end if;   -- a deleted employee stays deleted
  if new.deleted_at is not null then new.active := false; end if;
  if auth.uid() is not null and not has_perm('employees', case when new.deleted_at is not null then 'delete' else 'edit' end) then
    raise exception 'not_allowed';
  end if;
  return new;
end $$;
create or replace function guard_report() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or is_founder() then return new; end if;
  if (tg_op = 'INSERT' and new.report <> 'off') or (tg_op = 'UPDATE' and new.report is distinct from old.report) then
    raise exception 'only_founders_set_reports';
  end if;
  return new;
end $$;
create or replace function guard_terms() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or is_founder() then return new; end if;
  if tg_op = 'INSERT' then
    new.terms := coalesce(
      (select p.policy from offering_policies p join offerings o on o.id = p.offering_id
       where p.offering_id = any (new.offering_ids) order by o.name limit 1),
      '{"trial": true, "trialDays": 14, "balanceDays": 5}');
  elsif new.terms is distinct from old.terms then
    raise exception 'only_founders_change_policy';
  end if;
  return new;
end $$;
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
create or replace function client_projects() returns jsonb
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
    'history', case when has_perm('history', 'view') then coalesce((select jsonb_agg(jsonb_build_object('at', l.at, 'action', l.action,
        'entity', l.entity, 'title', l.detail ->> 'title') order by l.at desc) from (select * from audit_log where actor = s.user_id
        order by at desc limit 50) l), '[]') end
  ) into res;
  return res;
end $$;
create or replace function valid_perms() returns text[] language sql immutable as $$
  select array[
    'enquiries:view', 'enquiries:add', 'enquiries:edit', 'enquiries:delete',
    'projects:view', 'projects:add', 'projects:edit', 'projects:delete',
    'clients:view', 'clients:add', 'clients:edit', 'clients:delete',
    'reviews:view', 'reviews:approve', 'reviews:delete',
    'catalog:view', 'catalog:add', 'catalog:edit', 'catalog:delete',
    'work:view', 'work:add', 'work:edit', 'work:delete',
    'editor:view', 'editor:edit',
    'finance:view', 'finance:add', 'finance:edit', 'finance:delete', 'finance:approve',
    'analytics:view',
    'employees:view', 'employees:add', 'employees:edit', 'employees:delete',
    'history:view']::text[]
$$;
update staff set perms = array(select x from unnest(perms) x where x = any (valid_perms()));

drop trigger enquiries_guard on enquiries;
drop trigger projects_guard on projects;
drop trigger assignments_guard on assignments;
drop trigger customers_guard on customers;
drop trigger reviews_guard on reviews;
drop trigger offerings_guard on offerings;
drop trigger work_posts_guard on work_posts;
drop trigger page_drafts_sections on page_drafts;
drop trigger enquiries_offerings on enquiries;
drop trigger enquiries_phone on enquiries;
drop trigger customers_phone on customers;
drop function guard_columns(); drop function guard_sections(); drop function enquiry_offerings_enabled(); drop function phone_e164();

drop policy enq_edit on enquiries;
create policy enq_edit on enquiries for update using (has_perm('enquiries', 'edit')) with check (has_perm('enquiries', 'edit'));
drop policy projects_edit on projects;
create policy projects_edit on projects for update using (sees_project(id, 'edit')) with check (sees_project(id, 'edit'));
drop policy assignments_team_add on assignments; drop policy assignments_team_edit on assignments; drop policy assignments_team_del on assignments;
drop policy customers_edit on customers;
create policy customers_edit on customers for update using (sees_client(id, 'edit')) with check (sees_client(id, 'edit'));
drop policy rev_moderate on reviews; drop policy rev_add on reviews;
create policy rev_moderate on reviews for update using (has_perm('reviews', 'approve')) with check (has_perm('reviews', 'approve'));
drop policy off_read on offerings;
create policy off_read on offerings for select using (is_live(publish_at) or (select has_perm('catalog', 'view')));
drop policy off_edit on offerings;
create policy off_edit on offerings for update using (has_perm('catalog', 'edit')) with check (has_perm('catalog', 'edit'));
drop policy work_edit on work_posts;
create policy work_edit on work_posts for update using (has_perm('work', 'edit')) with check (has_perm('work', 'edit'));
drop policy versions_publish on page_versions;
create policy versions_publish on page_versions for insert with check (has_perm('editor', 'publish'));
drop policy policies_add on offering_policies; drop policy policies_edit on offering_policies; drop policy policies_del on offering_policies;
create policy policies_add on offering_policies for insert with check (is_founder());
create policy policies_edit on offering_policies for update using (is_founder()) with check (is_founder());
create policy policies_del on offering_policies for delete using (is_founder());
drop policy staff_edit on staff;
create policy staff_edit on staff for update
  using ((has_perm('employees', 'edit') or has_perm('employees', 'delete')) and role = 'employee' and user_id <> auth.uid())
  with check ((has_perm('employees', 'edit') or has_perm('employees', 'delete')) and role = 'employee' and user_id <> auth.uid());

drop policy payments_whose on payments; drop policy expenses_whose on expenses; drop policy assignments_whose on assignments;
drop policy emp_pay_whose on employee_payments; drop policy subs_whose on subscriptions; drop policy dues_whose on dues;
drop policy alerts_whose on alerts; drop policy tasks_whose on billing_tasks; drop policy queue_whose on email_queue;
drop policy audit_whose on audit_log;
drop function sees_money(uuid);

drop view public_reviews;
create view public_reviews as
  select id, name, rating, body, label, work_post_id, offering_id, created_at from reviews where status = 'approved';
grant select on public_reviews to anon, authenticated;

alter table enquiries drop constraint enquiries_phone_e164;
alter table customers drop constraint customers_phone_e164;
drop function to_e164(text);
alter table projects drop constraint projects_quote_parts;
alter table projects drop constraint projects_quote_fits;
update projects set terms = jsonb_strip_nulls(jsonb_build_object('trial', (terms ->> 'service')::boolean, 'trialDays', terms -> 'trialDays',
  'advancePct', terms -> 'advancePct', 'balanceDays', terms -> 'balanceDays')) where terms ? 'service';
update offering_policies set policy = jsonb_strip_nulls(jsonb_build_object('trial', (policy ->> 'service')::boolean, 'trialDays', policy -> 'trialDays',
  'advancePct', policy -> 'advancePct', 'balanceDays', policy -> 'balanceDays')) where policy ? 'service';
alter table projects alter column terms set default '{"trial": true, "trialDays": 14, "balanceDays": 5}';
