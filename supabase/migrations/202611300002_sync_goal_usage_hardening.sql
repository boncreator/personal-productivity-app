-- Additive hardening for offline sync, local migration, goal history, and AI accounting.
-- The initial migration remains untouched. Existing records are retained.

-- Stable cloud UUIDs remain record identity. Completion rows remain per activity/date occurrence.
do $$
declare t text;
begin
  foreach t in array array[
    'profiles','user_preferences','routines','routine_activities','activity_completions',
    'goals','habits','habit_completions','projects','project_milestones','journal_entries',
    'weekly_reviews','ai_recommendations','ai_conversations','ai_messages','routine_drafts'
  ] loop
    execute format('alter table public.%I add column if not exists revision bigint not null default 1 check (revision > 0)', t);
    execute format('alter table public.%I add column if not exists last_mutation_id uuid', t);
    execute format('alter table public.%I add column if not exists sync_updated_at timestamptz not null default now()', t);
  end loop;
end $$;

-- A future transactional sync RPC sets app.sync_mutation_id before applying a mutation.
create or replace function public.bump_sync_revision()
returns trigger language plpgsql set search_path = '' as $$
declare v_mutation_id text;
begin
  v_mutation_id := nullif(current_setting('app.sync_mutation_id', true), '');
  if tg_op = 'INSERT' then
    new.revision := 1;
    new.sync_updated_at := clock_timestamp();
    if v_mutation_id is not null then new.last_mutation_id := v_mutation_id::uuid;
    else new.last_mutation_id := null;
    end if;
  else
    new.revision := old.revision + 1;
    new.sync_updated_at := clock_timestamp();
    if v_mutation_id is not null then new.last_mutation_id := v_mutation_id::uuid;
    else new.last_mutation_id := old.last_mutation_id;
    end if;
  end if;
  return new;
end;
$$;

create table if not exists public.sync_mutations (
  user_id uuid not null references auth.users(id) on delete cascade,
  mutation_id uuid not null,
  record_type text not null check (record_type in (
    'profiles','user_preferences','routines','routine_activities','activity_completions',
    'goals','habits','habit_completions','projects','project_milestones','journal_entries',
    'weekly_reviews','ai_recommendations','ai_conversations','ai_messages','routine_drafts',
    'goal_milestones','goal_progress','goal_activities'
  )),
  record_id uuid not null,
  operation text not null check (operation in ('upsert','delete')),
  base_revision bigint,
  result_revision bigint,
  payload_hash text,
  outcome text not null default 'received' check (outcome in ('received','applied','conflict','rejected')),
  result jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  processed_at timestamptz,
  primary key (user_id, mutation_id),
  check (base_revision is null or base_revision >= 0),
  check (result_revision is null or result_revision > 0)
);
create index if not exists sync_mutations_owner_created_idx on public.sync_mutations(user_id, created_at desc);
create index if not exists sync_mutations_owner_record_idx on public.sync_mutations(user_id, record_type, record_id, created_at desc);

create table if not exists public.sync_conflicts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  mutation_id uuid not null,
  record_type text not null check (record_type in (
    'profiles','user_preferences','routines','routine_activities','activity_completions',
    'goals','habits','habit_completions','projects','project_milestones','journal_entries',
    'weekly_reviews','ai_recommendations','ai_conversations','ai_messages','routine_drafts',
    'goal_milestones','goal_progress','goal_activities'
  )),
  record_id uuid not null,
  client_base_revision bigint check (client_base_revision is null or client_base_revision >= 0),
  server_revision bigint,
  client_payload jsonb not null default '{}'::jsonb,
  server_snapshot jsonb not null default '{}'::jsonb,
  status text not null default 'open' check (status in ('open','resolved','dismissed')),
  resolution jsonb,
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  unique (user_id, mutation_id),
  foreign key (user_id, mutation_id) references public.sync_mutations(user_id, mutation_id) on delete cascade
);
create index if not exists sync_conflicts_owner_status_idx on public.sync_conflicts(user_id, status, created_at desc);

create table if not exists public.sync_tombstones (
  user_id uuid not null references auth.users(id) on delete cascade,
  record_type text not null check (record_type in (
    'profiles','user_preferences','routines','routine_activities','activity_completions',
    'goals','habits','habit_completions','projects','project_milestones','journal_entries',
    'weekly_reviews','ai_recommendations','ai_conversations','ai_messages','routine_drafts',
    'goal_milestones','goal_progress','goal_activities'
  )),
  record_id uuid not null,
  revision bigint not null check (revision > 0),
  mutation_id uuid,
  deleted_at timestamptz not null default now(),
  primary key (user_id, record_type, record_id),
  foreign key (user_id, mutation_id) references public.sync_mutations(user_id, mutation_id) on delete cascade
);
create index if not exists sync_tombstones_owner_deleted_idx on public.sync_tombstones(user_id, deleted_at);

create table if not exists public.sync_devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  device_key uuid not null,
  cursor jsonb not null default '{}'::jsonb,
  last_seen_at timestamptz not null default now(),
  last_sync_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, device_key)
);
create index if not exists sync_devices_owner_seen_idx on public.sync_devices(user_id, last_seen_at desc);

-- Fixed-purpose trigger writes tombstones; clients never receive write privileges on that table.
create or replace function public.capture_sync_tombstone()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_row jsonb := to_jsonb(old);
  v_user_id uuid;
  v_record_id uuid;
  v_revision bigint;
  v_mutation_id uuid;
  v_mutation_text text;
begin
  v_user_id := (v_row ->> 'user_id')::uuid;
  v_record_id := coalesce(nullif(v_row ->> 'id','')::uuid, v_user_id);
  v_revision := coalesce(nullif(v_row ->> 'revision','')::bigint, 1) + 1;
  -- During auth.users ON DELETE CASCADE, skip transient tombstones; account deletion
  -- removes all owned data and must not leave sync artifacts behind.
  if not exists (select 1 from auth.users u where u.id = v_user_id) then return old; end if;
  v_mutation_text := nullif(current_setting('app.sync_mutation_id', true), '');
  v_mutation_id := case when v_mutation_text is null then null else v_mutation_text::uuid end;
  insert into public.sync_tombstones as existing(user_id, record_type, record_id, revision, mutation_id, deleted_at)
  values (v_user_id, tg_table_name, v_record_id, v_revision, v_mutation_id, clock_timestamp())
  on conflict (user_id, record_type, record_id) do update
    set revision = greatest(existing.revision + 1, excluded.revision),
        mutation_id = excluded.mutation_id,
        deleted_at = excluded.deleted_at;
  return old;
end;
$$;

-- Recreating a stable UUID deliberately clears its stale tombstone.
create or replace function public.clear_sync_tombstone()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_row jsonb := to_jsonb(new);
  v_user_id uuid;
  v_record_id uuid;
begin
  v_user_id := (v_row ->> 'user_id')::uuid;
  v_record_id := coalesce(nullif(v_row ->> 'id','')::uuid, v_user_id);
  delete from public.sync_tombstones
  where user_id = v_user_id and record_type = tg_table_name and record_id = v_record_id;
  return new;
end;
$$;

do $$
declare t text;
begin
  foreach t in array array[
    'profiles','user_preferences','routines','routine_activities','activity_completions',
    'goals','habits','habit_completions','projects','project_milestones','journal_entries',
    'weekly_reviews','ai_recommendations','ai_conversations','ai_messages','routine_drafts'
  ] loop
    execute format('drop trigger if exists sync_revision on public.%I', t);
    execute format('create trigger sync_revision before insert or update on public.%I for each row execute function public.bump_sync_revision()', t);
    execute format('drop trigger if exists sync_tombstone on public.%I', t);
    execute format('create trigger sync_tombstone after delete on public.%I for each row execute function public.capture_sync_tombstone()', t);
    execute format('drop trigger if exists sync_clear_tombstone on public.%I', t);
    execute format('create trigger sync_clear_tombstone after insert on public.%I for each row execute function public.clear_sync_tombstone()', t);
  end loop;
end $$;

-- Goal milestones, dated progress history, and links to weekly activity templates.
create table if not exists public.goal_milestones (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  goal_id uuid not null,
  title text not null check (length(title) between 1 and 200),
  description text not null default '',
  target jsonb not null default '{}'::jsonb,
  due_date date,
  completed_at timestamptz,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (goal_id, user_id) references public.goals(id, user_id) on delete cascade
);
create table if not exists public.goal_progress (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  goal_id uuid not null,
  progress_date date not null,
  value numeric(14,4) not null,
  unit text not null default '',
  notes text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (goal_id, user_id) references public.goals(id, user_id) on delete cascade
);
create table if not exists public.goal_activities (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  goal_id uuid not null,
  activity_id uuid not null,
  created_at timestamptz not null default now(),
  foreign key (goal_id, user_id) references public.goals(id, user_id) on delete cascade,
  foreign key (activity_id, user_id) references public.routine_activities(id, user_id) on delete cascade,
  unique (user_id, goal_id, activity_id)
);

-- Include goal rows in the same revision/tombstone behavior.
do $$
declare t text;
begin
  foreach t in array array['goal_milestones','goal_progress','goal_activities'] loop
    execute format('alter table public.%I add column if not exists revision bigint not null default 1 check (revision > 0)', t);
    execute format('alter table public.%I add column if not exists last_mutation_id uuid', t);
    execute format('alter table public.%I add column if not exists sync_updated_at timestamptz not null default now()', t);
    execute format('create trigger sync_revision before insert or update on public.%I for each row execute function public.bump_sync_revision()', t);
    execute format('create trigger sync_tombstone after delete on public.%I for each row execute function public.capture_sync_tombstone()', t);
    execute format('create trigger sync_clear_tombstone after insert on public.%I for each row execute function public.clear_sync_tombstone()', t);
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists owner_all on public.%I', t);
    execute format('create policy owner_all on public.%I for all using (user_id = auth.uid()) with check (user_id = auth.uid())', t);
  end loop;
end $$;

-- Additional lookup paths. Existing matching owner/day and completion indexes are reused.
create index if not exists routines_owner_updated_idx on public.routines(user_id, updated_at desc);
create index if not exists goals_owner_status_updated_idx on public.goals(user_id, status, updated_at desc);
create index if not exists habits_owner_updated_idx on public.habits(user_id, updated_at desc);
create index if not exists habit_completions_owner_date_idx on public.habit_completions(user_id, occurrence_date desc);
create index if not exists projects_owner_status_updated_idx on public.projects(user_id, status, updated_at desc);
create index if not exists project_milestones_owner_project_sort_idx on public.project_milestones(user_id, project_id, sort_order);
create index if not exists journal_entries_owner_date_idx on public.journal_entries(user_id, entry_date desc);
create index if not exists ai_recommendations_owner_status_created_idx on public.ai_recommendations(user_id, status, created_at desc);
create index if not exists ai_conversations_owner_updated_idx on public.ai_conversations(user_id, updated_at desc);
create index if not exists ai_messages_owner_conversation_created_idx on public.ai_messages(user_id, conversation_id, created_at, id);
create index if not exists routine_drafts_owner_status_created_idx on public.routine_drafts(user_id, status, created_at desc);
create index if not exists goal_milestones_owner_goal_due_idx on public.goal_milestones(user_id, goal_id, due_date, sort_order);
create index if not exists goal_progress_owner_goal_date_idx on public.goal_progress(user_id, goal_id, progress_date desc, created_at desc);
create index if not exists goal_activities_owner_activity_idx on public.goal_activities(user_id, activity_id, goal_id);

-- Per-source-record local ID -> cloud ID mapping. This unique key prevents duplicate imports.
create unique index if not exists local_migrations_owner_id_uidx on public.local_migrations(user_id, id);
alter table public.local_migrations
  add column if not exists verification_state text not null default 'not_started'
    check (verification_state in ('not_started','in_progress','verified','completed','conflict','failed')),
  add column if not exists expected_record_count integer check (expected_record_count is null or expected_record_count >= 0),
  add column if not exists verification_hash text,
  add column if not exists verified_at timestamptz,
  add column if not exists completed_at timestamptz;

create table if not exists public.local_migration_records (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  migration_id uuid not null,
  local_store text not null check (local_store in ('activities','records','entries','settings')),
  local_record_id text not null check (length(local_record_id) between 1 and 500),
  cloud_record_type text not null check (length(cloud_record_type) between 1 and 80),
  cloud_record_id uuid not null,
  source_hash text not null check (length(source_hash) between 1 and 200),
  verified_hash text,
  import_status text not null default 'pending' check (import_status in ('pending','imported','conflict')),
  verification_status text not null default 'pending' check (verification_status in ('pending','verified','mismatch')),
  imported_at timestamptz,
  verified_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (user_id, migration_id) references public.local_migrations(user_id, id) on delete cascade,
  unique (user_id, migration_id, local_store, local_record_id),
  unique (user_id, cloud_record_type, cloud_record_id),
  check (verification_status <> 'verified' or
    (import_status = 'imported' and verified_hash is not null and verified_hash = source_hash and verified_at is not null))
);
create index if not exists local_migration_records_owner_state_idx
  on public.local_migration_records(user_id, migration_id, import_status, verification_status);
alter table public.local_migration_records enable row level security;
create policy local_migration_records_read_own on public.local_migration_records
  for select using (user_id = auth.uid());

-- Freeze mappings during/after verification and require every source record to match.
create or replace function public.guard_local_migration_record()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_user_id uuid;
  v_migration_id uuid;
  v_status text;
begin
  if tg_op = 'UPDATE' and (
    new.user_id <> old.user_id or new.migration_id <> old.migration_id or
    new.local_store <> old.local_store or new.local_record_id <> old.local_record_id
  ) then
    raise exception 'local source identity is immutable';
  end if;
  if tg_op = 'DELETE' then
    v_user_id := old.user_id;
    v_migration_id := old.migration_id;
  else
    v_user_id := new.user_id;
    v_migration_id := new.migration_id;
  end if;
  select m.verification_state into v_status from public.local_migrations m
  where m.user_id = v_user_id and m.id = v_migration_id for update;
  if v_status is null and tg_op = 'DELETE' then return old; end if;
  if v_status is null then raise exception 'local migration record has no parent migration'; end if;
  if v_status <> 'in_progress' then raise exception 'migration mappings can change only while import is in progress'; end if;
  if tg_op = 'DELETE' then return old; else return new; end if;
end;
$$;
create trigger local_migration_records_guard before insert or update or delete
  on public.local_migration_records for each row execute function public.guard_local_migration_record();

create or replace function public.validate_local_migration_completion()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_total bigint; v_verified bigint;
begin
  if tg_op = 'INSERT' then
    if new.verification_state <> 'not_started' then
      raise exception 'new local migrations must begin in not_started state';
    end if;
    return new;
  end if;
  if old.verification_state = 'completed' and new.verification_state <> 'completed' then
    raise exception 'completed local migrations are immutable';
  end if;
  if new.verification_state = 'verified' and old.verification_state not in ('in_progress','verified') then
    raise exception 'a migration must be in progress before verification';
  end if;
  if new.verification_state in ('verified','completed') then
    if new.expected_record_count is null or new.verification_hash is null or new.verified_at is null then
      raise exception 'migration verification metadata is required';
    end if;
    select count(*), count(*) filter (where r.import_status = 'imported'
      and r.verification_status = 'verified' and r.verified_hash = r.source_hash and r.verified_at is not null)
      into v_total, v_verified
      from public.local_migration_records r where r.user_id = new.user_id and r.migration_id = new.id;
    if v_total <> new.expected_record_count or v_verified <> v_total then
      raise exception 'all expected local records must be imported and verified before completion';
    end if;
  end if;
  if new.verification_state = 'completed' and old.verification_state <> 'verified' then
    raise exception 'a migration must be verified before it can be completed';
  end if;
  if new.verification_state = 'completed' and new.completed_at is null then
    raise exception 'completed_at is required';
  end if;
  return new;
end;
$$;
create trigger local_migrations_completion_guard before insert or update on public.local_migrations
  for each row execute function public.validate_local_migration_completion();

-- Ledger/mapping writes are server-only; authenticated owners may inspect their own status.
drop policy if exists owner_all on public.local_migrations;
create policy local_migrations_read_own on public.local_migrations for select using (user_id = auth.uid());
revoke all privileges on public.local_migrations from public, anon, authenticated;
grant select on public.local_migrations to authenticated;
grant all privileges on public.local_migrations to service_role;
revoke all privileges on public.local_migration_records from public, anon, authenticated;
grant select on public.local_migration_records to authenticated;
grant all privileges on public.local_migration_records to service_role;

-- AI usage reservations/results are written only by trusted server code.
alter table public.ai_usage
  add column if not exists request_id uuid not null default gen_random_uuid(),
  add column if not exists provider text,
  add column if not exists model text,
  add column if not exists prompt_tokens bigint,
  add column if not exists completion_tokens bigint,
  add column if not exists total_tokens bigint,
  add column if not exists estimated_cost_micro_usd bigint,
  add column if not exists actual_cost_micro_usd bigint,
  add column if not exists usage_window_start timestamptz,
  add column if not exists usage_window_end timestamptz,
  add column if not exists estimated_max_tokens bigint,
  add column if not exists request_status text not null default 'completed';
create unique index if not exists ai_usage_owner_request_uidx on public.ai_usage(user_id, request_id);
create index if not exists ai_usage_owner_task_window_idx on public.ai_usage(user_id, task, usage_window_start desc);
alter table public.ai_usage add constraint ai_usage_nonnegative_tokens_check check (
  (prompt_tokens is null or prompt_tokens >= 0) and (completion_tokens is null or completion_tokens >= 0) and
  (total_tokens is null or total_tokens >= 0) and (estimated_max_tokens is null or estimated_max_tokens >= 0)
);
alter table public.ai_usage add constraint ai_usage_nonnegative_cost_check check (
  (estimated_cost_micro_usd is null or estimated_cost_micro_usd >= 0) and
  (actual_cost_micro_usd is null or actual_cost_micro_usd >= 0)
);
alter table public.ai_usage add constraint ai_usage_window_check check (
  usage_window_end is null or usage_window_start is null or usage_window_end > usage_window_start
);
alter table public.ai_usage add constraint ai_usage_request_status_check check (
  request_status in ('reserved','completed','failed','cancelled')
);

create table if not exists public.ai_usage_limits (
  user_id uuid not null references auth.users(id) on delete cascade,
  task text not null,
  window_kind text not null check (window_kind in ('hourly','daily','monthly')),
  max_requests integer check (max_requests is null or max_requests >= 0),
  max_tokens bigint check (max_tokens is null or max_tokens >= 0),
  max_cost_micro_usd bigint check (max_cost_micro_usd is null or max_cost_micro_usd >= 0),
  enabled boolean not null default true,
  updated_at timestamptz not null default now(),
  primary key (user_id, task, window_kind)
);
alter table public.ai_usage_limits enable row level security;
create policy ai_usage_limits_read_own on public.ai_usage_limits for select using (user_id = auth.uid());

drop policy if exists owner_all on public.ai_usage;
create policy ai_usage_read_own on public.ai_usage for select using (user_id = auth.uid());
revoke all privileges on public.ai_usage from public, anon, authenticated;
grant select on public.ai_usage to authenticated;
grant all privileges on public.ai_usage to service_role;
revoke all privileges on public.ai_usage_limits from public, anon, authenticated;
grant select on public.ai_usage_limits to authenticated;
grant all privileges on public.ai_usage_limits to service_role;

-- Read-only client sync state until a transactional authenticated sync RPC exists.
do $$ declare t text;
begin
  foreach t in array array['sync_mutations','sync_conflicts','sync_tombstones','sync_devices'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy owner_read_own on public.%I for select using (user_id = auth.uid())', t);
    execute format('revoke all privileges on public.%I from public, anon, authenticated', t);
    execute format('grant select on public.%I to authenticated', t);
    execute format('grant all privileges on public.%I to service_role', t);
  end loop;
end $$;

-- Until a transactional sync RPC is implemented, authenticated clients are read-only.
-- This prevents direct PostgREST writes from bypassing mutation IDs, revision checks,
-- conflict recording, and atomic idempotency. Service-side code must validate auth.uid().
do $$ declare t text;
begin
  foreach t in array array[
    'profiles','user_preferences','routines','routine_activities','activity_completions',
    'goals','habits','habit_completions','projects','project_milestones','journal_entries',
    'weekly_reviews','ai_recommendations','ai_conversations','ai_messages','routine_drafts',
    'goal_milestones','goal_progress','goal_activities'
  ] loop
    execute format('drop policy if exists owner_all on public.%I', t);
    execute format('drop policy if exists owner_read_own on public.%I', t);
    execute format('create policy owner_read_own on public.%I for select using (user_id = auth.uid())', t);
    execute format('revoke all privileges on public.%I from public, anon, authenticated', t);
    execute format('grant select on public.%I to authenticated', t);
    execute format('grant all privileges on public.%I to service_role', t);
  end loop;
end $$;
