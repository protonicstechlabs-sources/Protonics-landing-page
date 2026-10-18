-- Slice 11: recurring billing and overdue (REQUIREMENTS §24–27), plus a privacy fix for slice 10.

-- ===== Fix: service payment terms are staff-only (were readable through the public offerings table) =====
create table offering_policies (
  offering_id uuid primary key references offerings (id) on delete cascade,
  policy jsonb not null check (jsonb_typeof(policy) = 'object'
    and coalesce((policy ->> 'trialDays')::int, 14) between 1 and 365
    and coalesce((policy ->> 'advancePct')::int, 0) between 0 and 100
    and coalesce((policy ->> 'balanceDays')::int, 5) between 0 and 365)
);
insert into offering_policies (offering_id, policy) select id, payment_policy from offerings where payment_policy is not null;
drop trigger offerings_policy on offerings;
drop function guard_policy();
alter table offerings drop column payment_policy;

alter table offering_policies enable row level security;
create policy policies_read on offering_policies for select using (is_staff());
create policy policies_add on offering_policies for insert with check (is_founder());
create policy policies_edit on offering_policies for update using (is_founder()) with check (is_founder());
create policy policies_del on offering_policies for delete using (is_founder());
revoke all on offering_policies from anon;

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

-- History: also key rows by offering or subscription when they have no id of their own.
create or replace function audit() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  rec jsonb := to_jsonb(coalesce(new, old));
  changed jsonb;
begin
  if tg_op = 'UPDATE' then
    select jsonb_object_agg(n.key, n.value) into changed
    from jsonb_each(to_jsonb(new)) n
    where n.value is distinct from (to_jsonb(old) -> n.key);
  end if;
  insert into audit_log (action, entity, entity_id, detail)
  values (lower(tg_op), tg_table_name, coalesce(rec ->> 'id', rec ->> 'user_id', rec ->> 'page', rec ->> 'offering_id', rec ->> 'key'),
          coalesce(changed, case when tg_op = 'DELETE' then rec end));
  return coalesce(new, old);
end $$;
create trigger audit_offering_policies after insert or update or delete on offering_policies for each row execute function audit();

-- ===== Billing plans and dues (§24) =====
create table subscriptions (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references customers (id) on delete restrict,
  offering_id uuid references offerings (id) on delete set null,
  title text not null check (length(title) between 1 and 160),
  amount bigint not null check (amount > 0),                                   -- paise per cycle
  interval text not null check (interval in ('weekly', 'monthly', 'quarterly', 'half_yearly', 'yearly', 'custom')),
  custom_days int check (custom_days between 1 and 3650),
  bill_timing text not null check (bill_timing in ('before', 'after')),       -- bill before or after the period
  starts_on date not null,
  grace_days int not null check (grace_days between 0 and 365),               -- no default: set per plan (§25)
  autopay boolean not null default false,                                     -- placeholder until a gateway exists
  status text not null default 'active' check (status in ('active', 'suspended', 'cancelled')),
  billing_from date,                                                          -- set on reactivation: stopped periods aren't billed
  notes text check (length(notes) <= 2000),
  created_at timestamptz not null default now(),
  check (interval <> 'custom' or custom_days is not null)
);

create table dues (
  id uuid primary key default gen_random_uuid(),
  subscription_id uuid not null references subscriptions (id) on delete restrict,
  seq int not null check (seq >= 0),   -- period number from the start date
  period_start date not null,
  period_end date not null,
  amount bigint not null check (amount > 0),
  due_on date not null,
  paid_on date,                 -- set when payments for this due reach its amount
  overdue_at timestamptz,       -- when the due date passed unpaid
  grace_ends_on date,
  unique (subscription_id, period_start),
  unique (subscription_id, seq)
);

-- A payment belongs to a project or to a due.
alter table payments alter column project_id drop not null;
alter table payments add column due_id uuid references dues (id) on delete restrict;
alter table payments add constraint payments_target check (project_id is not null or due_id is not null);

-- ===== Alerts, tasks, email queue, settings =====
create table alerts (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('overdue', 'grace_expired', 'cleared')),
  subscription_id uuid references subscriptions (id) on delete cascade,
  due_id uuid references dues (id) on delete cascade,
  message text not null,
  created_at timestamptz not null default now()
);

-- Suspending or resuming a service is a task a person confirms (§25–26): nothing is "suspended" until then.
create table billing_tasks (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('suspend', 'reactivate')),
  subscription_id uuid not null references subscriptions (id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'done', 'cancelled')),
  note text check (length(note) <= 500),
  created_at timestamptz not null default now(),
  done_at timestamptz,
  done_by uuid
);

-- Emails waiting to be sent by the scheduled worker (Resend free plan limits; slice 12 sends them).
create table email_queue (
  id bigint generated always as identity primary key,
  to_email text not null,
  subject text not null,
  body text not null,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  attempts int not null default 0,
  last_error text
);

create table app_settings (key text primary key, value jsonb not null);
insert into app_settings (key, value) values ('late_flag_rolling_clear', 'false');

alter table customers add column late_flag boolean not null default false;   -- internal label (§27)

-- ===== Rules =====
create function queue_email(p_to text, p_subject text, p_body text) returns void
language sql security definer set search_path = public as $$
  insert into email_queue (to_email, subject, body) select p_to, p_subject, p_body where p_to is not null and p_to <> ''
$$;

-- A due is paid once its payments (minus refunds) reach its amount; recomputed when a payment is added, changed
-- or deleted. Dues change only this way (no direct edits).
create function sync_due(p_due uuid) returns void
language sql security definer set search_path = public as $$
  update dues d set paid_on = case when s.total >= d.amount then coalesce(d.paid_on, s.last) end
  from (select coalesce(sum(case kind when 'refund' then -amount else amount end), 0) as total,
               max(paid_on) filter (where kind = 'payment') as last
        from payments where due_id = p_due) s
  where d.id = p_due and d.paid_on is distinct from (case when s.total >= d.amount then coalesce(d.paid_on, s.last) end)
$$;

-- Paying a due: update its paid date, and queue a receipt for a new payment (§24).
create function on_due_payment() returns trigger
language plpgsql security definer set search_path = public as $$
declare d record;
begin
  if tg_op <> 'INSERT' and old.due_id is not null then perform sync_due(old.due_id); end if;
  if tg_op <> 'DELETE' and new.due_id is not null then perform sync_due(new.due_id); end if;
  if tg_op <> 'INSERT' or new.due_id is null or new.kind <> 'payment' then return coalesce(new, old); end if;
  select s.title, c.email, c.name, d0.period_start, d0.period_end into d
  from dues d0 join subscriptions s on s.id = d0.subscription_id join customers c on c.id = s.customer_id where d0.id = new.due_id;
  perform queue_email(d.email, 'Payment received: ' || d.title,
    format(E'Hi %s,\n\nWe have received your payment of Rs %s for %s (%s to %s), paid on %s.\n\nThank you.\n\nProtonics Tech Labs',
      d.name, to_char(new.amount / 100.0, 'FM99,99,99,990.00'), d.title, d.period_start, d.period_end, new.paid_on));
  return new;
end $$;
create trigger payments_due after insert or update or delete on payments for each row execute function on_due_payment();

-- Status changes to suspended/active only by confirming a task (§25–26). Once dues exist the schedule is fixed
-- (periods are numbered from the start date); cancel and create a new plan to change it.
create function guard_subscription_status() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    new.billing_from := null;   -- set only by confirming a reactivation task
    return new;
  end if;
  if new.billing_from is distinct from old.billing_from
     and coalesce(current_setting('app.confirmed_task', true), '') <> new.id::text then
    raise exception 'confirm_task_first';
  end if;
  if (new.interval, new.custom_days, new.bill_timing, new.starts_on) is distinct from (old.interval, old.custom_days, old.bill_timing, old.starts_on)
     and exists (select 1 from dues where subscription_id = new.id) then
    raise exception 'schedule_fixed';
  end if;
  if new.status is distinct from old.status and new.status in ('suspended', 'active')
     and coalesce(current_setting('app.confirmed_task', true), '') <> new.id::text then
    raise exception 'confirm_task_first';
  end if;
  return new;
end $$;
create trigger subscriptions_status before insert or update on subscriptions for each row execute function guard_subscription_status();

create function stamp_task() returns trigger
language plpgsql as $$
begin
  if new.status <> old.status then
    if old.status <> 'pending' then raise exception 'task_already_closed'; end if;
    new.done_at := now();
    new.done_by := auth.uid();
  end if;
  return new;
end $$;
create trigger billing_tasks_stamp before update on billing_tasks for each row execute function stamp_task();

create function on_task_done() returns trigger
language plpgsql security definer set search_path = public as $$
declare c record;
begin
  if new.status = 'done' and old.status = 'pending' then
    perform set_config('app.confirmed_task', new.subscription_id::text, true);
    update subscriptions set status = case new.kind when 'suspend' then 'suspended' else 'active' end,
      billing_from = case new.kind when 'reactivate' then (now() at time zone 'Asia/Kolkata')::date else billing_from end
    where id = new.subscription_id;
    perform set_config('app.confirmed_task', '', true);
    update billing_tasks set status = 'cancelled' where subscription_id = new.subscription_id and status = 'pending' and id <> new.id;
    if new.kind = 'suspend' then
      select cu.email, cu.name, s.title into c from subscriptions s join customers cu on cu.id = s.customer_id where s.id = new.subscription_id;
      perform queue_email(c.email, 'Service stopped: ' || c.title,
        format(E'Hi %s,\n\nBecause a payment is overdue, %s has been stopped. It will be restarted once the overdue amount is paid.\n\nPlease contact us if you have any questions.\n\nProtonics Tech Labs', c.name, c.title));
    end if;
  end if;
  return new;
end $$;
create trigger billing_tasks_done after update on billing_tasks for each row execute function on_task_done();

-- A due date counts as missed if it passed unpaid, even if it was paid later in the grace period (§27).
create function missed_dues(p_customer uuid, p_since date, p_today date) returns int
language sql stable security definer set search_path = public as $$
  select count(*)::int from dues d join subscriptions s on s.id = d.subscription_id
  where s.customer_id = p_customer and d.due_on >= p_since and d.due_on < p_today
    and (d.paid_on is null or d.paid_on > d.due_on)
$$;

-- The daily billing check, run by the scheduled worker (service key only). p_today is a date in IST.
create function billing_tick(p_today date default (now() at time zone 'Asia/Kolkata')::date) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  s record; d record; n int; step interval; ps date; pe date; due date;
  made int := 0; overdue int := 0; suspend int := 0; resume int := 0; cleared int := 0;
  rolling boolean := coalesce((select value::text = 'true' from app_settings where key = 'late_flag_rolling_clear'), false);
begin
  p_today := coalesce(p_today, (now() at time zone 'Asia/Kolkata')::date);   -- a null date would never end the loop below
  -- 1. Create dues up to a week ahead for active plans. Periods count from the start date, so months don't drift.
  --    After a reactivation, periods that began while the service was stopped are skipped.
  for s in select * from subscriptions where status = 'active' loop
    step := case s.interval when 'weekly' then interval '7 days' when 'monthly' then interval '1 month'
      when 'quarterly' then interval '3 months' when 'half_yearly' then interval '6 months' when 'yearly' then interval '1 year'
      else make_interval(days => s.custom_days) end;
    n := coalesce((select max(seq) + 1 from dues where subscription_id = s.id), 0);
    loop
      ps := (s.starts_on + step * n)::date;
      pe := (s.starts_on + step * (n + 1))::date - 1;
      due := case s.bill_timing when 'before' then ps else pe end;
      exit when due > p_today + 7;
      if ps >= coalesce(s.billing_from, s.starts_on) then
        insert into dues (subscription_id, seq, period_start, period_end, amount, due_on) values (s.id, n, ps, pe, s.amount, due)
        on conflict do nothing;
        made := made + 1;
      end if;
      n := n + 1;
    end loop;
  end loop;

  -- 2. Newly overdue: email the customer, alert the team, start the grace countdown, check the late flag.
  for d in
    update dues du set overdue_at = now(), grace_ends_on = du.due_on + sb.grace_days
    from subscriptions sb where sb.id = du.subscription_id and du.paid_on is null and du.due_on < p_today and du.overdue_at is null
    returning du.*, sb.title, sb.customer_id
  loop
    overdue := overdue + 1;
    insert into alerts (kind, subscription_id, due_id, message)
    values ('overdue', d.subscription_id, d.id, format('%s: payment of Rs %s due %s is overdue. Grace period ends %s.', d.title, to_char(d.amount / 100.0, 'FM99,99,99,990.00'), d.due_on, d.grace_ends_on));
    perform queue_email(c.email, 'Payment overdue: ' || d.title,
      format(E'Hi %s,\n\nOur records show the payment of Rs %s for %s, due on %s, has not been received yet. Please pay by %s to avoid any interruption to the service.\n\nIf you have already paid, please reply with the payment reference.\n\nProtonics Tech Labs',
        c.name, to_char(d.amount / 100.0, 'FM99,99,99,990.00'), d.title, d.due_on, d.grace_ends_on))
    from customers c where c.id = d.customer_id;
    update customers set late_flag = true
    where id = d.customer_id and not late_flag and missed_dues(d.customer_id, (p_today - interval '6 months')::date, p_today) >= 3;
  end loop;

  -- 3. Grace period over and still unpaid: alert again and create a suspension task (never suspend automatically
  --    without an integration; §25). At most one open task per plan, and one per overdue due.
  for d in
    select distinct on (sb.id) du.*, sb.title from dues du join subscriptions sb on sb.id = du.subscription_id
    where du.paid_on is null and du.grace_ends_on < p_today and sb.status = 'active'
      and not exists (select 1 from billing_tasks t where t.subscription_id = sb.id and t.kind = 'suspend' and t.created_at >= du.overdue_at)
      and not exists (select 1 from billing_tasks t where t.subscription_id = sb.id and t.kind = 'suspend' and t.status = 'pending')
    order by sb.id, du.due_on
  loop
    suspend := suspend + 1;
    insert into alerts (kind, subscription_id, due_id, message)
    values ('grace_expired', d.subscription_id, d.id, format('%s: grace period ended %s and Rs %s is still unpaid. A suspension task was created.', d.title, d.grace_ends_on, to_char(d.amount / 100.0, 'FM99,99,99,990.00')));
    insert into billing_tasks (kind, subscription_id, note) values ('suspend', d.subscription_id, 'Stop the service, then mark this task done.');
  end loop;

  -- 3b. Paid before anyone stopped the service: close the open suspension task so a paid-up service isn't stopped.
  update billing_tasks t set status = 'cancelled', note = left(coalesce(t.note || ' ', '') || 'Closed automatically: the overdue amount was paid.', 500)
  where t.kind = 'suspend' and t.status = 'pending'
    and not exists (select 1 from dues du where du.subscription_id = t.subscription_id and du.paid_on is null and du.grace_ends_on < p_today);

  -- 4. Suspended and now fully paid: alert and create a reactivation task (§26).
  for s in
    select sb.* from subscriptions sb where sb.status = 'suspended'
      and not exists (select 1 from dues du where du.subscription_id = sb.id and du.paid_on is null and du.due_on < p_today)
      and not exists (select 1 from billing_tasks t where t.subscription_id = sb.id and t.kind = 'reactivate' and t.status = 'pending')
  loop
    resume := resume + 1;
    insert into alerts (kind, subscription_id, message) values ('cleared', s.id, format('%s: all overdue payments are cleared. A reactivation task was created.', s.title));
    insert into billing_tasks (kind, subscription_id, note) values ('reactivate', s.id, 'Restart the service, then mark this task done.');
  end loop;

  -- 5. Clear the late-payment flag once every missed due is paid (and, if switched on, fewer than 3 in 6 months).
  update customers c set late_flag = false
  where c.late_flag
    and not exists (select 1 from dues du join subscriptions sb on sb.id = du.subscription_id
                    where sb.customer_id = c.id and du.paid_on is null and du.due_on < p_today)
    and (not rolling or missed_dues(c.id, (p_today - interval '6 months')::date, p_today) < 3);
  get diagnostics cleared = row_count;

  return jsonb_build_object('dues_created', made, 'overdue', overdue, 'suspension_tasks', suspend, 'reactivation_tasks', resume, 'flags_cleared', cleared);
end $$;

-- Customer labels for /admin (§27): verified email, late-payment flag, good payment history.
create view customer_labels as
  select c.id,
    exists (select 1 from auth.users u where lower(u.email) = lower(c.email) and u.email_confirmed_at is not null) as verified,
    c.late_flag,
    not exists (select 1 from dues du join subscriptions sb on sb.id = du.subscription_id
                where sb.customer_id = c.id and du.due_on < (now() at time zone 'Asia/Kolkata')::date
                  and (du.paid_on is null or du.paid_on > du.due_on))
      and exists (select 1 from payments p left join projects pr on pr.id = p.project_id left join dues du on du.id = p.due_id
                  left join subscriptions sb on sb.id = du.subscription_id
                  where p.kind = 'payment' and (pr.customer_id = c.id or sb.customer_id = c.id)) as good_history
  from customers c
  where has_perm('finance', 'view');

revoke execute on function billing_tick(date), queue_email(text, text, text), missed_dues(uuid, date, date), sync_due(uuid) from public, anon, authenticated;
grant execute on function billing_tick(date) to service_role;

-- ===== Row-level security =====
alter table subscriptions enable row level security;
alter table dues enable row level security;
alter table alerts enable row level security;
alter table billing_tasks enable row level security;
alter table email_queue enable row level security;
alter table app_settings enable row level security;

create policy subs_read on subscriptions for select using (has_perm('finance', 'view'));
create policy subs_add on subscriptions for insert with check (has_perm('finance', 'add') and status = 'active');
create policy subs_edit on subscriptions for update using (has_perm('finance', 'edit')) with check (has_perm('finance', 'edit'));

create policy dues_read on dues for select using (has_perm('finance', 'view'));

create policy alerts_read on alerts for select using (has_perm('finance', 'view'));
create policy tasks_read on billing_tasks for select using (has_perm('finance', 'view'));
create policy tasks_edit on billing_tasks for update using (has_perm('finance', 'edit')) with check (has_perm('finance', 'edit'));
create policy queue_read on email_queue for select using (has_perm('finance', 'view'));
create policy settings_read on app_settings for select using (is_staff());
create policy settings_edit on app_settings for update using (is_founder()) with check (is_founder());

revoke all on subscriptions, dues, alerts, billing_tasks, email_queue, app_settings from anon;
revoke all on customer_labels from anon;
grant select on customer_labels to authenticated;

create trigger audit_subscriptions after insert or update or delete on subscriptions for each row execute function audit();
create trigger audit_dues after update on dues for each row execute function audit();
create trigger audit_billing_tasks after insert or update on billing_tasks for each row execute function audit();
create trigger audit_app_settings after update on app_settings for each row execute function audit();
