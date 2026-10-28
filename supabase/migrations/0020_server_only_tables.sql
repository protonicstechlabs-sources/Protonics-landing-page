-- Security Advisor INFO "rls_enabled_no_policy" (28 Oct): these tables have row-level security and no policy, which
-- already refuses everyone except the server. An explicit deny-all policy says so on purpose. Nothing changes for the
-- site: only the server's service role (which bypasses row-level security) and the security definer functions that own
-- these tables (record_consent, has_consent, the login checks, retention_tick) read or write them.
-- The four login_* tables exist only on the live database (left from 0006, DECISIONS D127), so each policy is added
-- only where its table exists. Safe to run again. (DECISIONS D128.) Rollback: supabase/rollbacks/0020_server_only_tables_rollback.sql

do $$
declare t text;
begin
  foreach t in array array['consents', 'logins', 'retention_notices', 'login_codes', 'login_failures', 'login_ip_blocks', 'login_locks'] loop
    if to_regclass('public.' || t) is not null
       and not exists (select 1 from pg_policies where schemaname = 'public' and tablename = t and policyname = t || '_server_only') then
      execute format('create policy %I on public.%I for all to anon, authenticated using (false) with check (false)', t || '_server_only', t);
      execute format('comment on policy %I on public.%I is %L', t || '_server_only', t,
        'Deny all: the server''s service role is the only intended access (it bypasses row-level security).');
    end if;
  end loop;
end $$;
