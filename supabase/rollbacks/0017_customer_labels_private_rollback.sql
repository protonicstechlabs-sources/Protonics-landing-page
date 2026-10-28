-- Rollback for 0017_customer_labels_private.sql: the view comes back (as in 0004) and the function goes.
-- This brings the Security Advisor's auth_users_exposed warning back; use it only with the old admin code.

drop function customer_labels();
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
revoke all on customer_labels from anon;
grant select on customer_labels to authenticated;
