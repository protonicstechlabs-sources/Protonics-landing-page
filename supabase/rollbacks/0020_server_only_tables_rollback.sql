-- Rollback for 0020_server_only_tables.sql: removes the deny-all policies. Access stays the same (no policy also
-- refuses everyone but the server); only the Security Advisor's INFO notes come back.

do $$
declare t text;
begin
  foreach t in array array['consents', 'logins', 'retention_notices', 'login_codes', 'login_failures', 'login_ip_blocks', 'login_locks'] loop
    if to_regclass('public.' || t) is not null then
      execute format('drop policy if exists %I on public.%I', t || '_server_only', t);
    end if;
  end loop;
end $$;
