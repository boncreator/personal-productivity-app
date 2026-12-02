-- Server-only AI request reservation and idempotent result storage.
alter table public.ai_usage
  add column if not exists request_hash text,
  add column if not exists result jsonb,
  add column if not exists error_code text;

create or replace function public.seed_ai_usage_limits()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.ai_usage_limits(user_id, task, window_kind, max_requests, max_tokens, enabled)
  values
    (new.id, 'coach', 'daily', 10, 12000, true),
    (new.id, 'coach', 'monthly', 100, 120000, true),
    (new.id, 'routine_draft', 'daily', 3, 12000, true),
    (new.id, 'routine_draft', 'monthly', 20, 60000, true)
  on conflict (user_id, task, window_kind) do nothing;
  return new;
end;
$$;
drop trigger if exists on_auth_user_created_ai_limits on auth.users;
create trigger on_auth_user_created_ai_limits after insert on auth.users
for each row execute function public.seed_ai_usage_limits();
insert into public.ai_usage_limits(user_id, task, window_kind, max_requests, max_tokens, enabled)
select u.id, limits.task, limits.window_kind, limits.max_requests, limits.max_tokens, true
from auth.users u
cross join (values
  ('coach', 'daily', 10, 12000),
  ('coach', 'monthly', 100, 120000),
  ('routine_draft', 'daily', 3, 12000),
  ('routine_draft', 'monthly', 20, 60000)
) as limits(task, window_kind, max_requests, max_tokens)
on conflict (user_id, task, window_kind) do nothing;

create or replace function public.reserve_ai_request(
  p_user_id uuid,
  p_request_id uuid,
  p_idempotency_key text,
  p_request_hash text,
  p_task text,
  p_provider text,
  p_model text,
  p_estimated_tokens bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_existing public.ai_usage%rowtype;
  v_limit record;
  v_start timestamptz;
  v_request_count bigint;
  v_token_count bigint;
begin
  if coalesce(auth.role(), '') <> 'service_role' then raise exception 'Server role required' using errcode = '42501'; end if;
  if p_user_id is null or p_request_id is null or p_idempotency_key is null or length(p_idempotency_key) not between 1 and 100
     or p_request_hash is null or p_request_hash !~ '^[0-9a-f]{64}$'
     or p_task is null or p_task not in ('coach','routine_draft') or p_provider is null or length(p_provider) > 40
     or p_model is null or length(p_model) > 80 or p_estimated_tokens is null or p_estimated_tokens not between 1 and 5000 then
    raise exception 'Invalid AI request reservation' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_task, 0));
  select * into v_existing from public.ai_usage where user_id = p_user_id and idempotency_key = p_idempotency_key for update;
  if found then
    if v_existing.request_hash is distinct from p_request_hash then raise exception 'Idempotency key reused for different input' using errcode = '22023'; end if;
    return jsonb_build_object('status', v_existing.request_status, 'result', v_existing.result, 'request_id', v_existing.request_id, 'existing', true);
  end if;

  for v_limit in select * from public.ai_usage_limits where user_id = p_user_id and task = p_task and enabled order by window_kind loop
    v_start := case v_limit.window_kind
      when 'hourly' then date_trunc('hour', now())
      when 'daily' then date_trunc('day', now())
      else date_trunc('month', now())
    end;
    select count(*), coalesce(sum(case when request_status in ('reserved','failed') then estimated_max_tokens else coalesce(total_tokens, estimated_max_tokens, 0) end), 0)
      into v_request_count, v_token_count
      from public.ai_usage
      where user_id = p_user_id and task = p_task and created_at >= v_start
        and request_status in ('reserved','completed','failed');
    if v_limit.max_requests is not null and v_request_count + 1 > v_limit.max_requests then
      raise exception 'AI request limit reached for this % window', v_limit.window_kind using errcode = 'P0001';
    end if;
    if v_limit.max_tokens is not null and v_token_count + p_estimated_tokens > v_limit.max_tokens then
      raise exception 'AI token limit reached for this % window', v_limit.window_kind using errcode = 'P0001';
    end if;
  end loop;

  insert into public.ai_usage(
    user_id, task, idempotency_key, request_id, provider, model, request_hash,
    usage_window_start, estimated_max_tokens, request_status
  ) values (
    p_user_id, p_task, p_idempotency_key, p_request_id, p_provider, p_model, p_request_hash,
    date_trunc('day', now()), p_estimated_tokens, 'reserved'
  ) returning * into v_existing;
  return jsonb_build_object('status', v_existing.request_status, 'result', null, 'request_id', v_existing.request_id, 'existing', false);
end;
$$;

create or replace function public.finish_ai_request(
  p_user_id uuid,
  p_request_id uuid,
  p_status text,
  p_prompt_tokens bigint,
  p_completion_tokens bigint,
  p_result jsonb,
  p_error_code text default null
)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' then raise exception 'Server role required' using errcode = '42501'; end if;
  if p_status is null or p_status not in ('completed','failed','cancelled')
     or coalesce(p_prompt_tokens, 0) < 0 or coalesce(p_completion_tokens, 0) < 0
     or (p_result is not null and octet_length(p_result::text) > 20000) then
    raise exception 'Invalid AI request result' using errcode = '22023';
  end if;
  update public.ai_usage set
    request_status = p_status,
    prompt_tokens = coalesce(p_prompt_tokens, 0),
    completion_tokens = coalesce(p_completion_tokens, 0),
    total_tokens = coalesce(p_prompt_tokens, 0) + coalesce(p_completion_tokens, 0),
    result = case when p_status = 'completed' then p_result else null end,
    error_code = p_error_code
  where user_id = p_user_id and request_id = p_request_id and request_status = 'reserved';
  if not found then raise exception 'AI request reservation not found or already finalized' using errcode = 'P0002'; end if;
  return true;
end;
$$;

revoke all on function public.reserve_ai_request(uuid, uuid, text, text, text, text, text, bigint) from public, anon, authenticated;
revoke all on function public.finish_ai_request(uuid, uuid, text, bigint, bigint, jsonb, text) from public, anon, authenticated;
grant execute on function public.reserve_ai_request(uuid, uuid, text, text, text, text, text, bigint) to service_role;
grant execute on function public.finish_ai_request(uuid, uuid, text, bigint, bigint, jsonb, text) to service_role;
