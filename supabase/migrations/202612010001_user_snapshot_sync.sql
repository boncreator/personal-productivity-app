-- Keep the existing normalized schema intact while the app migrates its local
-- Dexie stores. A user snapshot preserves the exact local backup format.
create table if not exists public.user_snapshots (
  user_id uuid primary key references auth.users(id) on delete cascade,
  revision bigint not null default 1 check (revision > 0),
  payload jsonb not null,
  source_key text not null,
  source_hash text not null check (source_hash ~ '^[0-9a-f]{64}$'),
  updated_at timestamptz not null default now(),
  check (jsonb_typeof(payload) = 'object')
);

create table if not exists public.user_snapshot_imports (
  user_id uuid not null references auth.users(id) on delete cascade,
  request_id uuid not null,
  source_key text not null,
  source_hash text not null check (source_hash ~ '^[0-9a-f]{64}$'),
  base_revision bigint not null check (base_revision >= 0),
  result_revision bigint not null check (result_revision > 0),
  record_counts jsonb not null,
  verification_status text not null default 'pending' check (verification_status in ('pending','verified')),
  verified_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (user_id, request_id),
  check ((verification_status = 'verified') = (verified_at is not null))
);

alter table public.user_snapshots enable row level security;
alter table public.user_snapshot_imports enable row level security;
create policy user_snapshots_read_own on public.user_snapshots for select using (user_id = auth.uid());
create policy user_snapshot_imports_read_own on public.user_snapshot_imports for select using (user_id = auth.uid());
revoke all privileges on public.user_snapshots, public.user_snapshot_imports from public, anon, authenticated;
grant select on public.user_snapshots, public.user_snapshot_imports to authenticated;
grant all privileges on public.user_snapshots, public.user_snapshot_imports to service_role;

create or replace function public.get_my_snapshot()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_user_id uuid := auth.uid();
  v_snapshot public.user_snapshots%rowtype;
begin
  if v_user_id is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  select * into v_snapshot from public.user_snapshots where user_id = v_user_id;
  if not found then return jsonb_build_object('revision', 0, 'payload', null, 'updatedAt', null); end if;
  return jsonb_build_object(
    'revision', v_snapshot.revision,
    'payload', v_snapshot.payload,
    'updatedAt', v_snapshot.updated_at
  );
end;
$$;

create or replace function public.save_my_snapshot(
  p_base_revision bigint,
  p_payload jsonb,
  p_request_id uuid,
  p_source_key text,
  p_source_hash text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_user_id uuid := auth.uid();
  v_current public.user_snapshots%rowtype;
  v_existing public.user_snapshot_imports%rowtype;
  v_next_revision bigint;
  v_counts jsonb;
begin
  if v_user_id is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  if p_base_revision is null or p_base_revision < 0 then raise exception 'Invalid base revision' using errcode = '22023'; end if;
  if p_request_id is null or p_source_key is null or length(p_source_key) not between 1 and 100 then
    raise exception 'Invalid sync identity' using errcode = '22023';
  end if;
  if p_source_hash is null or p_source_hash !~ '^[0-9a-f]{64}$' then raise exception 'Invalid snapshot hash' using errcode = '22023'; end if;
  if p_payload is null or jsonb_typeof(p_payload) <> 'object'
     or jsonb_typeof(p_payload->'activities') <> 'array'
     or jsonb_typeof(p_payload->'records') <> 'array'
     or jsonb_typeof(p_payload->'entries') <> 'array'
     or jsonb_typeof(p_payload->'settings') <> 'array'
     or octet_length(p_payload::text) > 2000000 then
    raise exception 'Invalid or oversized local data snapshot' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_user_id::text, 0));

  select * into v_existing from public.user_snapshot_imports
    where user_id = v_user_id and request_id = p_request_id;
  if found then
    if v_existing.source_hash <> p_source_hash then raise exception 'Sync request ID was reused with different data' using errcode = '22023'; end if;
    select * into v_current from public.user_snapshots where user_id = v_user_id;
    return jsonb_build_object('status', 'saved', 'revision', v_current.revision, 'payload', v_current.payload);
  end if;

  select * into v_current from public.user_snapshots where user_id = v_user_id for update;
  if not found then
    if p_base_revision <> 0 then
      return jsonb_build_object('status', 'conflict', 'revision', 0, 'payload', null);
    end if;
    v_next_revision := 1;
  else
    if v_current.revision <> p_base_revision then
      return jsonb_build_object('status', 'conflict', 'revision', v_current.revision, 'payload', v_current.payload);
    end if;
    v_next_revision := v_current.revision + 1;
  end if;

  v_counts := jsonb_build_object(
    'activities', jsonb_array_length(p_payload->'activities'),
    'records', jsonb_array_length(p_payload->'records'),
    'entries', jsonb_array_length(p_payload->'entries'),
    'settings', jsonb_array_length(p_payload->'settings')
  );
  insert into public.user_snapshots(user_id, revision, payload, source_key, source_hash, updated_at)
    values (v_user_id, v_next_revision, p_payload, p_source_key, p_source_hash, clock_timestamp())
    on conflict (user_id) do update set
      revision = excluded.revision,
      payload = excluded.payload,
      source_key = excluded.source_key,
      source_hash = excluded.source_hash,
      updated_at = excluded.updated_at;
  insert into public.user_snapshot_imports(user_id, request_id, source_key, source_hash, base_revision, result_revision, record_counts)
    values (v_user_id, p_request_id, p_source_key, p_source_hash, p_base_revision, v_next_revision, v_counts);
  select * into v_current from public.user_snapshots where user_id = v_user_id;
  return jsonb_build_object('status', 'saved', 'revision', v_current.revision, 'payload', v_current.payload);
end;
$$;

create or replace function public.verify_my_snapshot_import(p_request_id uuid, p_readback_hash text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_user_id uuid := auth.uid();
  v_expected_hash text;
begin
  if v_user_id is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  select source_hash into v_expected_hash from public.user_snapshot_imports
    where user_id = v_user_id and request_id = p_request_id for update;
  if not found then raise exception 'Snapshot import was not found' using errcode = 'P0002'; end if;
  if v_expected_hash is distinct from p_readback_hash then raise exception 'Snapshot readback hash did not match' using errcode = '22000'; end if;
  update public.user_snapshot_imports set verification_status = 'verified', verified_at = clock_timestamp()
    where user_id = v_user_id and request_id = p_request_id;
  return true;
end;
$$;

revoke all on function public.get_my_snapshot() from public, anon;
revoke all on function public.save_my_snapshot(bigint, jsonb, uuid, text, text) from public, anon;
revoke all on function public.verify_my_snapshot_import(uuid, text) from public, anon;
grant execute on function public.get_my_snapshot() to authenticated;
grant execute on function public.save_my_snapshot(bigint, jsonb, uuid, text, text) to authenticated;
grant execute on function public.verify_my_snapshot_import(uuid, text) to authenticated;
