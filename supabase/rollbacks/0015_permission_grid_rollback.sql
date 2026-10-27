-- Rollback for 0015_permission_grid.sql: the 0014 rules come back. Kept: enquiries.assigned_to (no longer
-- writable or used) and any finance:approve ticks (unused). Whoever had an Employees Add, Edit or Delete gets Manage.
drop trigger enquiries_scope on enquiries;
drop trigger enquiry_notes_scope on enquiry_notes;
drop trigger enquiry_meetings_scope on enquiry_meetings;
drop trigger lead_canvas_scope on lead_canvas;
drop function lead_scope();
revoke update (assigned_to) on enquiries from authenticated;

drop policy enq_read on enquiries;
create policy enq_read on enquiries for select using (has_perm('enquiries', 'view'));
drop policy enq_notes_read on enquiry_notes;
create policy enq_notes_read on enquiry_notes for select using ((select has_perm('enquiries', 'view')));
drop policy enq_meet_read on enquiry_meetings;
create policy enq_meet_read on enquiry_meetings for select using ((select has_perm('enquiries', 'view')));
drop policy lead_canvas_read on lead_canvas;
create policy lead_canvas_read on lead_canvas for select using ((select has_perm('enquiries', 'view')));

drop policy cat_read on categories;
create policy cat_read on categories for select using (is_live(publish_at) or is_staff());
drop policy off_read on offerings;
create policy off_read on offerings for select using (is_live(publish_at) or is_staff());
drop policy files_read on offering_files;
create policy files_read on offering_files for select using (is_staff());
drop policy downloads_staff_read on storage.objects;
create policy downloads_staff_read on storage.objects for select using (bucket_id = 'downloads' and is_staff());
drop policy work_read on work_posts;
create policy work_read on work_posts for select using (is_live(publish_at) or is_staff());
drop policy versions_read on page_versions;
create policy versions_read on page_versions for select using (publish_at <= now() or is_staff());

drop policy tasks_edit on billing_tasks;
create policy tasks_edit on billing_tasks for update using (has_perm('finance', 'edit')) with check (has_perm('finance', 'edit'));

drop policy staff_add on staff;
drop policy staff_edit on staff;
create policy staff_add on staff for insert with check (has_perm('employees', 'manage') and role = 'employee' and user_id <> auth.uid());
create policy staff_edit on staff for update using (has_perm('employees', 'manage') and role = 'employee' and user_id <> auth.uid())
  with check (has_perm('employees', 'manage') and role = 'employee' and user_id <> auth.uid());
create or replace function guard_former_staff() returns trigger
language plpgsql as $$
begin
  if old.deleted_at is not null then raise exception 'former_employee'; end if;
  if new.deleted_at is not null then new.active := false; end if;
  return new;
end $$;

alter table staff drop constraint staff_perms_valid;
drop function valid_perms();
update staff set perms = array_append(perms, 'employees:manage')
  where perms && '{employees:add,employees:edit,employees:delete}' and not 'employees:manage' = any (perms);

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
