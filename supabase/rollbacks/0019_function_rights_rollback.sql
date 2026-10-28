-- Rollback for 0019_function_rights.sql: the grants, search paths and site-media read policy as they were after 0018.

alter function consents_permanent() reset search_path;
alter function customer_ok() reset search_path;
alter function customer_ready() reset search_path;
alter function email_hash(text) reset search_path;
alter function guard_former_staff() reset search_path;
alter function is_live(timestamptz) reset search_path;
alter function ist_label(timestamptz) reset search_path;
alter function lead_phone_key(text) reset search_path;
alter function phone_e164() reset search_path;
alter function project_status_dates() reset search_path;
alter function staff_session() reset search_path;
alter function stamp_creator() reset search_path;
alter function stamp_editor() reset search_path;
alter function stamp_moderation() reset search_path;
alter function stamp_task() reset search_path;
alter function used_method(text[], interval) reset search_path;
alter function valid_perms() reset search_path;

grant execute on function audit(), consents_permanent(), employee_pay_expense(), enquiry_offerings_enabled(),
  guard_columns(), guard_former_staff(), guard_publish(), guard_report(), guard_sections(), guard_subscription_status(),
  guard_terms(), lead_scope(), on_due_payment(), on_task_done(), phone_e164(), project_status_dates(), stamp_creator(),
  stamp_editor(), stamp_moderation(), stamp_task() to public, anon, authenticated;

grant execute on function begin_admin_login(), begin_login(), finish_admin_login(), finish_login(), is_founder(),
  is_staff(), verified_session(interval), customer_ok(), to_e164(text), used_method(text[], interval), valid_perms()
  to public, anon;   -- customer_ready stays signed-in only, as before

grant execute on function email_hash(text), ist_label(timestamptz), lead_phone_key(text), staff_session()
  to public, anon, authenticated;

drop policy site_media_staff_read on storage.objects;
create policy site_media_read on storage.objects for select using (bucket_id = 'site-media');
