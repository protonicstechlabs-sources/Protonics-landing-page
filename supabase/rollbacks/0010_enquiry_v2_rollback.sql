-- Rollback for 0010_enquiry_v2.sql. Run only if the Slice 2 code is reverted too.
-- Kept outside supabase/migrations so the test runner, the restore check and the local stand-in never run it.
-- The requirements and call_slot_at columns are KEPT, so nothing anyone typed is lost; the old code ignores them.
-- Online-meeting enquiries become calls (the old check allows only call and in person); their requirements text stays.

update enquiries set meeting_type = 'call' where meeting_type = 'online';
alter table enquiries drop constraint enquiries_meeting_type_check;
alter table enquiries add constraint enquiries_meeting_type_check check (meeting_type in ('call', 'in_person'));

-- The pre-0010 submit_enquiry (from 0007_privacy.sql), unchanged.
create or replace function submit_enquiry(p jsonb, p_ip_hash text) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
  v_ids uuid[] := coalesce((select array_agg(x::uuid) from jsonb_array_elements_text(p -> 'offering_ids') x), '{}');
  v_at timestamptz := nullif(p ->> 'preferred_at', '')::timestamptz;
  v_type text := p ->> 'meeting_type';
  v_notice interval := case when p ->> 'meeting_type' = 'in_person' then interval '36 hours' else interval '24 hours' end;
begin
  if (p ->> 'consent') is distinct from 'true' then raise exception 'consent_required'; end if;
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
  perform record_consent(null, p ->> 'email', 'enquiry', p_ip_hash);
  return v_id;
end $$;
