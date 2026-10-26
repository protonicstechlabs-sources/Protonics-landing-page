-- Admin v2 Slice 3, CONTRACT step (D93). Run ONLY after the Slice 3 code is live (after 0011, 0012 and the merge).
-- 1. Stops if any email belongs to more than one customer (merge them first: docs/MERGE-CUSTOMERS.md).
-- 2. Moves projects to the new statuses (D95), keeping the old one in legacy_status, without touching their dates.
-- 3. Allows only the new statuses from now on, and makes one customer per email (lower-case).
-- All or nothing: if any step fails, nothing changes.
-- Rollback: supabase/rollbacks/0013_enquiry_admin_contract_rollback.sql

begin;

do $$
declare n int;
begin
  select count(*) into n from (select 1 from customers where email is not null group by lower(email) having count(*) > 1) d;
  if n > 0 then
    raise exception '% email address(es) belong to more than one customer. Merge them first (docs/MERGE-CUSTOMERS.md), then run this file again. Nothing was changed.', n;
  end if;
end $$;

-- The remap must keep each project's real dates, so the trigger that fills in dates is paused for it.
alter table projects disable trigger projects_status_dates;
update projects set legacy_status = status, status = case status
    when 'active' then case when design_approved_on is not null then 'design_approved' else 'approved' end
    when 'delivered' then 'trial'
    when 'completed' then 'successful'
    when 'rejected' then 'refund_requested'
    when 'cancelled' then 'refund_requested'
  end
where status in ('active', 'delivered', 'completed', 'rejected', 'cancelled');
alter table projects enable trigger projects_status_dates;

alter table projects drop constraint projects_status_check;
alter table projects add constraint projects_status_check
  check (status in ('proposal', 'approved', 'design_approved', 'trial', 'successful', 'refund_requested'));

drop index customers_email;
create unique index customers_email on customers (lower(email));

commit;
