-- User-owned in-app notification records. Push delivery is intentionally out of scope.
-- Depends on the sync trigger functions and read-only client policy introduced in migration 002.
create table if not exists public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  notification_type text not null check (length(notification_type) between 1 and 80),
  title text not null check (length(title) between 1 and 200),
  message text not null default '' check (length(message) <= 4000),
  read_at timestamptz,
  related_record_type text,
  related_record_id uuid,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  revision bigint not null default 1 check (revision > 0),
  last_mutation_id uuid,
  sync_updated_at timestamptz not null default now(),
  check ((related_record_type is null) = (related_record_id is null))
);

create index if not exists notifications_owner_created_idx
  on public.notifications(user_id, created_at desc, id desc);
create index if not exists notifications_owner_unread_idx
  on public.notifications(user_id, created_at desc, id desc) where read_at is null;

create trigger notifications_sync_revision
  before insert or update on public.notifications
  for each row execute function public.bump_sync_revision();
create trigger notifications_sync_tombstone
  after delete on public.notifications
  for each row execute function public.capture_sync_tombstone();
create trigger notifications_sync_clear_tombstone
  after insert on public.notifications
  for each row execute function public.clear_sync_tombstone();

alter table public.notifications enable row level security;
create policy notifications_read_own on public.notifications
  for select using (user_id = auth.uid());

-- Writes, including marking an item read, remain server-controlled until the app has
-- a validated authenticated write endpoint. No push provider/permission is configured.
revoke all privileges on public.notifications from public, anon, authenticated;
grant select on public.notifications to authenticated;
grant all privileges on public.notifications to service_role;
