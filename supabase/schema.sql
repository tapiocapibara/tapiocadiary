-- =============================================================================
-- It's me – Private Diary : Supabase Database, Storage, RLS & Realtime Schema
-- =============================================================================
-- Run this entire script once in your Supabase project's SQL Editor.
-- It is idempotent and safe to re-run.
--
-- Security model:
--   * Every table has Row Level Security (RLS) enabled.
--   * Users can ONLY read, insert, update, and delete rows where user_id = auth.uid().
--   * Private Storage bucket 'diary-media' restricts all object access to paths
--     starting with "<auth.uid()>/".
--   * Never expose the Supabase service_role key in client-side code.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Helper trigger for monotonic server timestamps (prevents device clock skew
--    from dropping newer edits across iPad / Samsung / desktop devices)
-- -----------------------------------------------------------------------------
create or replace function public.handle_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = timezone('utc', now());
  return new;
end;
$$;

-- -----------------------------------------------------------------------------
-- 2. Profiles (maps to IndexedDB meta key 'profile')
-- -----------------------------------------------------------------------------
create table if not exists public.profiles (
  user_id     uuid primary key references auth.users(id) on delete cascade,
  name        text not null default 'Me',
  bio         text not null default 'My private diary.',
  avatar      jsonb,                  -- { path, mime, size, name, hash } | null
  banner      jsonb,                  -- { path, mime, size, name, hash } | null
  device_id   text,
  updated_at  timestamptz not null default timezone('utc', now())
);

drop trigger if exists trg_profiles_updated_at on public.profiles;
create trigger trg_profiles_updated_at
  before insert or update on public.profiles
  for each row execute function public.handle_updated_at();

alter table public.profiles enable row level security;
revoke all on public.profiles from anon;
grant select, insert, update, delete on public.profiles to authenticated;

drop policy if exists "profiles_select_own" on public.profiles;
create policy "profiles_select_own" on public.profiles
  for select using (auth.uid() = user_id);

drop policy if exists "profiles_insert_own" on public.profiles;
create policy "profiles_insert_own" on public.profiles
  for insert with check (auth.uid() = user_id);

drop policy if exists "profiles_update_own" on public.profiles;
create policy "profiles_update_own" on public.profiles
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists "profiles_delete_own" on public.profiles;
create policy "profiles_delete_own" on public.profiles
  for delete using (auth.uid() = user_id);

-- -----------------------------------------------------------------------------
-- 3. Diary Posts & Threads (maps to IndexedDB store 'posts')
--    Preserves exact local IDs, timestamps (ts), mood, mc, tid, ord, media array.
--    Uses soft-delete (deleted_at) so deletions sync cleanly across offline devices.
-- -----------------------------------------------------------------------------
create table if not exists public.posts (
  user_id     uuid not null references auth.users(id) on delete cascade,
  id          text not null,
  ts          bigint not null,
  text        text not null default '',
  mood        text not null default '',
  mc          text not null default '',
  tid         text,
  ord         integer,
  media       jsonb not null default '[]'::jsonb, -- [{ type, path, mime, size, name, hash }]
  client_ts   bigint not null default 0,
  device_id   text,
  deleted_at  timestamptz,
  created_at  timestamptz not null default timezone('utc', now()),
  updated_at  timestamptz not null default timezone('utc', now()),
  primary key (user_id, id)
);

create index if not exists idx_posts_user_updated on public.posts (user_id, updated_at desc);
create index if not exists idx_posts_user_ts on public.posts (user_id, ts desc);
create index if not exists idx_posts_user_tid on public.posts (user_id, tid) where tid is not null;

drop trigger if exists trg_posts_updated_at on public.posts;
create trigger trg_posts_updated_at
  before insert or update on public.posts
  for each row execute function public.handle_updated_at();

alter table public.posts enable row level security;
revoke all on public.posts from anon;
grant select, insert, update, delete on public.posts to authenticated;

drop policy if exists "posts_select_own" on public.posts;
create policy "posts_select_own" on public.posts
  for select using (auth.uid() = user_id);

drop policy if exists "posts_insert_own" on public.posts;
create policy "posts_insert_own" on public.posts
  for insert with check (auth.uid() = user_id);

drop policy if exists "posts_update_own" on public.posts;
create policy "posts_update_own" on public.posts
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists "posts_delete_own" on public.posts;
create policy "posts_delete_own" on public.posts
  for delete using (auth.uid() = user_id);

-- -----------------------------------------------------------------------------
-- 4. Highlights (maps to IndexedDB meta key 'hl')
-- -----------------------------------------------------------------------------
create table if not exists public.highlights (
  user_id     uuid not null references auth.users(id) on delete cascade,
  id          text not null,
  title       text not null,
  cover       jsonb,                  -- { path, mime, size, name, hash } | null
  items       jsonb not null default '[]'::jsonb, -- [{ path, mime, size, name, hash }]
  sort_order  integer not null default 0,
  device_id   text,
  deleted_at  timestamptz,
  updated_at  timestamptz not null default timezone('utc', now()),
  primary key (user_id, id)
);

create index if not exists idx_highlights_user_updated on public.highlights (user_id, updated_at desc);

drop trigger if exists trg_highlights_updated_at on public.highlights;
create trigger trg_highlights_updated_at
  before insert or update on public.highlights
  for each row execute function public.handle_updated_at();

alter table public.highlights enable row level security;
revoke all on public.highlights from anon;
grant select, insert, update, delete on public.highlights to authenticated;

drop policy if exists "highlights_select_own" on public.highlights;
create policy "highlights_select_own" on public.highlights
  for select using (auth.uid() = user_id);

drop policy if exists "highlights_insert_own" on public.highlights;
create policy "highlights_insert_own" on public.highlights
  for insert with check (auth.uid() = user_id);

drop policy if exists "highlights_update_own" on public.highlights;
create policy "highlights_update_own" on public.highlights
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists "highlights_delete_own" on public.highlights;
create policy "highlights_delete_own" on public.highlights
  for delete using (auth.uid() = user_id);

-- -----------------------------------------------------------------------------
-- 5. Drafts (maps to IndexedDB meta key 'drafts')
-- -----------------------------------------------------------------------------
create table if not exists public.drafts (
  user_id     uuid not null references auth.users(id) on delete cascade,
  id          text not null,
  ts          bigint not null,
  text        text not null default '',
  mood        text not null default 'neutral',
  mc          text not null default '',
  media       jsonb not null default '[]'::jsonb,
  extras      jsonb not null default '[]'::jsonb,
  device_id   text,
  deleted_at  timestamptz,
  updated_at  timestamptz not null default timezone('utc', now()),
  primary key (user_id, id)
);

create index if not exists idx_drafts_user_updated on public.drafts (user_id, updated_at desc);

drop trigger if exists trg_drafts_updated_at on public.drafts;
create trigger trg_drafts_updated_at
  before insert or update on public.drafts
  for each row execute function public.handle_updated_at();

alter table public.drafts enable row level security;
revoke all on public.drafts from anon;
grant select, insert, update, delete on public.drafts to authenticated;

drop policy if exists "drafts_select_own" on public.drafts;
create policy "drafts_select_own" on public.drafts
  for select using (auth.uid() = user_id);

drop policy if exists "drafts_insert_own" on public.drafts;
create policy "drafts_insert_own" on public.drafts
  for insert with check (auth.uid() = user_id);

drop policy if exists "drafts_update_own" on public.drafts;
create policy "drafts_update_own" on public.drafts
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists "drafts_delete_own" on public.drafts;
create policy "drafts_delete_own" on public.drafts
  for delete using (auth.uid() = user_id);

-- -----------------------------------------------------------------------------
-- 6. User Settings (theme, accent, lang, mood names/colors/icons, wallpaper, active preset)
-- -----------------------------------------------------------------------------
create table if not exists public.user_settings (
  user_id      uuid primary key references auth.users(id) on delete cascade,
  theme        text not null default 'light',
  accent       text not null default '#e07a5f',
  lang         text not null default 'en',
  mn           jsonb not null default '{}'::jsonb, -- { moodKey: customName }
  mcol         jsonb not null default '{}'::jsonb, -- { moodKey: '#rrggbb' }
  mi           jsonb not null default '{}'::jsonb, -- { moodKey: { path, mime, size, hash } }
  wallpaper    jsonb,                              -- { media: {...}, zoom, opacity, x, y } | null
  cust_active  text,
  device_id    text,
  updated_at   timestamptz not null default timezone('utc', now())
);

drop trigger if exists trg_user_settings_updated_at on public.user_settings;
create trigger trg_user_settings_updated_at
  before insert or update on public.user_settings
  for each row execute function public.handle_updated_at();

alter table public.user_settings enable row level security;
revoke all on public.user_settings from anon;
grant select, insert, update, delete on public.user_settings to authenticated;

drop policy if exists "user_settings_select_own" on public.user_settings;
create policy "user_settings_select_own" on public.user_settings
  for select using (auth.uid() = user_id);

drop policy if exists "user_settings_insert_own" on public.user_settings;
create policy "user_settings_insert_own" on public.user_settings
  for insert with check (auth.uid() = user_id);

drop policy if exists "user_settings_update_own" on public.user_settings;
create policy "user_settings_update_own" on public.user_settings
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists "user_settings_delete_own" on public.user_settings;
create policy "user_settings_delete_own" on public.user_settings
  for delete using (auth.uid() = user_id);

-- -----------------------------------------------------------------------------
-- 7. Customization Presets (maps to IndexedDB meta key 'custPresets')
-- -----------------------------------------------------------------------------
create table if not exists public.customization_presets (
  user_id     uuid not null references auth.users(id) on delete cascade,
  id          text not null,
  name        text not null,
  created     bigint not null,
  updated     bigint not null,
  data        jsonb not null default '{}'::jsonb,
  device_id   text,
  deleted_at  timestamptz,
  updated_at  timestamptz not null default timezone('utc', now()),
  primary key (user_id, id)
);

create index if not exists idx_cust_presets_user_updated on public.customization_presets (user_id, updated_at desc);

drop trigger if exists trg_cust_presets_updated_at on public.customization_presets;
create trigger trg_cust_presets_updated_at
  before insert or update on public.customization_presets
  for each row execute function public.handle_updated_at();

alter table public.customization_presets enable row level security;
revoke all on public.customization_presets from anon;
grant select, insert, update, delete on public.customization_presets to authenticated;

drop policy if exists "cust_presets_select_own" on public.customization_presets;
create policy "cust_presets_select_own" on public.customization_presets
  for select using (auth.uid() = user_id);

drop policy if exists "cust_presets_insert_own" on public.customization_presets;
create policy "cust_presets_insert_own" on public.customization_presets
  for insert with check (auth.uid() = user_id);

drop policy if exists "cust_presets_update_own" on public.customization_presets;
create policy "cust_presets_update_own" on public.customization_presets
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists "cust_presets_delete_own" on public.customization_presets;
create policy "cust_presets_delete_own" on public.customization_presets
  for delete using (auth.uid() = user_id);

-- -----------------------------------------------------------------------------
-- 8. Private Storage Bucket for photos, videos, voice notes, avatars, banners,
--    highlight covers/items, mood icons, and wallpapers
-- -----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit)
values ('diary-media', 'diary-media', false, 52428800) -- 50 MB per object
on conflict (id) do update set public = false;

drop policy if exists "diary_media_select_own" on storage.objects;
create policy "diary_media_select_own" on storage.objects
  for select to authenticated
  using (bucket_id = 'diary-media' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists "diary_media_insert_own" on storage.objects;
create policy "diary_media_insert_own" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'diary-media' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists "diary_media_update_own" on storage.objects;
create policy "diary_media_update_own" on storage.objects
  for update to authenticated
  using (bucket_id = 'diary-media' and (storage.foldername(name))[1] = auth.uid()::text)
  with check (bucket_id = 'diary-media' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists "diary_media_delete_own" on storage.objects;
create policy "diary_media_delete_own" on storage.objects
  for delete to authenticated
  using (bucket_id = 'diary-media' and (storage.foldername(name))[1] = auth.uid()::text);

-- -----------------------------------------------------------------------------
-- 9. Realtime Publication (enables instant sync across iPad / Samsung / desktop)
-- -----------------------------------------------------------------------------
alter table public.posts replica identity full;
alter table public.profiles replica identity full;
alter table public.highlights replica identity full;
alter table public.drafts replica identity full;
alter table public.user_settings replica identity full;
alter table public.customization_presets replica identity full;

do $$
declare
  t text;
begin
  foreach t in array array['posts','profiles','highlights','drafts','user_settings','customization_presets'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;
