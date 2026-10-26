-- Rollback for 0012_leads_crm.sql. Run only if the Slice 3 code is reverted too, after 0013's rollback if 0013 was run.
-- Kept outside supabase/migrations so the tests, the restore check and the local stand-in never run it.
-- KEPT so no data is lost: added and imported leads, the source columns, the notes canvas, call-log entries and the
-- relaxed contact rules (imported leads may have no meeting or only one contact). The old code reads them fine.

begin;

drop function add_leads(jsonb, text, text, boolean);
drop function lead_phone_key(text);

-- As they were after 0011.
create or replace function reschedule_enquiry(p_id uuid, p_type text, p_at timestamptz) returns void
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

create or replace function report_data(p_day date) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  s timestamptz := p_day::timestamp at time zone 'Asia/Kolkata';
  e timestamptz := (p_day + 1)::timestamp at time zone 'Asia/Kolkata';
  ws timestamptz := (p_day - 6)::timestamp at time zone 'Asia/Kolkata';
  day jsonb; week jsonb;
begin
  -- The server (no user) or a founder; nobody else sees company-wide figures here.
  if auth.uid() is not null and not is_founder() then raise exception 'not_allowed'; end if;

  select jsonb_build_object(
    'enquiries', (select count(*) from enquiries where created_at >= s and created_at < e),
    'urgent', (select count(*) from enquiries where urgent and created_at >= s and created_at < e),
    'reviews_new', (select count(*) from reviews where created_at >= s and created_at < e),
    'reviews_approved', (select count(*) from reviews where status = 'approved' and moderated_at >= s and moderated_at < e),
    'reviews_pending', (select count(*) from reviews where status = 'pending'),
    'waitlist', (select count(*) from events where kind = 'waitlist' and at >= s and at < e),
    'downloads', (select count(*) from events where kind = 'download' and at >= s and at < e),
    'visits', (select count(*) from events where kind = 'visit' and at >= s and at < e),
    'visitors', (select count(distinct visitor) from events where kind = 'visit' and at >= s and at < e),
    'received', (select coalesce(sum(amount), 0) from payments where kind = 'payment' and paid_on = p_day),
    'refunded', (select coalesce(sum(amount), 0) from payments where kind = 'refund' and paid_on = p_day),
    'expenses', (select coalesce(sum(amount), 0) from expenses where spent_on = p_day),
    'started', (select count(*) from projects where started_on = p_day),
    'delivered', (select count(*) from projects where delivered_on = p_day),
    'completed', (select count(*) from projects where completed_on = p_day),
    'overdue_new', (select count(*) from dues where overdue_at >= s and overdue_at < e),
    'tasks_open', (select count(*) from billing_tasks where status = 'pending'),
    'changes', coalesce((
      select jsonb_agg(jsonb_build_object('name', who, 'count', n, 'areas', areas) order by n desc, who)
      from (select coalesce(st.name, 'System') as who, count(*) as n, array_agg(distinct a.entity order by a.entity) as areas
            from audit_log a left join staff st on st.user_id = a.actor
            where a.at >= s and a.at < e group by 1) x), '[]')
  ) into day;

  select jsonb_build_object(
    'enquiries', (select count(*) from enquiries where created_at >= ws and created_at < e),
    'received', (select coalesce(sum(case kind when 'refund' then -amount else amount end), 0) from payments where paid_on between p_day - 6 and p_day),
    'expenses', (select coalesce(sum(amount), 0) from expenses where spent_on between p_day - 6 and p_day),
    'visits', (select count(*) from events where kind = 'visit' and at >= ws and at < e),
    'visitors', (select count(distinct visitor) from events where kind = 'visit' and at >= ws and at < e),
    'top_service', (select jsonb_build_object('name', o.name, 'views', count(*)) from events ev join offerings o on o.id = ev.offering_id
                    where ev.kind = 'view' and o.kind = 'service' and ev.at >= ws and ev.at < e group by o.name order by count(*) desc, o.name limit 1),
    'reviews_approved', (select count(*) from reviews where status = 'approved' and moderated_at >= ws and moderated_at < e),
    'unpaid_dues', (select count(*) from dues where paid_on is null and due_on <= p_day),
    'unpaid_amount', (select coalesce(sum(amount), 0) from dues where paid_on is null and due_on <= p_day),
    'new_customers', (select count(*) from customers where created_at >= ws and created_at < e)
  ) into week;

  return jsonb_build_object('day', p_day, 'today', day, 'week', week);
end $$;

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

commit;
