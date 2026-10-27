-- Admin v2 (27 Oct, Sai): every box in the employee permission grid is a right the database checks, and Leads get
-- "Whose" (all, or only the leads assigned to the person). Safe to run before the merge: nobody loses a right they
-- have today. Employees: Manage becomes Add, Edit and Delete; Money: confirming billing tasks becomes Approve.
-- (DECISIONS D109–D111.) Rollback: supabase/rollbacks/0015_permission_grid_rollback.sql

-- ===== Only boxes the database checks can be stored (D109); src/lib/permissions.ts lists the same =====
create function valid_perms() returns text[] language sql immutable as $$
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
update staff set perms = array(select distinct x from unnest(perms
    || case when 'employees:manage' = any (perms) then '{employees:add,employees:edit,employees:delete}'::text[] else '{}' end
    || case when 'finance:edit' = any (perms) then '{finance:approve}'::text[] else '{}' end) x
  where x = any (valid_perms()));
alter table staff add constraint staff_perms_valid check (perms <@ valid_perms());

-- ===== Employees: Add, Edit, Delete (D110) =====
drop policy staff_add on staff;
drop policy staff_edit on staff;
create policy staff_add on staff for insert
  with check (has_perm('employees', 'add') and role = 'employee' and user_id <> auth.uid());
create policy staff_edit on staff for update
  using ((has_perm('employees', 'edit') or has_perm('employees', 'delete')) and role = 'employee' and user_id <> auth.uid())
  with check ((has_perm('employees', 'edit') or has_perm('employees', 'delete')) and role = 'employee' and user_id <> auth.uid());
-- Deleting (setting deleted_at) needs Delete; any other change needs Edit.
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

-- ===== Money: Approve confirms billing tasks (stop or restart a service) =====
drop policy tasks_edit on billing_tasks;
create policy tasks_edit on billing_tasks for update
  using ((select has_perm('finance', 'approve'))) with check ((select has_perm('finance', 'approve')));

-- ===== View means view: drafts are no longer open to every staff member =====
drop policy cat_read on categories;
create policy cat_read on categories for select using (is_live(publish_at) or (select has_perm('catalog', 'view')));
drop policy off_read on offerings;
create policy off_read on offerings for select using (is_live(publish_at) or (select has_perm('catalog', 'view')));
drop policy files_read on offering_files;
create policy files_read on offering_files for select using ((select has_perm('catalog', 'view')));
drop policy downloads_staff_read on storage.objects;
create policy downloads_staff_read on storage.objects for select using (bucket_id = 'downloads' and (select has_perm('catalog', 'view')));
drop policy work_read on work_posts;
create policy work_read on work_posts for select using (is_live(publish_at) or (select has_perm('work', 'view')));
drop policy versions_read on page_versions;
create policy versions_read on page_versions for select
  using (publish_at <= now() or (select has_perm('editor', 'view')) or (select has_perm('editor', 'edit')));

-- ===== Leads: "Whose" (D111). A lead is "mine" when it is assigned to me. =====
alter table enquiries add column assigned_to uuid references staff (user_id) on delete set null;
create index enquiries_assigned_to on enquiries (assigned_to);
grant update (assigned_to) on enquiries to authenticated;   -- row-level security still requires enquiries:edit

drop policy enq_read on enquiries;
create policy enq_read on enquiries for select
  using ((select has_perm('enquiries', 'view')) and ((select scope_all('enquiries')) or assigned_to = (select auth.uid())));
-- Notes, meetings and the canvas follow their lead (the subquery applies the policy above).
drop policy enq_notes_read on enquiry_notes;
create policy enq_notes_read on enquiry_notes for select using (exists (select 1 from enquiries e where e.id = enquiry_id));
drop policy enq_meet_read on enquiry_meetings;
create policy enq_meet_read on enquiry_meetings for select using (exists (select 1 from enquiries e where e.id = enquiry_id));
drop policy lead_canvas_read on lead_canvas;
create policy lead_canvas_read on lead_canvas for select using (exists (select 1 from enquiries e where e.id = enquiry_id));

-- Writes: the lead functions (reschedule, delete, restore, Start project, add leads) run with the owner's rights, so
-- one trigger on every lead table checks the scope for all of them. A lead someone with "mine" adds is theirs.
create function lead_scope() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  r record := case when tg_op = 'DELETE' then old else new end;
begin
  -- The website form and the server (no user), people who see all leads, and non-staff (checked elsewhere) pass.
  if auth.uid() is null or scope_all('enquiries') or not exists (select 1 from staff where user_id = auth.uid()) then return r; end if;
  if tg_table_name = 'enquiries' then
    if tg_op = 'INSERT' then new.assigned_to := auth.uid(); return new; end if;
    if old.assigned_to is distinct from auth.uid() then raise exception 'not_allowed'; end if;
  elsif not exists (select 1 from enquiries e where e.id = r.enquiry_id and e.assigned_to = auth.uid()) then
    raise exception 'not_allowed';
  end if;
  return r;
end $$;
create trigger enquiries_scope before insert or update or delete on enquiries for each row execute function lead_scope();
create trigger enquiry_notes_scope before insert or update or delete on enquiry_notes for each row execute function lead_scope();
create trigger enquiry_meetings_scope before insert or update or delete on enquiry_meetings for each row execute function lead_scope();
create trigger lead_canvas_scope before insert or update or delete on lead_canvas for each row execute function lead_scope();

-- The limited daily report counts only the leads someone may see.
create or replace function report_limited(p_day date, p_user uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  s timestamptz := p_day::timestamp at time zone 'Asia/Kolkata';
  e timestamptz := (p_day + 1)::timestamp at time zone 'Asia/Kolkata';
  perms text[] := (select st.perms from staff st where st.user_id = p_user);
  all_leads boolean := (select coalesce(st.scopes ->> 'enquiries', 'all') = 'all' from staff st where st.user_id = p_user);
begin
  return jsonb_build_object(
    'day', p_day,
    'projects', coalesce((
      select jsonb_agg(jsonb_build_object('title', p.title, 'status', p.status,
        'changes', (select count(*) from audit_log a where a.entity = 'projects' and a.entity_id = p.id::text and a.at >= s and a.at < e))
        order by p.title)
      from projects p join assignments asg on asg.project_id = p.id
      where asg.staff_id = p_user and p.status not in ('completed', 'cancelled', 'rejected', 'successful', 'refund_requested')), '[]'),
    'enquiries', case when 'enquiries:view' = any (perms) then (select count(*) from enquiries where source = 'website'
      and created_at >= s and created_at < e and (all_leads or assigned_to = p_user)) end,
    'reviews_pending', case when 'reviews:view' = any (perms) then (select count(*) from reviews where status = 'pending') end,
    'waitlist', case when 'catalog:view' = any (perms) then (select count(*) from events where kind = 'waitlist' and at >= s and at < e) end
  );
end $$;
