-- Rollback for 0014_team.sql. Run only if the Addendum 2 code is reverted too.
-- Kept outside supabase/migrations so the tests, the restore check and the local stand-in never run it.
-- KEPT so no data is lost: staff.scopes, staff.deleted_at, and the Projects and Clients permissions added to staff.
-- Deleted employees stay without a login; their link to auth.users is re-added as NOT VALID so it doesn't fail on them.

begin;

drop view project_team;
drop function employee_profile(uuid);
drop policy projects_read on projects; drop policy projects_add on projects; drop policy projects_edit on projects; drop policy projects_del on projects;
create policy projects_read on projects for select using (has_perm('finance', 'view'));
create policy projects_add on projects for insert with check (has_perm('finance', 'add'));
create policy projects_edit on projects for update using (has_perm('finance', 'edit')) with check (has_perm('finance', 'edit'));
create policy projects_del on projects for delete using (has_perm('finance', 'delete'));
drop policy customers_read on customers; drop policy customers_add on customers; drop policy customers_edit on customers; drop policy customers_del on customers;
create policy customers_read on customers for select using (has_perm('finance', 'view'));
create policy customers_add on customers for insert with check (has_perm('finance', 'add'));
create policy customers_edit on customers for update using (has_perm('finance', 'edit')) with check (has_perm('finance', 'edit'));
create policy customers_del on customers for delete using (has_perm('finance', 'delete'));
drop function sees_project(uuid, text);
drop function sees_client(uuid, text);
drop function scope_all(text);
drop trigger staff_former on staff;
drop function guard_former_staff();
alter table staff add constraint staff_user_id_fkey foreign key (user_id) references auth.users (id) on delete restrict not valid;

alter table enquiries add column external_key text check (length(external_key) <= 300);
create unique index enquiries_external_key on enquiries (source, external_key) where external_key is not null;
alter table enquiries drop constraint enquiries_source_check;
alter table enquiries add constraint enquiries_source_check check (source in ('website', 'manual', 'import', 'sheet'));

-- As before 0014.
create or replace function has_perm(area text, action text) returns boolean
language sql stable security definer set search_path = public as $$
  select staff_session() and exists (
    select 1 from staff s
    where s.user_id = auth.uid() and s.active and (
      s.role = 'founder'
      or (s.role = 'cofounder' and not (area = 'catalog' and action = 'delete'))
      or (s.role = 'employee' and action <> 'publish' and (area || ':' || action) = any (s.perms))
    )
  )
$$;

create or replace function convert_enquiry(p jsonb) returns uuid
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

create or replace function add_leads(p_rows jsonb, p_source text, p_detail text, p_dry_run boolean default false) returns jsonb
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

commit;
