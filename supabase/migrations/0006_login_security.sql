-- Login protection (DECISIONS D60–D66): failed-login log, account lockout, IP blocking and our own emailed login
-- codes. Everything here is used only by the site's server (service role), except the founder's Security page
-- functions and the SQL Editor helpers at the end. Counters change inside single statements or under a
-- transaction-scoped advisory lock, so parallel requests cannot slip past a limit.

-- ===== Tables (row-level security on, no policies: only the service role and security-definer functions read them) =====
create table login_failures (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  email text,               -- real accounts only
  email_hash text,          -- unknown emails: keyed hash only, never the address
  ip_hash text not null,
  user_agent text check (length(user_agent) <= 300),
  kind text not null check (kind in ('admin', 'employee', 'customer')),
  reason text not null check (reason in ('bad_password', 'locked', 'ip_blocked', 'human_check', 'bad_code', 'no_code', 'code_limit'))
);
create index login_failures_ip_at on login_failures (ip_hash, at);
create index login_failures_at on login_failures (at);

-- One row per email (keyed hash, so unknown emails behave like real ones).
create table login_locks (
  key_hash text primary key,
  email text,               -- filled in for real accounts, for the Security page
  fails int not null default 0,
  window_start timestamptz not null default now(),
  locked_until timestamptz,
  level int not null default 0,  -- how many locks in a row: 15 min × 2^(level-1), at most 24 h
  last_lock_end timestamptz
);

create table login_ip_blocks (
  ip_hash text primary key,
  blocked_until timestamptz not null,
  created_at timestamptz not null default now()
);

create table login_codes (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  code_hash text not null,  -- keyed hash of the code; the code itself is never stored
  ip_hash text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  attempts int not null default 0,
  used_at timestamptz
);
create index login_codes_user on login_codes (user_id, created_at desc);
create index login_codes_ip on login_codes (ip_hash, created_at);

alter table login_failures enable row level security;
alter table login_locks enable row level security;
alter table login_ip_blocks enable row level security;
alter table login_codes enable row level security;
revoke all on login_failures, login_locks, login_ip_blocks, login_codes from anon, authenticated;

-- ===== Server-side checks (service role only) =====

-- Before the password is even tried: minutes left on an IP block and on the email's lock (0 = none).
create function login_gate(p_key text, p_ip text) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'ip', coalesce((select ceil(extract(epoch from blocked_until - now()) / 60)::int from login_ip_blocks where ip_hash = p_ip and blocked_until > now()), 0),
    'lock', coalesce((select ceil(extract(epoch from locked_until - now()) / 60)::int from login_locks where key_hash = p_key and locked_until > now()), 0))
$$;

-- Records one failed login and applies the lock and IP rules. Returns the lock (minutes, 0 if none) and whether
-- this failure has just blocked the IP (so the server sends exactly one urgent email).
create function login_failed(p_email text, p_key text, p_ip text, p_ua text, p_form text, p_reason text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  acct uuid; srole staff_role; r login_locks; lvl int; lock_min int := 0; blocked_now boolean := false;
  em text := lower(trim(p_email));
begin
  select u.id into acct from auth.users u where lower(u.email) = em;
  if acct is not null then select s.role into srole from staff s where s.user_id = acct; end if;
  insert into login_failures (email, email_hash, ip_hash, user_agent, kind, reason)
  values (case when acct is not null then em end, case when acct is null then p_key end, p_ip, left(p_ua, 300),
    case when srole in ('founder', 'cofounder') then 'admin' when srole = 'employee' then 'employee'
         when acct is not null then 'customer' when p_form = 'admin' then 'admin' else 'customer' end,
    p_reason);

  -- Account lock: only wrong passwords and wrong codes count (refusals while locked or blocked don't).
  if p_reason in ('bad_password', 'bad_code') then
    perform pg_advisory_xact_lock(hashtext('login-lock:' || p_key));
    select * into r from login_locks where key_hash = p_key;
    if not found then
      insert into login_locks (key_hash, email, fails) values (p_key, case when acct is not null then em end, 1);
    else
      lvl := case when r.last_lock_end < now() - interval '24 hours' then 0 else r.level end;
      if r.window_start < now() - interval '15 minutes' then r.fails := 1; r.window_start := now(); else r.fails := r.fails + 1; end if;
      if r.fails >= 5 then
        lvl := lvl + 1;
        lock_min := least(15 * power(2, lvl - 1), 1440)::int;
        update login_locks set fails = 0, window_start = now(), level = lvl, locked_until = now() + lock_min * interval '1 minute',
          last_lock_end = now() + lock_min * interval '1 minute', email = coalesce(email, case when acct is not null then em end)
        where key_hash = p_key;
      else
        update login_locks set fails = r.fails, window_start = r.window_start, level = lvl where key_hash = p_key;
      end if;
    end if;
  end if;

  -- IP block: 50 failures within an hour block the address for 24 hours. Only the request that creates (or
  -- renews an expired) block reports it, so the founders get one email.
  perform pg_advisory_xact_lock(hashtext('login-ip:' || p_ip));
  if (select count(*) from login_failures where ip_hash = p_ip and at > now() - interval '1 hour' and reason <> 'ip_blocked') >= 50 then
    insert into login_ip_blocks (ip_hash, blocked_until) values (p_ip, now() + interval '24 hours')
    on conflict (ip_hash) do update set blocked_until = excluded.blocked_until, created_at = now()
      where login_ip_blocks.blocked_until <= now()
    returning true into blocked_now;
  end if;
  return jsonb_build_object('locked_minutes', lock_min, 'ip_blocked_now', coalesce(blocked_now, false));
end $$;

-- A correct password clears the email's failure count and lock level.
create function login_succeeded(p_key text) returns void
language sql security definer set search_path = public as $$ delete from login_locks where key_hash = p_key $$;

-- New login code for someone who has just passed the password step (begin_login opened their window).
-- At most 3 per email in 15 minutes and 10 per IP in an hour; a new code replaces any older one.
create function login_code_new(p_user uuid, p_hash text, p_ip text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare wait_e timestamptz; wait_i timestamptz;
begin
  if not exists (select 1 from logins where user_id = p_user and session_id is null and at > now() - interval '10 minutes') then
    return jsonb_build_object('ok', false, 'reason', 'no_login');
  end if;
  perform pg_advisory_xact_lock(hashtext('login-code-user:' || p_user::text));
  perform pg_advisory_xact_lock(hashtext('login-code-ip:' || p_ip));
  select min(created_at) + interval '15 minutes' into wait_e from (
    select created_at from login_codes where user_id = p_user and created_at > now() - interval '15 minutes' order by created_at desc limit 3) x
  having count(*) >= 3;
  select min(created_at) + interval '1 hour' into wait_i from (
    select created_at from login_codes where ip_hash = p_ip and created_at > now() - interval '1 hour' order by created_at desc limit 10) x
  having count(*) >= 10;
  if wait_e is not null or wait_i is not null then
    return jsonb_build_object('ok', false, 'reason', 'code_limit',
      'minutes', ceil(extract(epoch from greatest(wait_e, wait_i) - now()) / 60)::int);
  end if;
  update login_codes set expires_at = now() where user_id = p_user and used_at is null and expires_at > now();
  insert into login_codes (user_id, code_hash, ip_hash, expires_at) values (p_user, p_hash, p_ip, now() + interval '10 minutes');
  return jsonb_build_object('ok', true);
end $$;

-- Uses up one try on the newest live code and returns its hash for the server's constant-time comparison.
-- Nothing comes back once the code has expired, been used, or had 5 tries.
create function login_code_take(p_user uuid) returns table (id bigint, code_hash text)
language sql security definer set search_path = public as $$
  update login_codes c set attempts = c.attempts + 1
  where c.id = (select x.id from login_codes x where x.user_id = p_user and x.used_at is null and x.expires_at > now()
                  and x.attempts < 5 order by x.created_at desc limit 1 for update)
    and c.used_at is null and c.expires_at > now() and c.attempts < 5  -- re-checked after waiting on a parallel try
  returning c.id, c.code_hash
$$;

-- Marks a code used; only the first call for a live code succeeds (single use).
create function login_code_use(p_id bigint) returns boolean
language sql security definer set search_path = public as $$
  with u as (update login_codes set used_at = now() where id = p_id and used_at is null and expires_at > now() returning 1)
  select exists (select 1 from u)
$$;

-- Daily tidy-up (06:00 job): the log keeps 90 days; spent codes, ended blocks and old locks go sooner.
create function prune_login_log() returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  delete from login_failures where at < now() - interval '90 days';
  get diagnostics n = row_count;
  delete from login_codes where created_at < now() - interval '1 day';
  delete from login_ip_blocks where blocked_until < now() - interval '1 day';
  delete from login_locks where coalesce(last_lock_end, window_start) < now() - interval '2 days';
  return n;
end $$;

-- ===== A login now needs our emailed code (D63) =====
-- Same as before, plus: the second session only counts if this person used one of our codes in the last
-- 2 minutes. A code Supabase emails by itself can no longer finish a login. New customers' sign-up codes still do.
create or replace function finish_login() returns boolean
language plpgsql security definer set search_path = public as $$
declare ok boolean;
begin
  if not used_method('{otp,magiclink}', interval '10 minutes') then return false; end if;
  if exists (select 1 from login_codes where user_id = auth.uid() and used_at > now() - interval '2 minutes') then
    with opened as (delete from logins where user_id = auth.uid() and session_id is null returning at)
    select coalesce(max(at) > now() - interval '10 minutes', false) into ok from opened;
  end if;
  ok := coalesce(ok, false) or exists (
    select 1 from auth.users u where u.id = auth.uid() and u.created_at > now() - interval '15 minutes'
      and not exists (select 1 from staff where user_id = u.id)
  );
  if ok then
    insert into logins (user_id, session_id) values (auth.uid(), (auth.jwt() ->> 'session_id')::uuid)
    on conflict (session_id) do update set at = now();
  end if;
  return ok;
end $$;

-- ===== Founder's Security page =====
create function is_main_founder() returns boolean
language sql stable security definer set search_path = public as $$
  select staff_session() and exists (select 1 from staff where user_id = auth.uid() and active and role = 'founder')
$$;

create function security_overview() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not is_main_founder() then raise exception 'not_allowed'; end if;
  return jsonb_build_object(
    'failures', coalesce((select jsonb_agg(f) from (
      select at, coalesce(email, 'Unknown email') as email, kind, reason, left(ip_hash, 10) as ip, user_agent
      from login_failures order by at desc limit 200) f), '[]'),
    'locks', coalesce((select jsonb_agg(l) from (
      select key_hash, coalesce(email, 'Unknown email') as email, locked_until, level
      from login_locks where locked_until > now() order by locked_until desc) l), '[]'),
    'blocks', coalesce((select jsonb_agg(b) from (
      select ip_hash, left(ip_hash, 10) as ip, blocked_until from login_ip_blocks where blocked_until > now() order by blocked_until desc) b), '[]'));
end $$;

create function security_unlock(p_key text) returns boolean
language plpgsql security definer set search_path = public as $$
declare em text;
begin
  if not is_main_founder() then raise exception 'not_allowed'; end if;
  delete from login_locks where key_hash = p_key returning email into em;
  if not found then return false; end if;
  insert into audit_log (action, entity, entity_id, detail) values ('unlock', 'login_locks', left(p_key, 12), jsonb_build_object('email', coalesce(em, 'Unknown email')));
  return true;
end $$;

create function security_unblock(p_ip text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if not is_main_founder() then raise exception 'not_allowed'; end if;
  delete from login_ip_blocks where ip_hash = p_ip;
  if not found then return false; end if;
  insert into audit_log (action, entity, entity_id, detail) values ('unblock', 'login_ip_blocks', left(p_ip, 10), null);
  return true;
end $$;

-- ===== SQL Editor helpers, if the founder is ever locked out (D66). Not callable from the site. =====
create function security_unlock_email(p_email text) returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  delete from login_locks where email = lower(trim(p_email));
  get diagnostics n = row_count;
  if n > 0 then insert into audit_log (actor, action, entity, entity_id, detail) values (null, 'unlock', 'login_locks', 'sql-editor', jsonb_build_object('email', lower(trim(p_email)))); end if;
  return n;
end $$;
create function security_unblock_all() returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  delete from login_ip_blocks;
  get diagnostics n = row_count;
  if n > 0 then insert into audit_log (actor, action, entity, entity_id, detail) values (null, 'unblock', 'login_ip_blocks', 'sql-editor', jsonb_build_object('count', n)); end if;
  return n;
end $$;

revoke execute on function login_gate(text, text), login_failed(text, text, text, text, text, text), login_succeeded(text),
  login_code_new(uuid, text, text), login_code_take(uuid), login_code_use(bigint), prune_login_log(),
  security_unlock_email(text), security_unblock_all(), is_main_founder(), security_overview(), security_unlock(text), security_unblock(text)
  from public, anon, authenticated;
grant execute on function login_gate(text, text), login_failed(text, text, text, text, text, text), login_succeeded(text),
  login_code_new(uuid, text, text), login_code_take(uuid), login_code_use(bigint), prune_login_log() to service_role;
grant execute on function is_main_founder(), security_overview(), security_unlock(text), security_unblock(text) to authenticated;
