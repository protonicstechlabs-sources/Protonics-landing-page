-- Security Advisor warnings (28 Oct): fixed search_path everywhere, no grants on trigger functions, visitors and
-- signed-in users keep only the functions they actually call, and site images can't be listed. No data changes; the
-- site needs no deploy for it. (DECISIONS D126.) Rollback: supabase/rollbacks/0019_function_rights_rollback.sql
--
-- Kept for visitors (anon): public_reviews (the site's reviews); has_perm and is_live (the read and write policies of
-- services, categories, work posts, waitlists and storage call them, and policies run with the visitor's rights).
-- Kept for signed-in users: what the admin and the customer pages call, the policy helpers, and four plain functions
-- that run with the user's rights: valid_perms (a CHECK on staff), to_e164 (the phone trigger), customer_ok and
-- used_method/verified_session (called by customer_ok and the login checks).

-- (a) A fixed search_path on the 17 functions that had none.
alter function consents_permanent() set search_path = public;
alter function customer_ok() set search_path = public;
alter function customer_ready() set search_path = public;
alter function email_hash(text) set search_path = public;
alter function guard_former_staff() set search_path = public;
alter function is_live(timestamptz) set search_path = public;
alter function ist_label(timestamptz) set search_path = public;
alter function lead_phone_key(text) set search_path = public;
alter function phone_e164() set search_path = public;
alter function project_status_dates() set search_path = public;
alter function staff_session() set search_path = public;
alter function stamp_creator() set search_path = public;
alter function stamp_editor() set search_path = public;
alter function stamp_moderation() set search_path = public;
alter function stamp_task() set search_path = public;
alter function used_method(text[], interval) set search_path = public;
alter function valid_perms() set search_path = public;

-- (b) Trigger functions: triggers run them without an EXECUTE grant, so nobody needs one.
revoke execute on function audit(), consents_permanent(), employee_pay_expense(), enquiry_offerings_enabled(),
  guard_columns(), guard_former_staff(), guard_publish(), guard_report(), guard_sections(), guard_subscription_status(),
  guard_terms(), lead_scope(), on_due_payment(), on_task_done(), phone_e164(), project_status_dates(), stamp_creator(),
  stamp_editor(), stamp_moderation(), stamp_task() from public, anon, authenticated;

-- (c) Visitors: signed-in only. (Called without a sign-in, these now fail, which every caller already reads as "no".)
revoke execute on function begin_admin_login(), begin_login(), finish_admin_login(), finish_login(), is_founder(),
  is_staff(), verified_session(interval), customer_ok(), customer_ready(), to_e164(text), used_method(text[], interval),
  valid_perms() from public, anon;
grant execute on function begin_admin_login(), begin_login(), finish_admin_login(), finish_login(), is_founder(),
  is_staff(), verified_session(interval), customer_ok(), customer_ready(), to_e164(text), used_method(text[], interval),
  valid_perms() to authenticated;

-- (d) Helpers only other functions call (running as their owner): nobody needs to call them directly.
revoke execute on function email_hash(text), ist_label(timestamptz), lead_phone_key(text), staff_session()
  from public, anon, authenticated;

-- (e) site-media is a public bucket: its image addresses work without any policy. The broad SELECT policy only let
-- anyone list every file. Staff who upload images keep reading them (an upload that returns the new row needs it).
drop policy site_media_read on storage.objects;
create policy site_media_staff_read on storage.objects for select
  using (bucket_id = 'site-media' and (select has_perm('editor', 'edit')));
