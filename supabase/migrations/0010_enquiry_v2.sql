-- Admin v2 Slice 2: the enquiry form asks for requirements, one exact meeting time (no time windows), a short
-- confirmation call before an in-person meeting, and offers online meetings (spec FR-201–205, DECISIONS D94).
-- Expand-only (D93): safe to run before or after the code is deployed. The old form, which sends no
-- "requirements" field, keeps working exactly as before; the new rules apply to the new form only.
-- Rollback: supabase/rollbacks/0010_enquiry_v2_rollback.sql

alter table enquiries add column requirements text check (length(requirements) <= 4000);
alter table enquiries add column call_slot_at timestamptz;  -- in person only: a short call to confirm the place and time

alter table enquiries drop constraint enquiries_meeting_type_check;
alter table enquiries add constraint enquiries_meeting_type_check check (meeting_type in ('call', 'online', 'in_person'));

create or replace function submit_enquiry(p jsonb, p_ip_hash text) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
  v_ids uuid[] := coalesce((select array_agg(x::uuid) from jsonb_array_elements_text(p -> 'offering_ids') x), '{}');
  v_at timestamptz := nullif(p ->> 'preferred_at', '')::timestamptz;
  v_type text := p ->> 'meeting_type';
  v_notice interval := case when p ->> 'meeting_type' = 'in_person' then interval '36 hours' else interval '24 hours' end;
  v_new boolean := p ? 'requirements';  -- the new form always sends this field
  v_call timestamptz := case when p ->> 'meeting_type' = 'in_person' then nullif(p ->> 'call_slot_at', '')::timestamptz end;
begin
  if (p ->> 'consent') is distinct from 'true' then raise exception 'consent_required'; end if;
  if (select count(*) from enquiries where ip_hash = p_ip_hash and created_at > now() - interval '1 hour') >= 5 then
    raise exception 'rate_limited';
  end if;
  if exists (select 1 from unnest(v_ids) i where not exists (select 1 from offerings o where o.id = i and is_live(o.publish_at))) then
    raise exception 'unknown_offering';
  end if;
  if v_new then
    if nullif(btrim(p ->> 'requirements'), '') is null then raise exception 'requirements_required'; end if;
    if v_at is null then raise exception 'time_required'; end if;
    if v_type = 'in_person' then
      if v_call is null then raise exception 'call_slot_required'; end if;
      if v_call < now() + interval '24 hours' then raise exception 'too_soon'; end if;
      if v_call >= v_at then raise exception 'call_after_meeting'; end if;
    end if;
  end if;
  -- Calls and online meetings need 24h notice, in person 36h (REQUIREMENTS §8, D94).
  if v_at is not null and v_at < now() + v_notice then
    raise exception 'too_soon';
  end if;
  insert into enquiries (name, business, email, phone, offering_ids, description, requirements, meeting_type, preferred_at,
                         call_slot_at, flexible_window, referral, urgent, ip_hash)
  values (p ->> 'name', nullif(p ->> 'business', ''), p ->> 'email', p ->> 'phone', v_ids, nullif(p ->> 'description', ''),
          nullif(btrim(p ->> 'requirements'), ''), v_type, v_at, v_call, nullif(p ->> 'flexible_window', ''),
          nullif(p ->> 'referral', ''), coalesce((p ->> 'urgent')::boolean, false), p_ip_hash)
  returning id into v_id;
  insert into events (kind) values ('enquiry');
  perform record_consent(null, p ->> 'email', 'enquiry', p_ip_hash);
  return v_id;
end $$;
