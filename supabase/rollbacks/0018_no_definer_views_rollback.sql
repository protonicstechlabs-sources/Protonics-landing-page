-- Rollback for 0018_no_definer_views.sql: the three views come back (as last defined in 0016, 0003 and 0014) and the
-- functions go. Use it only with the old site code. The Security Advisor's security_definer_view errors come back,
-- but the views are read-only this time (the old ones let anon write through public_reviews).

drop function public_reviews();
create view public_reviews as
  select id, name, rating, body, label, work_post_id, offering_id, created_at, featured from reviews where status = 'approved';
revoke all on public_reviews from anon, authenticated;
grant select on public_reviews to anon, authenticated;

drop function my_projects();
create view my_projects as
  select p.id, p.title, p.status, p.offering_ids, p.started_on, p.delivered_on, p.completed_on,
         p.support_months, p.revision_limit, p.revisions_used, c.name as customer_name, c.business as customer_business
  from projects p join customers c on c.id = p.customer_id
  where is_staff() and exists (select 1 from assignments a where a.project_id = p.id and a.staff_id = auth.uid());
revoke all on my_projects from anon, authenticated;
grant select on my_projects to authenticated;

drop function project_team();
create view project_team as
  select a.project_id, a.staff_id, a.is_lead, s.name, s.deleted_at is not null as former
  from assignments a join staff s on s.user_id = a.staff_id
  where sees_project(a.project_id, 'view');
revoke all on project_team from anon, authenticated;
grant select on project_team to authenticated;
