-- Rollback for 0013_enquiry_admin_contract.sql. Brings back the old statuses (from legacy_status) and allows
-- several customers per email again. Run the 0012 and 0011 rollbacks afterwards only if the Slice 3 code is reverted too.
-- Kept outside supabase/migrations so the test runner, the restore check and the local stand-in never run it.

begin;

alter table projects drop constraint projects_status_check;
alter table projects add constraint projects_status_check check (status in (
  'proposal', 'approved', 'design_approved', 'trial', 'successful', 'refund_requested',
  'active', 'delivered', 'completed', 'rejected', 'cancelled'));

alter table projects disable trigger projects_status_dates;
update projects set status = legacy_status, legacy_status = null where legacy_status is not null;
alter table projects enable trigger projects_status_dates;

drop index customers_email;
create index customers_email on customers (lower(email));

commit;
