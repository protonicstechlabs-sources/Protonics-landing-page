-- Slice 9: website editor (REQUIREMENTS §16). The homepage is a list of sections stored as JSON.
-- Drafts are private to staff; publishing appends a version (founder/co-founder only, via has_perm's
-- 'publish' rule). The live page shows the newest version whose publish_at has passed, so scheduling
-- needs no cron. Versions are never updated or deleted: restoring publishes a copy of an old one.
-- Nothing here touches enquiries, payments or staff data.

create table page_drafts (
  page text primary key check (page in ('home')),
  sections jsonb not null check (jsonb_typeof(sections) = 'array' and octet_length(sections::text) < 200000),
  updated_by uuid default auth.uid(),
  updated_at timestamptz not null default now()
);

create table page_versions (
  id bigint generated always as identity primary key,
  page text not null check (page in ('home')),
  sections jsonb not null check (jsonb_typeof(sections) = 'array' and octet_length(sections::text) < 200000),
  publish_at timestamptz not null default now(),
  published_by uuid default auth.uid(),
  restored_from bigint references page_versions (id),
  created_at timestamptz not null default now()
);
create index page_versions_live on page_versions (page, publish_at desc, id desc);

-- Who did it is always the signed-in person, whatever the client sends.
create function stamp_editor() returns trigger
language plpgsql as $$
begin
  if tg_table_name = 'page_drafts' then
    new.updated_by := coalesce(auth.uid(), new.updated_by);
    new.updated_at := now();
  else
    new.published_by := coalesce(auth.uid(), new.published_by);
    new.created_at := now();
  end if;
  return new;
end $$;
create trigger page_drafts_stamp before insert or update on page_drafts for each row execute function stamp_editor();
create trigger page_versions_stamp before insert on page_versions for each row execute function stamp_editor();

alter table page_drafts enable row level security;
alter table page_versions enable row level security;

create policy drafts_read on page_drafts for select using (has_perm('editor', 'view') or has_perm('editor', 'edit'));
create policy drafts_add on page_drafts for insert with check (has_perm('editor', 'edit'));
create policy drafts_edit on page_drafts for update using (has_perm('editor', 'edit')) with check (has_perm('editor', 'edit'));

create policy versions_read on page_versions for select using (publish_at <= now() or is_staff());
create policy versions_publish on page_versions for insert with check (has_perm('editor', 'publish'));
-- No update or delete policy: published history is permanent.

revoke all on page_drafts from anon;
revoke insert, update, delete on page_versions from anon;

-- Images for the editor: public bucket, staff with editor rights upload.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('site-media', 'site-media', true, 5242880, '{image/jpeg,image/png,image/webp}') on conflict (id) do nothing;
create policy site_media_upload on storage.objects for insert with check (bucket_id = 'site-media' and has_perm('editor', 'edit'));
create policy site_media_read on storage.objects for select using (bucket_id = 'site-media');

-- History: drafts are keyed by page, so record that as the entity id.
create or replace function audit() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  rec jsonb := to_jsonb(coalesce(new, old));
  changed jsonb;
begin
  if tg_op = 'UPDATE' then
    select jsonb_object_agg(n.key, n.value) into changed
    from jsonb_each(to_jsonb(new)) n
    where n.value is distinct from (to_jsonb(old) -> n.key);
  end if;
  insert into audit_log (action, entity, entity_id, detail)
  values (lower(tg_op), tg_table_name, coalesce(rec ->> 'id', rec ->> 'user_id', rec ->> 'page'), coalesce(changed, case when tg_op = 'DELETE' then rec end));
  return coalesce(new, old);
end $$;
create trigger audit_page_drafts after insert or update on page_drafts for each row execute function audit();
create trigger audit_page_versions after insert on page_versions for each row execute function audit();
