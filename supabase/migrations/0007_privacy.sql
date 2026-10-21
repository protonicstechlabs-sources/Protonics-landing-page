-- Privacy consent and data rights (DPDP Act 2023 / DPDP Rules 2025; DECISIONS D68–D74).
-- Consent on the enquiry, review and account forms; withdraw consent and delete; emailed-link requests.

-- ===== Policy version: one founder setting =====
alter table app_settings add constraint app_settings_policy_version
  check (key <> 'privacy_policy_version' or (jsonb_typeof(value) = 'string' and (value #>> '{}') ~ '^[A-Za-z0-9._-]{1,60}$'));
insert into app_settings (key, value) values ('privacy_policy_version', '"draft-2026-10-21"');

-- ===== Consent records: append-only, no readable email (D69) =====
create function email_hash(p_email text) returns text
language sql immutable as $$ select encode(sha256(convert_to(lower(trim(p_email)), 'UTF8')), 'hex') $$;

create table consents (
  id bigint generated always as identity primary key,
  user_id uuid,          -- the account; no foreign key, so the record outlives a deleted account
  email_hash text,
  form text not null check (form in ('enquiry', 'review', 'signup', 'google', 'account', 'request')),
  action text not null default 'given' check (action in ('given', 'withdrawn')),
  policy_version text not null,
  ip_hash text,
  at timestamptz not null default now(),
  check (user_id is not null or email_hash is not null)
);
create index consents_user on consents (user_id);

create function consents_permanent() returns trigger
language plpgsql as $$ begin raise exception 'consents_are_permanent'; end $$;
create trigger consents_no_edit before update or delete on consents for each row execute function consents_permanent();

-- Server only. An account's consent is recorded once; withdrawals and no-login forms always add a row.
create function record_consent(p_user uuid, p_email text, p_form text, p_ip_hash text, p_action text default 'given') returns boolean
language sql security definer set search_path = public as $$
  insert into consents (user_id, email_hash, form, action, policy_version, ip_hash)
  select p_user, email_hash(p_email), p_form, p_action, coalesce(setting_text('privacy_policy_version'), 'unknown'), p_ip_hash
  where p_action = 'withdrawn' or p_user is null
     or not exists (select 1 from consents where user_id = p_user and action = 'given')
  returning true
$$;

-- An account is ready for waitlists and downloads after a verified login and a recorded consent (D70).
create function has_consent() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from consents where user_id = auth.uid() and action = 'given')
$$;
create function customer_ready() returns boolean
language sql stable as $$ select customer_ok() and has_consent() $$;

drop policy wait_join on waitlist;
create policy wait_join on waitlist for insert with check (
  user_id = auth.uid() and customer_ready()
  and exists (select 1 from offerings o where o.id = offering_id and o.action in ('waitlist', 'download') and is_live(o.publish_at))
);

-- ===== Enquiry and review: refused without consent; the consent row is saved with the form =====
create or replace function submit_enquiry(p jsonb, p_ip_hash text) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
  v_ids uuid[] := coalesce((select array_agg(x::uuid) from jsonb_array_elements_text(p -> 'offering_ids') x), '{}');
  v_at timestamptz := nullif(p ->> 'preferred_at', '')::timestamptz;
  v_type text := p ->> 'meeting_type';
  v_notice interval := case when p ->> 'meeting_type' = 'in_person' then interval '36 hours' else interval '24 hours' end;
begin
  if (p ->> 'consent') is distinct from 'true' then raise exception 'consent_required'; end if;
  if (select count(*) from enquiries where ip_hash = p_ip_hash and created_at > now() - interval '1 hour') >= 5 then
    raise exception 'rate_limited';
  end if;
  if exists (select 1 from unnest(v_ids) i where not exists (select 1 from offerings o where o.id = i and is_live(o.publish_at))) then
    raise exception 'unknown_offering';
  end if;
  -- Calls need 24h notice, in-person 36h (REQUIREMENTS §8).
  if v_at is not null and v_at < now() + v_notice then
    raise exception 'too_soon';
  end if;
  insert into enquiries (name, business, email, phone, offering_ids, description, meeting_type, preferred_at, flexible_window, referral, urgent, ip_hash)
  values (p ->> 'name', nullif(p ->> 'business', ''), p ->> 'email', p ->> 'phone', v_ids, nullif(p ->> 'description', ''),
          v_type, v_at, nullif(p ->> 'flexible_window', ''), nullif(p ->> 'referral', ''), coalesce((p ->> 'urgent')::boolean, false), p_ip_hash)
  returning id into v_id;
  insert into events (kind) values ('enquiry');
  perform record_consent(null, p ->> 'email', 'enquiry', p_ip_hash);
  return v_id;
end $$;

create or replace function submit_review(p jsonb, p_ip_hash text) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  if (p ->> 'consent') is distinct from 'true' then raise exception 'consent_required'; end if;
  if (select count(*) from reviews where ip_hash = p_ip_hash and created_at > now() - interval '1 hour') >= 3 then
    raise exception 'rate_limited';
  end if;
  insert into reviews (name, email, rating, body, work_post_id, offering_id, ip_hash)
  values (p ->> 'name', p ->> 'email', (p ->> 'rating')::int, p ->> 'body',
          nullif(p ->> 'work_post_id', '')::uuid, nullif(p ->> 'offering_id', '')::uuid, p_ip_hash)
  returning id into v_id;
  perform record_consent(null, p ->> 'email', 'review', p_ip_hash);
  return v_id;
end $$;

-- Anonymised reviews have no email.
alter table reviews alter column email drop not null;

-- ===== History: no copy of what is being erased =====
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
          case when current_setting('app.erasing', true) = 'on' then null
               else coalesce(changed, case when tg_op = 'DELETE' then rec end) end);
  return coalesce(new, old);
end $$;

-- ===== Requests to withdraw consent or delete data (D71–D74) =====
alter table email_queue drop constraint email_queue_kind_check;
alter table email_queue add constraint email_queue_kind_check check (kind in ('billing', 'report', 'review_request', 'waitlist', 'privacy'));

create table privacy_requests (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('delete', 'withdraw')),
  source text not null check (source in ('account', 'email')),
  email text check (length(email) <= 254),   -- needed to carry it out; cleared when the founder marks it done
  token_hash text unique,                     -- the emailed link, stored hashed; single use
  ip_hash text,
  status text not null default 'unconfirmed' check (status in ('unconfirmed', 'open', 'done')),
  result jsonb,
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  carried_out_at timestamptz,
  done_at timestamptz,
  done_by uuid
);
create index privacy_requests_ip on privacy_requests (ip_hash, created_at);

-- Erases one person's data in one transaction (the deletion map, D72). p_user: their login, if known;
-- otherwise a login with that email is found. Staff logins are never deleted here.
create function carry_out_privacy_request(p_id uuid, p_user uuid default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r privacy_requests := (select x from privacy_requests x where x.id = p_id);
  e text := lower(trim(r.email));
  uid uuid := coalesce(p_user, (select id from auth.users where lower(email) = e order by created_at limit 1));
  is_staff_login boolean := exists (select 1 from staff where user_id = uid);
  enq text[]; rev text[]; n_wait int; n_mail int; n_cust int; res jsonb;
begin
  if r.id is null or e is null or e = '' then raise exception 'no_request'; end if;
  perform set_config('app.erasing', 'on', true);
  with d as (delete from enquiries where lower(email) = e returning id::text) select coalesce(array_agg(id), '{}') into enq from d;
  with u as (update reviews set name = 'Former customer', email = null, ip_hash = null where lower(email) = e returning id::text)
    select coalesce(array_agg(id), '{}') into rev from u;
  update audit_log set detail = null
    where (entity = 'enquiries' and entity_id = any (enq)) or (entity = 'reviews' and entity_id = any (rev));
  with d as (delete from email_queue where lower(to_email) = e returning 1) select count(*) into n_mail from d;
  select count(*) into n_cust from customers where lower(email) = e;
  select count(*) into n_wait from waitlist where user_id = uid and not is_staff_login;
  if uid is not null and not is_staff_login then
    delete from auth.users where id = uid;   -- its sessions, logins and waitlists go with it
  end if;
  perform set_config('app.erasing', '', true);
  perform record_consent(case when is_staff_login then null else uid end, e,
    case r.source when 'account' then 'account' else 'request' end, r.ip_hash, 'withdrawn');

  res := jsonb_build_object('enquiries_erased', cardinality(enq), 'reviews_anonymised', cardinality(rev),
    'waitlists_left', n_wait, 'emails_erased', n_mail, 'login_deleted', uid is not null and not is_staff_login,
    'staff_login_kept', is_staff_login, 'customer_records_kept', n_cust);
  update privacy_requests set status = 'open', carried_out_at = now(), result = res where id = p_id;
  insert into audit_log (action, entity, entity_id, detail) values ('erase', 'privacy_requests', p_id::text, res || jsonb_build_object(
    'title', format('%s (%s): %s enquiries erased, %s reviews anonymised, %s waitlists left, login %s',
      case r.kind when 'delete' then 'Delete my data' else 'Withdraw consent' end,
      case r.source when 'account' then 'from their account' else 'by email link' end,
      cardinality(enq), cardinality(rev), n_wait, case when uid is not null and not is_staff_login then 'deleted' else 'none' end)));
  perform queue_email(e, 'Your request is done',
    format(E'Hi,\n\nWe have carried out your request to %s.\n\n%s Records we must keep by law (projects, invoices, payments and refunds) stay with us, no longer linked to a login.\n\nIf you did not ask for this, please reply to this email.\n\nProtonics Tech Labs',
      case r.kind when 'delete' then 'delete your personal data' else 'withdraw your consent and erase your personal data' end,
      case when uid is not null and not is_staff_login then 'Your account and waitlists are deleted, your enquiries are erased and any reviews now show as "Former customer".'
           else 'Your enquiries are erased and any reviews now show as "Former customer".' end),
    'privacy');
  return res;
end $$;

-- Signed-in customer: withdraw consent and delete the account, at once. Server only (it checks the session).
create function privacy_delete_account(p_user uuid, p_ip_hash text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  if exists (select 1 from staff where user_id = p_user) then raise exception 'staff_account'; end if;
  insert into privacy_requests (kind, source, email, ip_hash, status)
  select 'delete', 'account', email, p_ip_hash, 'open' from auth.users where id = p_user returning id into v_id;
  if v_id is null then raise exception 'no_account'; end if;
  return carry_out_privacy_request(v_id, p_user);
end $$;

-- Emailed request: limits 5 per IP per hour and 3 per email per day. Old unconfirmed requests are tidied here.
create function privacy_request_new(p_email text, p_kind text, p_token_hash text, p_ip_hash text) returns void
language plpgsql security definer set search_path = public as $$
declare e text := lower(trim(p_email));
begin
  delete from privacy_requests where status = 'unconfirmed' and expires_at < now() - interval '1 day';
  if (select count(*) from privacy_requests where ip_hash = p_ip_hash and created_at > now() - interval '1 hour') >= 5
     or (select count(*) from privacy_requests where lower(email) = e and created_at > now() - interval '1 day') >= 3 then
    raise exception 'rate_limited';
  end if;
  insert into privacy_requests (kind, source, email, token_hash, ip_hash, expires_at)
  values (p_kind, 'email', e, p_token_hash, p_ip_hash, now() + interval '24 hours');
end $$;

-- The emailed link: valid for 24 hours, single use.
create function privacy_request_confirm(p_token_hash text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  update privacy_requests set token_hash = null
  where token_hash = p_token_hash and status = 'unconfirmed' and expires_at > now()
  returning id into v_id;
  if v_id is null then raise exception 'link_invalid'; end if;
  return carry_out_privacy_request(v_id);
end $$;

-- Founder: manual work finished. Clears the stored email.
create function privacy_request_done(p_id uuid) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if not is_founder() then raise exception 'not_allowed'; end if;
  update privacy_requests set status = 'done', done_at = now(), done_by = auth.uid(), email = null where id = p_id and status = 'open';
  if not found then return false; end if;
  insert into audit_log (action, entity, entity_id) values ('done', 'privacy_requests', p_id::text);
  return true;
end $$;

-- ===== Access =====
alter table consents enable row level security;          -- no policies: server functions only
alter table privacy_requests enable row level security;
create policy privacy_read on privacy_requests for select using (is_founder() and status <> 'unconfirmed');
revoke all on consents from anon, authenticated;
revoke all on privacy_requests from anon, authenticated;
grant select on privacy_requests to authenticated;

revoke execute on function record_consent(uuid, text, text, text, text), carry_out_privacy_request(uuid, uuid),
  privacy_delete_account(uuid, text), privacy_request_new(text, text, text, text), privacy_request_confirm(text)
  from public, anon, authenticated;
grant execute on function record_consent(uuid, text, text, text, text), privacy_delete_account(uuid, text),
  privacy_request_new(text, text, text, text), privacy_request_confirm(text) to service_role;
revoke execute on function has_consent(), customer_ready(), privacy_request_done(uuid) from public, anon;
grant execute on function has_consent(), customer_ready(), privacy_request_done(uuid) to authenticated;
