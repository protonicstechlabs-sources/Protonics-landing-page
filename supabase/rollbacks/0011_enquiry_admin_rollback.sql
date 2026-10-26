-- Rollback for 0011_enquiry_admin.sql. Run only if the Slice 3 code is reverted too, and after 0012's rollback
-- if 0012 was run. Kept outside supabase/migrations so the tests, the restore check and the local stand-in never run it.
-- KEPT so no data is lost (the old code ignores them): the new project columns, the notes and meetings tables,
-- the soft-delete columns. Soft-deleted enquiries become visible in the old admin again.

begin;

drop trigger projects_status_dates on projects;
drop function project_status_dates();
update projects set status = case status
    when 'approved' then 'active' when 'design_approved' then 'active' when 'trial' then 'delivered'
    when 'successful' then 'completed' when 'refund_requested' then 'rejected' else status end;
alter table projects drop constraint projects_status_check;
alter table projects add constraint projects_status_check
  check (status in ('proposal', 'active', 'delivered', 'completed', 'rejected', 'cancelled'));
alter table projects drop constraint projects_final_price;
drop index assignments_one_lead;

update enquiries set status = case status
    when 'rescheduled' then 'contacted' when 'another_meeting' then 'contacted' when 'converted' then 'closed' else status end;
alter table enquiries drop constraint enquiries_status_check;
alter table enquiries add constraint enquiries_status_check check (status in ('new', 'reviewing', 'contacted', 'closed'));
grant update on enquiries to authenticated;

drop function reschedule_enquiry(uuid, text, timestamptz);
drop function delete_enquiry(uuid, text);
drop function restore_enquiry(uuid);
drop function convert_enquiry(jsonb);
drop function client_projects();
drop function ist_label(timestamptz);

-- The report, review-request and retention functions exactly as before 0011 (from 0005 and 0009).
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
      where asg.staff_id = p_user and p.status not in ('completed', 'cancelled', 'rejected')), '[]'),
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
      and p.status in ('delivered', 'completed') and p.delivered_on is not null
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

create or replace function retention_tick(p_live boolean default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  live boolean := coalesce(p_live, setting_text('retention_live') = 'true', false);
  site text := setting_text('site_url');
  enq uuid[]; idle uuid[]; erase uuid[]; n_wait int; n_notify int; n_clients int; n_log int; n_logins int; r record; v_email bigint; res jsonb;
begin
  -- 1. Enquiries that didn't become client work: 12 months after the last contact (their last change in History).
  select coalesce(array_agg(e.id), '{}') into enq from enquiries e
  where not exists (select 1 from customers c where c.enquiry_id = e.id)
    and greatest(e.created_at, (select max(a.at) from audit_log a where a.entity = 'enquiries' and a.entity_id = e.id::text))
        < now() - interval '12 months';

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

commit;
