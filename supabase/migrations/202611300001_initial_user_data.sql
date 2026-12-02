-- Additive initial cloud schema. This migration does not touch or delete local data.
create extension if not exists pgcrypto;

create table if not exists public.profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table if not exists public.user_preferences (
  user_id uuid primary key references auth.users(id) on delete cascade,
  time_zone text not null default 'UTC',
  theme text not null default 'dark' check (theme in ('dark','light','system')),
  coaching_enabled boolean not null default true,
  coaching_frequency text not null default 'weekly' check (coaching_frequency in ('off','weekly','monthly')),
  notification_preferences jsonb not null default '{}'::jsonb,
  routine_preferences jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
create table if not exists public.routines (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null default 'Weekly routine',
  status text not null default 'draft' check (status in ('draft','active','archived')),
  source text not null default 'user' check (source in ('user','onboarding','local_migration','ai')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id,user_id)
);
create unique index if not exists routines_one_active_per_user on public.routines(user_id) where status='active';
create table if not exists public.routine_activities (
  id uuid primary key default gen_random_uuid(),
  routine_id uuid not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null check (length(title) between 1 and 200),
  description text not null default '',
  day_of_week smallint not null check (day_of_week between 1 and 7),
  start_time time,
  end_time time,
  duration_minutes integer check (duration_minutes is null or duration_minutes between 1 and 1440),
  category text not null default 'personal',
  priority smallint not null default 3 check (priority between 1 and 5),
  fixed boolean not null default false,
  recurrence jsonb not null default '{"frequency":"weekly"}'::jsonb,
  notes text not null default '',
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (routine_id,user_id) references public.routines(id,user_id) on delete cascade,
  unique (id,user_id),
  check (end_time is null or start_time is null or end_time > start_time)
);
create index if not exists routine_activities_owner_day on public.routine_activities(user_id,routine_id,day_of_week,start_time);
create table if not exists public.activity_completions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  activity_id uuid not null,
  occurrence_date date not null,
  status text not null check (status in ('completed','missed','skipped','minimum')),
  completed_at timestamptz,
  duration_minutes integer check (duration_minutes is null or duration_minutes > 0),
  notes text not null default '',
  updated_at timestamptz not null default now(),
  unique(user_id,activity_id,occurrence_date),
  foreign key (activity_id,user_id) references public.routine_activities(id,user_id) on delete cascade
);
create index if not exists activity_completions_owner_date on public.activity_completions(user_id,occurrence_date);
create table if not exists public.goals (
  id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade,
  title text not null check(length(title) between 1 and 200), description text not null default '',
  target jsonb not null default '{}'::jsonb, status text not null default 'active' check(status in ('active','paused','completed','archived')),
  due_date date, created_at timestamptz not null default now(), updated_at timestamptz not null default now(), unique(id,user_id)
);
create table if not exists public.habits (
  id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade,
  title text not null check(length(title) between 1 and 200), recurrence jsonb not null default '{"frequency":"daily"}'::jsonb,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), unique(id,user_id)
);
create table if not exists public.habit_completions (
  id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade,
  habit_id uuid not null, occurrence_date date not null,
  completed boolean not null, notes text not null default '', updated_at timestamptz not null default now(), unique(user_id,habit_id,occurrence_date),
  foreign key(habit_id,user_id) references public.habits(id,user_id) on delete cascade
);
create table if not exists public.projects (
  id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade,
  title text not null check(length(title) between 1 and 200), description text not null default '', status text not null default 'active',
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), unique(id,user_id)
);
create table if not exists public.project_milestones (
  id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade,
  project_id uuid not null, title text not null, due_date date,
  completed_at timestamptz, sort_order integer not null default 0, updated_at timestamptz not null default now(),
  foreign key(project_id,user_id) references public.projects(id,user_id) on delete cascade
);
create table if not exists public.journal_entries (
  id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade,
  entry_date date not null, body text not null default '', mood text, created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create table if not exists public.weekly_reviews (
  id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade,
  week_start date not null, answers jsonb not null default '{}'::jsonb, created_at timestamptz not null default now(), updated_at timestamptz not null default now(), unique(user_id,week_start)
);
create table if not exists public.ai_recommendations (
  id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade,
  title text not null, explanation text not null, observations jsonb not null default '[]'::jsonb,
  proposed_action jsonb not null default '{}'::jsonb, expected_benefit text not null default '',
  status text not null default 'pending' check(status in ('pending','accepted','rejected','dismissed')),
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create table if not exists public.ai_conversations (
  id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade,
  title text not null default '', created_at timestamptz not null default now(), updated_at timestamptz not null default now(), unique(id,user_id)
);
create table if not exists public.ai_messages (
  id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade,
  conversation_id uuid not null,
  role text not null check(role in ('user','assistant')), content text not null, created_at timestamptz not null default now(),
  foreign key(conversation_id,user_id) references public.ai_conversations(id,user_id) on delete cascade
);
create table if not exists public.routine_drafts (
  id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade,
  routine_id uuid, draft jsonb not null,
  status text not null default 'pending' check(status in ('pending','approved','rejected')), created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  foreign key(routine_id,user_id) references public.routines(id,user_id) on delete cascade
);
create table if not exists public.local_migrations (
  id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade,
  source_key text not null, payload_hash text not null, status text not null default 'started' check(status in ('started','verified','completed')),
  counts jsonb not null default '{}'::jsonb, created_at timestamptz not null default now(), updated_at timestamptz not null default now(), unique(user_id,source_key)
);
create table if not exists public.ai_usage (
  id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade,
  task text not null, idempotency_key text not null, created_at timestamptz not null default now(), unique(user_id,idempotency_key)
);

-- Every user-owned table is isolated by auth.uid(); owner_id cannot be changed by clients.
do $$ declare t text; begin
  foreach t in array array['profiles','user_preferences','routines','routine_activities','activity_completions','goals','habits','habit_completions','projects','project_milestones','journal_entries','weekly_reviews','ai_recommendations','ai_conversations','ai_messages','routine_drafts','local_migrations','ai_usage'] loop
    execute format('alter table public.%I enable row level security',t);
    execute format('drop policy if exists owner_all on public.%I',t);
    execute format('create policy owner_all on public.%I for all using (user_id = auth.uid()) with check (user_id = auth.uid())',t);
  end loop;
end $$;

create or replace function public.create_user_profile()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles(user_id,display_name) values(new.id,coalesce(new.raw_user_meta_data->>'display_name','')) on conflict(user_id) do nothing;
  insert into public.user_preferences(user_id) values(new.id) on conflict(user_id) do nothing;
  return new;
end $$;
drop trigger if exists on_auth_user_created_profile on auth.users;
create trigger on_auth_user_created_profile after insert on auth.users for each row execute function public.create_user_profile();
