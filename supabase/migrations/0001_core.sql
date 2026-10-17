-- Protonics Tech Labs core schema: catalog, work, enquiries, reviews, waitlists, staff permissions, audit history.
-- Every table has row-level security. Supabase grants table access to anon/authenticated by default,
-- so RLS (not grants) is the real lock; grants below are tightened as a second lock.

-- ===== Staff and permissions =====
create type staff_role as enum ('founder', 'cofounder', 'employee');

create table staff (
  user_id uuid primary key references auth.users (id) on delete restrict,
  role staff_role not null,
  name text not null check (length(name) between 1 and 120),
  active boolean not null default true,
  pay_type text check (pay_type in ('project', 'monthly')),
  -- 'area:action' pairs, e.g. 'catalog:edit'. Employees moderate reviews by default (REQUIREMENTS §13).
  perms text[] not null default '{reviews:view,reviews:approve}',
  created_at timestamptz not null default now()
);

-- Sign-in is password + emailed code for everyone (REQUIREMENTS §14 for staff; customer code on every login,
-- DECISIONS D7), and the database itself checks both: a password session opens a 10-minute window
-- (begin_login), then an emailed-code session for the same person closes it (finish_login).
-- Only that second session counts: staff rights for 12 hours, customer actions for 30 days.
create table logins (
  user_id uuid not null references auth.users (id) on delete cascade,
  session_id uuid unique, -- null until the emailed code is verified
  at timestamptz not null default now()
);

create function used_method(methods text[], within interval) returns boolean
language sql stable as $$
  select exists (
    select 1 from jsonb_array_elements(coalesce(auth.jwt() -> 'amr', '[]')) a
    where a ->> 'method' = any (methods) and to_timestamp((a ->> 'timestamp')::bigint) > now() - within
  )
$$;

create function begin_login() returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if not used_method('{password}', interval '10 minutes') then return false; end if;
  insert into logins (user_id) values (auth.uid());
  return true;
end $$;

create function finish_login() returns boolean
language plpgsql security definer set search_path = public as $$
declare ok boolean;
begin
  if not used_method('{otp,magiclink}', interval '10 minutes') then return false; end if;
  with opened as (delete from logins where user_id = auth.uid() and session_id is null returning at)
  select coalesce(max(at) > now() - interval '10 minutes', false) into ok from opened;
  -- A brand-new customer has just chosen a password at sign-up, so the sign-up code completes their login.
  ok := ok or exists (
    select 1 from auth.users u where u.id = auth.uid() and u.created_at > now() - interval '15 minutes'
      and not exists (select 1 from staff where user_id = u.id)
  );
  if ok then
    insert into logins (user_id, session_id) values (auth.uid(), (auth.jwt() ->> 'session_id')::uuid)
    on conflict (session_id) do update set at = now();
  end if;
  return ok;
end $$;

-- Admin entry points: the same two steps, but only active staff may start them.
create function begin_admin_login() returns boolean
language sql security definer set search_path = public as $$
  select exists (select 1 from staff where user_id = auth.uid() and active) and begin_login()
$$;
create function finish_admin_login() returns boolean
language sql security definer set search_path = public as $$ select finish_login() $$;

create function verified_session(within interval) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from logins
    where user_id = auth.uid() and session_id = (auth.jwt() ->> 'session_id')::uuid and at > now() - within
  )
$$;

create function staff_session() returns boolean
language sql stable as $$ select verified_session(interval '12 hours') $$;

-- Customers may join waitlists and download after password + code, or after Google sign-in.
create function customer_ok() returns boolean
language sql stable as $$ select used_method('{oauth}', interval '30 days') or verified_session(interval '30 days') $$;

-- Founder: everything. Co-founder: everything except deleting catalog items (REQUIREMENTS §14).
-- Employee: only granted pairs, and never 'publish' (REQUIREMENTS §11, §15).
create function has_perm(area text, action text) returns boolean
language sql stable security definer set search_path = public as $$
  select staff_session() and exists (
    select 1 from staff s
    where s.user_id = auth.uid() and s.active and (
      s.role = 'founder'
      or (s.role = 'cofounder' and not (area = 'catalog' and action = 'delete'))
      or (s.role = 'employee' and action <> 'publish' and (area || ':' || action) = any (s.perms))
    )
  )
$$;

create function is_staff() returns boolean
language sql stable security definer set search_path = public as $$
  select staff_session() and exists (select 1 from staff where user_id = auth.uid() and active)
$$;

-- ===== Audit history (written by triggers only) =====
create table audit_log (
  id bigint generated always as identity primary key,
  actor uuid default auth.uid(),
  action text not null,
  entity text not null,
  entity_id text,
  detail jsonb,
  at timestamptz not null default now()
);

create function audit() returns trigger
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
  values (lower(tg_op), tg_table_name, coalesce(rec ->> 'id', rec ->> 'user_id'), coalesce(changed, case when tg_op = 'DELETE' then rec end));
  return coalesce(new, old);
end $$;

-- ===== Catalog =====
create table categories (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('service', 'product')),
  slug text not null unique check (slug ~ '^[a-z0-9-]{1,80}$'),
  name text not null check (length(name) between 1 and 120),
  summary text check (length(summary) <= 400),
  sort int not null default 0,
  publish_at timestamptz -- null = draft, future = scheduled
);

create table offerings (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('service', 'product')),
  category_id uuid references categories (id) on delete restrict,
  slug text not null unique check (slug ~ '^[a-z0-9-]{1,80}$'),
  name text not null check (length(name) between 1 and 120),
  summary text check (length(summary) <= 400),
  body text check (length(body) <= 8000),
  benefits text[] not null default '{}',
  product_type text check (product_type in ('hardware', 'software', 'integrated')),
  action text not null default 'enquiry' check (action in ('enquiry', 'waitlist', 'download')),
  images text[] not null default '{}',
  featured boolean not null default false,
  sort int not null default 0,
  publish_at timestamptz,   -- when the page becomes public
  downloads_at timestamptz, -- when downloads open (downloadable products only)
  check (kind = 'product' or (product_type is null and action = 'enquiry')),
  check (action = 'download' or downloads_at is null)
);

create table offering_files (
  id uuid primary key default gen_random_uuid(),
  offering_id uuid not null references offerings (id) on delete restrict,
  name text not null,
  storage_path text not null unique,
  size_bytes bigint,
  created_at timestamptz not null default now()
);

create table work_posts (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9-]{1,80}$'),
  title text not null check (length(title) between 1 and 120),
  body text not null check (length(body) <= 700), -- one short, crisp paragraph
  images text[] not null default '{}',
  offering_id uuid references offerings (id) on delete set null,
  featured boolean not null default false,
  publish_at timestamptz
);

create function is_live(publish_at timestamptz) returns boolean
language sql stable as $$ select publish_at is not null and publish_at <= now() $$;

-- ===== Enquiries (no login; inserted only through submit_enquiry by the server) =====
create table enquiries (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 120),
  business text check (length(business) <= 160),
  email text not null check (email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' and length(email) <= 254),
  phone text not null check (phone ~ '^[0-9+()\s-]{7,20}$'),
  offering_ids uuid[] not null default '{}',
  description text check (length(description) <= 4000),
  meeting_type text not null check (meeting_type in ('call', 'in_person')),
  preferred_at timestamptz,
  flexible_window text check (length(flexible_window) <= 200),
  referral text check (length(referral) <= 200),
  urgent boolean not null default false, -- emergencies only: alerts the founders by email at once (DECISIONS D16)
  status text not null default 'new' check (status in ('new', 'reviewing', 'contacted', 'closed')),
  ip_hash text,
  created_at timestamptz not null default now(),
  check (preferred_at is not null or flexible_window is not null)
);

-- ===== Reviews (no login; moderated before publication) =====
create table reviews (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 80),
  email text not null check (email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' and length(email) <= 254),
  rating int not null check (rating between 1 and 5),
  body text not null check (length(body) between 1 and 2000),
  label text not null default 'public' check (label in ('client', 'verified', 'public')),
  work_post_id uuid references work_posts (id) on delete set null,
  offering_id uuid references offerings (id) on delete set null,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  moderated_by uuid,
  moderated_at timestamptz,
  ip_hash text,
  created_at timestamptz not null default now()
);

-- Public view: approved only, email never exposed.
create view public_reviews as
  select id, name, rating, body, label, work_post_id, offering_id, created_at
  from reviews where status = 'approved';

-- ===== Waitlists (login required) =====
create table waitlist (
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  offering_id uuid not null references offerings (id) on delete cascade,
  created_at timestamptz not null default now(),
  notified_at timestamptz,
  primary key (user_id, offering_id)
);

-- ===== Analytics events (server writes only) =====
create table events (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('view', 'enquiry', 'waitlist', 'download')),
  offering_id uuid references offerings (id) on delete set null,
  at timestamptz not null default now()
);

-- ===== Server-only submit functions with per-IP rate limits =====
create function submit_enquiry(p jsonb, p_ip_hash text) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
  v_ids uuid[] := coalesce((select array_agg(x::uuid) from jsonb_array_elements_text(p -> 'offering_ids') x), '{}');
  v_at timestamptz := nullif(p ->> 'preferred_at', '')::timestamptz;
  v_type text := p ->> 'meeting_type';
  v_notice interval := case when p ->> 'meeting_type' = 'in_person' then interval '36 hours' else interval '24 hours' end;
begin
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
  return v_id;
end $$;

create function submit_review(p jsonb, p_ip_hash text) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  if (select count(*) from reviews where ip_hash = p_ip_hash and created_at > now() - interval '1 hour') >= 3 then
    raise exception 'rate_limited';
  end if;
  insert into reviews (name, email, rating, body, work_post_id, offering_id, ip_hash)
  values (p ->> 'name', p ->> 'email', (p ->> 'rating')::int, p ->> 'body',
          nullif(p ->> 'work_post_id', '')::uuid, nullif(p ->> 'offering_id', '')::uuid, p_ip_hash)
  returning id into v_id;
  return v_id;
end $$;

-- Where urgent-enquiry alerts go: the active founder and co-founder accounts.
create function founder_emails() returns setof text
language sql stable security definer set search_path = public as $$
  select u.email from auth.users u join staff s on s.user_id = u.id
  where s.active and s.role in ('founder', 'cofounder') and u.email is not null
$$;

revoke execute on function submit_enquiry(jsonb, text), submit_review(jsonb, text), founder_emails() from public, anon, authenticated;
grant execute on function submit_enquiry(jsonb, text), submit_review(jsonb, text), founder_emails() to service_role;

-- Moderation stamps who and when.
create function stamp_moderation() returns trigger
language plpgsql as $$
begin
  if new.status is distinct from old.status then
    new.moderated_by := auth.uid();
    new.moderated_at := now();
  end if;
  return new;
end $$;
create trigger reviews_moderation before update on reviews for each row execute function stamp_moderation();

-- ===== Row-level security =====
alter table staff enable row level security;
alter table logins enable row level security; -- no policies: only the login functions touch it
alter table audit_log enable row level security;
alter table categories enable row level security;
alter table offerings enable row level security;
alter table offering_files enable row level security;
alter table work_posts enable row level security;
alter table enquiries enable row level security;
alter table reviews enable row level security;
alter table waitlist enable row level security;
alter table events enable row level security;

create policy staff_read on staff for select using (user_id = auth.uid() or has_perm('employees', 'view'));
-- Employee accounts only, never your own row; founder and co-founder rows are changed in SQL. No deletes: history stays.
create policy staff_add on staff for insert with check (has_perm('employees', 'manage') and role = 'employee' and user_id <> auth.uid());
create policy staff_edit on staff for update using (has_perm('employees', 'manage') and role = 'employee' and user_id <> auth.uid())
  with check (has_perm('employees', 'manage') and role = 'employee' and user_id <> auth.uid());

create policy audit_read on audit_log for select using (has_perm('history', 'view'));

-- Catalog: public sees live rows; staff see drafts too. Publishing (setting publish_at) is founder/co-founder only.
create policy cat_read on categories for select using (is_live(publish_at) or is_staff());
create policy cat_add on categories for insert with check (has_perm('catalog', 'add') and (publish_at is null or has_perm('catalog', 'publish')));
create policy cat_edit on categories for update using (has_perm('catalog', 'edit')) with check (has_perm('catalog', 'edit'));
create policy cat_del on categories for delete using (has_perm('catalog', 'delete') and (publish_at is null or has_perm('catalog', 'publish')));

create policy off_read on offerings for select using (is_live(publish_at) or is_staff());
create policy off_add on offerings for insert with check (has_perm('catalog', 'add') and (publish_at is null or has_perm('catalog', 'publish')));
create policy off_edit on offerings for update using (has_perm('catalog', 'edit')) with check (has_perm('catalog', 'edit'));
create policy off_del on offerings for delete using (has_perm('catalog', 'delete') and (publish_at is null or has_perm('catalog', 'publish')));

create policy files_read on offering_files for select using (is_staff());
-- Adding a file to a live product makes it downloadable, so that is publishing too.
create policy files_write on offering_files for all
  using (has_perm('catalog', 'edit') and (has_perm('catalog', 'publish') or exists (select 1 from offerings o where o.id = offering_id and o.publish_at is null)))
  with check (has_perm('catalog', 'edit') and (has_perm('catalog', 'publish') or exists (select 1 from offerings o where o.id = offering_id and o.publish_at is null)));

create policy work_read on work_posts for select using (is_live(publish_at) or is_staff());
create policy work_add on work_posts for insert with check (has_perm('work', 'add') and (publish_at is null or has_perm('work', 'publish')));
create policy work_edit on work_posts for update using (has_perm('work', 'edit')) with check (has_perm('work', 'edit'));
create policy work_del on work_posts for delete using (has_perm('work', 'delete') and (publish_at is null or has_perm('work', 'publish')));

-- Only founders may publish, schedule or open downloads; employees edit drafts only, since an edit
-- to a live or scheduled row would reach the public site without a founder publishing it.
create function guard_publish() returns trigger
language plpgsql security definer set search_path = public as $$
declare o jsonb := to_jsonb(old); n jsonb := to_jsonb(new);
begin
  if auth.uid() is not null
     and coalesce(o ->> 'publish_at', o ->> 'downloads_at', n ->> 'publish_at', n ->> 'downloads_at') is not null
     and not has_perm(case tg_table_name when 'work_posts' then 'work' else 'catalog' end, 'publish') then
    raise exception 'not_allowed_to_publish';
  end if;
  return new;
end $$;
create trigger categories_publish before insert or update on categories for each row execute function guard_publish();
create trigger offerings_publish before insert or update on offerings for each row execute function guard_publish();
create trigger work_publish before insert or update on work_posts for each row execute function guard_publish();

create policy enq_read on enquiries for select using (has_perm('enquiries', 'view'));
create policy enq_edit on enquiries for update using (has_perm('enquiries', 'edit')) with check (has_perm('enquiries', 'edit'));

create policy rev_read on reviews for select using (has_perm('reviews', 'view'));
create policy rev_moderate on reviews for update using (has_perm('reviews', 'approve')) with check (has_perm('reviews', 'approve'));
create policy rev_del on reviews for delete using (has_perm('reviews', 'delete'));

create policy wait_own_read on waitlist for select using (user_id = auth.uid() or has_perm('catalog', 'view'));
create policy wait_join on waitlist for insert with check (
  user_id = auth.uid() and customer_ok()
  -- Downloadable products take waitlist sign-ups before their downloads open (REQUIREMENTS §11 example).
  and exists (select 1 from offerings o where o.id = offering_id and o.action in ('waitlist', 'download') and is_live(o.publish_at))
);
create policy wait_leave on waitlist for delete using (user_id = auth.uid());

create policy events_read on events for select using (has_perm('analytics', 'view'));

-- Product files: private bucket, staff upload, visitors only get one-minute signed links from the server.
insert into storage.buckets (id, name, public) values ('downloads', 'downloads', false) on conflict (id) do nothing;
create policy downloads_staff_read on storage.objects for select using (bucket_id = 'downloads' and is_staff());
create policy downloads_staff_upload on storage.objects for insert with check (bucket_id = 'downloads' and has_perm('catalog', 'edit'));

-- Second lock: no direct table access for anonymous visitors on private tables.
revoke all on logins from anon, authenticated;
revoke all on staff, audit_log, enquiries, reviews, events, offering_files from anon;
revoke insert, update, delete on categories, offerings, work_posts, waitlist from anon;
grant select on public_reviews to anon, authenticated;

-- History for every staff-edited table.
create trigger audit_staff after insert or update or delete on staff for each row execute function audit();
create trigger audit_categories after insert or update or delete on categories for each row execute function audit();
create trigger audit_offerings after insert or update or delete on offerings for each row execute function audit();
create trigger audit_files after insert or update or delete on offering_files for each row execute function audit();
create trigger audit_work after insert or update or delete on work_posts for each row execute function audit();
create trigger audit_reviews after update or delete on reviews for each row execute function audit();
create trigger audit_enquiries after update or delete on enquiries for each row execute function audit();
