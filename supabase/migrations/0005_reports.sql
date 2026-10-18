-- Slice 12: sending queued emails, daily reports, review requests, waitlist release emails, analytics
-- (REQUIREMENTS §10, §13, §29, §30). Everything is built from stored records and fixed templates.

-- ===== Settings =====
-- customer_emails_live: while false (Resend test mode), queued emails go only to the founder's own address;
-- everything else waits (and expires after 14 days). site_url: the address used in email links.
alter table app_settings add constraint app_settings_site_url
  check (key <> 'site_url' or (value #>> '{}') ~ '^https://[a-z0-9.-]+(:[0-9]+)?$');
insert into app_settings (key, value) values
  ('customer_emails_live', 'false'),
  ('site_url', '"https://protonics-web.protonicstechlabs.workers.dev"');

create function setting_text(p_key text) returns text
language sql stable security definer set search_path = public as $$ select value #>> '{}' from app_settings where key = p_key $$;

-- ===== Email queue: sending state =====
alter table email_queue add column status text not null default 'queued' check (status in ('queued', 'sent', 'failed', 'expired'));
alter table email_queue add column kind text not null default 'billing' check (kind in ('billing', 'report', 'review_request', 'waitlist'));
create index email_queue_waiting on email_queue (created_at) where status = 'queued';

create function queue_email(p_to text, p_subject text, p_body text, p_kind text) returns void
language sql security definer set search_path = public as $$
  insert into email_queue (to_email, subject, body, kind) select p_to, p_subject, p_body, p_kind where p_to is not null and p_to <> ''
$$;

-- The founder's own address: the only one Resend's test mode delivers to.
create function founder_email() returns text
language sql stable security definer set search_path = public as $$
  select u.email from auth.users u join staff s on s.user_id = u.id
  where s.active and s.role = 'founder' order by s.created_at limit 1
$$;

-- The next batch to send: oldest first, at most 80 a day (Resend free plan is 100 a day; the rest is kept for
-- enquiry and sign-in emails). Old unsent emails expire instead of arriving weeks late.
create function next_emails(p_limit int default 20) returns setof email_queue
language plpgsql security definer set search_path = public as $$
declare
  sent_today int := (select count(*) from email_queue where sent_at >= date_trunc('day', now()));
  live boolean := coalesce(setting_text('customer_emails_live') = 'true', false);
  mine text := lower(founder_email());
begin
  update email_queue set status = 'expired' where status = 'queued'
    and (created_at < now() - interval '14 days' or (kind = 'report' and created_at < now() - interval '1 day'));
  return query
    select * from email_queue
    where status = 'queued' and (live or lower(to_email) = mine)
    order by created_at, id
    limit greatest(0, least(p_limit, 80 - sent_today));
end $$;

create function mark_email(p_id bigint, p_ok boolean, p_error text default null) returns void
language sql security definer set search_path = public as $$
  update email_queue set
    sent_at = case when p_ok then now() end,
    status = case when p_ok then 'sent' when attempts + 1 >= 3 then 'failed' else 'queued' end,
    attempts = attempts + 1,
    last_error = case when p_ok then null else left(p_error, 300) end
  where id = p_id and status = 'queued'
$$;

-- ===== Employee report settings (§29): off by default; only the founders change them =====
alter table staff add column report text not null default 'off' check (report in ('off', 'limited', 'complete'));

create function guard_report() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or is_founder() then return new; end if;
  if (tg_op = 'INSERT' and new.report <> 'off') or (tg_op = 'UPDATE' and new.report is distinct from old.report) then
    raise exception 'only_founders_set_reports';
  end if;
  return new;
end $$;
create trigger staff_report before insert or update on staff for each row execute function guard_report();

-- ===== Daily report data (§29): one India-time calendar day plus the seven days ending on it =====
create function report_data(p_day date) returns jsonb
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

-- Limited report for one employee: their assigned projects and the areas they can see, with no money and no names.
create function report_limited(p_day date, p_user uuid) returns jsonb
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

create function report_recipients() returns table (user_id uuid, email text, name text, mode text)
language sql stable security definer set search_path = public as $$
  select s.user_id, u.email, s.name, case when s.role in ('founder', 'cofounder') then 'complete' else s.report end
  from staff s join auth.users u on u.id = s.user_id
  where s.active and u.email is not null and (s.role in ('founder', 'cofounder') or s.report <> 'off')
$$;

-- ===== Review requests (§13): one month after delivery; not for rejected, cancelled or refunded projects =====
alter table projects add column review_requested_at timestamptz;

create function queue_review_requests(p_today date default (now() at time zone 'Asia/Kolkata')::date) returns int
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

-- ===== Waitlist release emails (§10): once the product page is live and available =====
-- Downloadable products link to the product page once downloads open; hardware and integrated products link
-- to their product page with no download link. Each person is emailed once.
create function release_waitlists() returns int
language plpgsql security definer set search_path = public as $$
declare r record; n int := 0; site text := setting_text('site_url');
begin
  for r in
    update waitlist w set notified_at = now()
    from offerings o, auth.users u
    where o.id = w.offering_id and u.id = w.user_id and w.notified_at is null and u.email is not null
      and is_live(o.publish_at) and o.action <> 'waitlist'
      and (o.action <> 'download' or (o.downloads_at is not null and o.downloads_at <= now()))
    returning o.name, o.slug, o.action, u.email
  loop
    perform queue_email(r.email, r.name || ' is now available',
      case when r.action = 'download'
        then format(E'Hi,\n\nYou joined the waitlist for %s. It is now available to download. Sign in on the product page to download it:\n\n%s/products/%s\n\nProtonics Tech Labs', r.name, site, r.slug)
        else format(E'Hi,\n\nYou joined the waitlist for %s. It is now available. See the details and send us an enquiry here:\n\n%s/products/%s\n\nProtonics Tech Labs', r.name, site, r.slug)
      end, 'waitlist');
    n := n + 1;
  end loop;
  return n;
end $$;

-- ===== Analytics (§30): our own events, no cookies; visitors counted by a hash that changes daily =====
alter table events drop constraint events_kind_check;
alter table events add constraint events_kind_check check (kind in ('view', 'enquiry', 'waitlist', 'download', 'visit'));
alter table events add column path text check (length(path) <= 200);
alter table events add column visitor text check (length(visitor) <= 64);
create index events_at on events (at);

create function analytics(p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  s timestamptz := p_from::timestamp at time zone 'Asia/Kolkata';
  e timestamptz := (p_to + 1)::timestamp at time zone 'Asia/Kolkata';
begin
  if not has_perm('analytics', 'view') then raise exception 'not_allowed'; end if;
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 366 then raise exception 'bad_dates'; end if;
  return jsonb_build_object(
    'totals', (select jsonb_build_object(
        'visits', count(*) filter (where kind = 'visit'),
        'visitors', count(distinct visitor) filter (where kind = 'visit'),
        'views', count(*) filter (where kind = 'view'),
        'enquiries', count(*) filter (where kind = 'enquiry'),
        'waitlist', count(*) filter (where kind = 'waitlist'),
        'downloads', count(*) filter (where kind = 'download'))
      from events where at >= s and at < e),
    'days', coalesce((select jsonb_agg(jsonb_build_object('day', d, 'visits', v, 'visitors', u, 'enquiries', q) order by d)
      from (select (at at time zone 'Asia/Kolkata')::date d, count(*) filter (where kind = 'visit') v,
                   count(distinct visitor) filter (where kind = 'visit') u, count(*) filter (where kind = 'enquiry') q
            from events where at >= s and at < e group by 1) x), '[]'),
    'services', coalesce((select jsonb_agg(jsonb_build_object('name', name, 'views', n) order by n desc, name)
      from (select o.name, count(*) n from events ev join offerings o on o.id = ev.offering_id
            where ev.kind = 'view' and o.kind = 'service' and ev.at >= s and ev.at < e group by o.name order by 2 desc, 1 limit 10) x), '[]'),
    'products', coalesce((select jsonb_agg(jsonb_build_object('name', name, 'views', v, 'waitlist', w, 'downloads', d) order by v + w + d desc, name)
      from (select o.name, count(*) filter (where ev.kind = 'view') v, count(*) filter (where ev.kind = 'waitlist') w,
                   count(*) filter (where ev.kind = 'download') d
            from events ev join offerings o on o.id = ev.offering_id
            where o.kind = 'product' and ev.at >= s and ev.at < e group by o.name order by count(*) desc, o.name limit 10) x), '[]'),
    'pages', coalesce((select jsonb_agg(jsonb_build_object('path', path, 'visits', n) order by n desc, path)
      from (select path, count(*) n from events where kind = 'visit' and at >= s and at < e and path is not null
            group by path order by 2 desc, 1 limit 10) x), '[]'));
end $$;

-- ===== Access =====
revoke execute on function setting_text(text), queue_email(text, text, text, text), founder_email(), next_emails(int),
  mark_email(bigint, boolean, text), report_limited(date, uuid), report_recipients(), queue_review_requests(date),
  release_waitlists() from public, anon, authenticated;
grant execute on function next_emails(int), mark_email(bigint, boolean, text), report_limited(date, uuid), report_recipients(),
  queue_review_requests(date), release_waitlists() to service_role;
revoke execute on function report_data(date), analytics(date, date) from public, anon;
grant execute on function report_data(date), analytics(date, date) to authenticated, service_role;

-- Founders can put a failed email back in the queue; nobody can change who it goes to or what it says.
create policy queue_retry on email_queue for update using (is_founder() and status = 'failed') with check (is_founder() and status = 'queued');
revoke update on email_queue from authenticated;
grant update (status, attempts, last_error) on email_queue to authenticated;
create trigger audit_email_queue after update on email_queue for each row when (pg_trigger_depth() = 0 and auth.uid() is not null) execute function audit();
