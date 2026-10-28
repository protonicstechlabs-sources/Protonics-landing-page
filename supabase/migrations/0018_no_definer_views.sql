-- Security Advisor "security_definer_view" (28 Oct): the last three public views ran with their owner's rights.
-- Each becomes a function with the same columns, rows and access, so the API can only call it, never write through it
-- (anon could edit and delete approved reviews through public_reviews). Run it immediately before merging the PR:
-- until the deploy finishes, the site shows no reviews and the admin shows an error. (DECISIONS D125.)
-- Rollback: supabase/rollbacks/0018_no_definer_views_rollback.sql

-- Approved reviews for the site, featured first, without email addresses. Anyone may read them.
drop view public_reviews;
create function public_reviews() returns table (id uuid, name text, rating integer, body text, label text,
  work_post_id uuid, offering_id uuid, created_at timestamptz, featured boolean)
language sql stable security definer set search_path = public as $$
  select id, name, rating, body, label, work_post_id, offering_id, created_at, featured
  from reviews where status = 'approved' order by featured desc, created_at desc
$$;
revoke execute on function public_reviews() from public;
grant execute on function public_reviews() to anon, authenticated;

-- Employees see the projects they're assigned to, without prices or terms (§15).
drop view my_projects;
create function my_projects() returns table (id uuid, title text, status text, offering_ids uuid[], started_on date,
  delivered_on date, completed_on date, support_months integer, revision_limit integer, revisions_used integer,
  customer_name text, customer_business text)
language sql stable security definer set search_path = public as $$
  select p.id, p.title, p.status, p.offering_ids, p.started_on, p.delivered_on, p.completed_on,
         p.support_months, p.revision_limit, p.revisions_used, c.name, c.business
  from projects p join customers c on c.id = p.customer_id
  where is_staff() and exists (select 1 from assignments a where a.project_id = p.id and a.staff_id = auth.uid())
$$;
revoke execute on function my_projects() from public, anon;
grant execute on function my_projects() to authenticated;

-- Who works on a project, without fees (fees stay Money). For anyone who can see the project.
drop view project_team;
create function project_team() returns table (project_id uuid, staff_id uuid, is_lead boolean, name text, former boolean)
language sql stable security definer set search_path = public as $$
  select a.project_id, a.staff_id, a.is_lead, s.name, s.deleted_at is not null
  from assignments a join staff s on s.user_id = a.staff_id
  where sees_project(a.project_id, 'view')
$$;
revoke execute on function project_team() from public, anon;
grant execute on function project_team() to authenticated;
