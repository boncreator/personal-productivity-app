-- Provider failures should not consume a successful-request allowance.
-- Keep counting their observed token usage, while request caps count only
-- in-flight or completed requests.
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

  update public.ai_usage
  set request_status = 'cancelled', error_code = 'stale_reservation',
      prompt_tokens = 0, completion_tokens = 0, total_tokens = 0
  where user_id = p_user_id and task = p_task and request_status = 'reserved'
    and created_at < now() - interval '3 minutes';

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
    select count(*) filter (where request_status in ('reserved','completed')),
      coalesce(sum(case when request_status = 'reserved'
        then estimated_max_tokens else coalesce(total_tokens, 0) end), 0)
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

revoke all on function public.reserve_ai_request(uuid, uuid, text, text, text, text, text, bigint) from public, anon, authenticated;
grant execute on function public.reserve_ai_request(uuid, uuid, text, text, text, text, text, bigint) to service_role;
