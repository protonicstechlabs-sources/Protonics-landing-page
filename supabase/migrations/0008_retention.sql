-- Retention clean-up (Privacy Policy §6; DECISIONS D78), run by the daily 06:00 job.
-- Dry run by default: it only reports what it would delete until a founder sets retention_live to true.

insert into app_settings (key, value) values ('retention_live', 'false');

-- Accounts get an emailed notice first; they are erased only 48 hours after that email was actually sent.
create table retention_notices (
  user_id uuid primary key,   -- no foreign key: the row goes when the account is erased or becomes active again
  email_id bigint references email_queue (id) on delete set null,
  created_at timestamptz not null default now()
);
alter table retention_notices enable row level security;   -- no policies: the job only
revoke all on retention_notices from anon, authenticated;

create function retention_tick(p_live boolean default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  live boolean := coalesce(p_live, setting_text('retention_live') = 'true', false);
  site text := setting_text('site_url');
  enq uuid[]; idle uuid[]; erase uuid[]; n_wait int; n_notify int; n_clients int; r record; v_email bigint; res jsonb;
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

  res := jsonb_build_object('live', live, 'enquiries_deleted', cardinality(enq), 'waitlist_records_deleted', n_wait,
    'accounts_inactive_3_years', cardinality(idle), 'account_notices_sent', n_notify, 'accounts_deleted', cardinality(erase),
    'client_records_past_8_years_kept', n_clients);
  if not live then return res; end if;

  perform set_config('app.erasing', 'on', true);   -- History keeps no copy of what is deleted (audit())
  delete from enquiries where id = any (enq);
  update audit_log set detail = null where entity = 'enquiries' and entity_id = any (enq::text[]);
  delete from waitlist where notified_at is not null;
  delete from auth.users where id = any (erase);   -- their sessions, logins and remaining waitlists go with it
  perform set_config('app.erasing', '', true);
  delete from retention_notices n where not (n.user_id = any (idle)) or n.user_id = any (erase)   -- erased, or active again
    or not exists (select 1 from email_queue q where q.id = n.email_id and q.status in ('queued', 'sent'));

  for r in select u.id, u.email from auth.users u
           where u.id = any (idle) and u.email is not null and not exists (select 1 from retention_notices n where n.user_id = u.id) loop
    insert into email_queue (to_email, subject, body, kind) values (r.email, 'Your Protonics account will be deleted',
      format(E'Hi,\n\nYou have not signed in to your Protonics Tech Labs account for 3 years. As our Privacy Policy says, we delete accounts after 3 years without activity.\n\nYour account and its waitlists will be deleted in 2 days or more. To keep your account, sign in before then:\n\n%s/login\n\nProtonics Tech Labs', site),
      'privacy') returning id into v_email;
    insert into retention_notices (user_id, email_id) values (r.id, v_email);
  end loop;

  if cardinality(enq) + n_wait + n_notify + cardinality(erase) > 0 then
    insert into audit_log (action, entity, detail) values ('retention', 'retention', res || jsonb_build_object('title',
      format('%s enquiries deleted, %s released waitlist records deleted, %s account notices sent, %s accounts deleted',
        cardinality(enq), n_wait, n_notify, cardinality(erase))));
  end if;
  return res;
end $$;

revoke execute on function retention_tick(boolean) from public, anon, authenticated;
grant execute on function retention_tick(boolean) to service_role;
