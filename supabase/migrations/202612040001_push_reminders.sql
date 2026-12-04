create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;
create extension if not exists supabase_vault with schema vault;

create table if not exists public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  endpoint text not null unique check (length(endpoint) between 1 and 4096),
  p256dh text not null check (length(p256dh) between 1 and 256),
  auth text not null check (length(auth) between 1 and 256),
  timezone text not null check (length(timezone) between 1 and 100),
  schedule jsonb not null default '[]'::jsonb check (jsonb_typeof(schedule) = 'array'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists push_subscriptions_user_idx
  on public.push_subscriptions(user_id);

create table if not exists public.push_reminder_deliveries (
  subscription_id uuid not null references public.push_subscriptions(id) on delete cascade,
  activity_id text not null,
  local_date date not null,
  sent_at timestamptz not null default now(),
  primary key (subscription_id, activity_id, local_date)
);

alter table public.push_subscriptions enable row level security;
alter table public.push_reminder_deliveries enable row level security;
revoke all privileges on public.push_subscriptions from public, anon, authenticated;
revoke all privileges on public.push_reminder_deliveries from public, anon, authenticated;
grant all privileges on public.push_subscriptions to service_role;
grant all privileges on public.push_reminder_deliveries to service_role;

create or replace function public.invoke_push_reminder_delivery()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  project_url text;
  cron_secret text;
begin
  select decrypted_secret into project_url
  from vault.decrypted_secrets
  where name = 'push_project_url'
  limit 1;

  select decrypted_secret into cron_secret
  from vault.decrypted_secrets
  where name = 'push_cron_secret'
  limit 1;

  if project_url is null or cron_secret is null then
    return;
  end if;

  perform net.http_post(
    url := rtrim(project_url, '/') || '/functions/v1/send-push-reminders',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', cron_secret
    ),
    body := '{}'::jsonb
  );
end;
$$;

revoke all on function public.invoke_push_reminder_delivery() from public, anon, authenticated;
grant execute on function public.invoke_push_reminder_delivery() to service_role;

do $$
declare
  existing_job record;
begin
  for existing_job in
    select jobid
    from cron.job
    where jobname in ('push-reminders-every-minute', 'push-reminders-cleanup')
  loop
    perform cron.unschedule(existing_job.jobid);
  end loop;

  perform cron.schedule(
    'push-reminders-every-minute',
    '* * * * *',
    'select public.invoke_push_reminder_delivery();'
  );

  perform cron.schedule(
    'push-reminders-cleanup',
    '25 0 * * *',
    'delete from public.push_reminder_deliveries where local_date < current_date - 30;'
  );
end;
$$;
