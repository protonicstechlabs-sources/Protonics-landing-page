-- Security Advisor "auth_users_exposed" (28 Oct): the public view customer_labels read auth.users through the API.
-- It becomes a function with the same columns and rows (still finance:view only), which the API can't browse as a
-- table, and anon can't call. Run it immediately before merging the PR: until the deploy finishes, the old admin's
-- Money and Clients screens show an error. (DECISIONS D123.) Rollback: supabase/rollbacks/0017_customer_labels_private_rollback.sql

drop view customer_labels;
create function customer_labels() returns table (id uuid, verified boolean, late_flag boolean, good_history boolean)
language sql stable security definer set search_path = public as $$
  select c.id,
    exists (select 1 from auth.users u where lower(u.email) = lower(c.email) and u.email_confirmed_at is not null),
    c.late_flag,
    not exists (select 1 from dues du join subscriptions sb on sb.id = du.subscription_id
                where sb.customer_id = c.id and du.due_on < (now() at time zone 'Asia/Kolkata')::date
                  and (du.paid_on is null or du.paid_on > du.due_on))
      and exists (select 1 from payments p left join projects pr on pr.id = p.project_id left join dues du on du.id = p.due_id
                  left join subscriptions sb on sb.id = du.subscription_id
                  where p.kind = 'payment' and (pr.customer_id = c.id or sb.customer_id = c.id))
  from customers c
  where has_perm('finance', 'view')
$$;
revoke execute on function customer_labels() from public, anon;
grant execute on function customer_labels() to authenticated;
