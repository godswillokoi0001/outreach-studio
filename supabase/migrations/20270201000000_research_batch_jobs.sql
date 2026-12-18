-- ============================================================================
-- Durable bulk research jobs + server-side success/block Gatekeeper states.
-- Idempotent: safe to run on a database that already has these objects.
-- ============================================================================

create table if not exists public.research_jobs (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null,
  campaign_id text,
  status text not null default 'queued'
    check (status in ('queued', 'running', 'paused', 'completed', 'completed_with_errors', 'cancelled', 'failed')),
  total_items integer not null default 0,
  completed_items integer not null default 0,
  verified_items integer not null default 0,
  skipped_items integer not null default 0,
  failed_items integer not null default 0,
  cancelled_items integer not null default 0,
  last_error text,
  heartbeat_at timestamptz,
  started_at timestamptz,
  finished_at timestamptz,
  cancelled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists research_jobs_owner_idx
  on public.research_jobs (owner_id, created_at desc);
create index if not exists research_jobs_active_idx
  on public.research_jobs (owner_id, status);

-- Only one active (queued / running / paused) job per owner + campaign.
create unique index if not exists research_jobs_one_active_per_campaign
  on public.research_jobs (owner_id, coalesce(campaign_id, ''))
  where status in ('queued', 'running', 'paused');

create table if not exists public.research_job_items (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.research_jobs(id) on delete cascade,
  owner_id text not null,
  lead_id text not null,
  status text not null default 'queued'
    check (status in ('queued', 'processing', 'completed', 'skipped', 'failed', 'cancelled')),
  outcome text,
  attempts integer not null default 0,
  max_attempts integer not null default 5,
  next_attempt_at timestamptz not null default now(),
  claimed_by text,
  claimed_until timestamptz,
  result jsonb,
  error text,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (job_id, lead_id)
);

create index if not exists research_job_items_claim_idx
  on public.research_job_items (job_id, status, next_attempt_at);
create index if not exists research_job_items_owner_idx
  on public.research_job_items (owner_id, status);
create index if not exists research_job_items_lease_idx
  on public.research_job_items (status, claimed_until)
  where status = 'processing';

-- Server-only access, exactly like every other table in this schema.
alter table public.research_jobs enable row level security;
alter table public.research_job_items enable row level security;
revoke all on table public.research_jobs from anon, authenticated;
revoke all on table public.research_job_items from anon, authenticated;
grant all on table public.research_jobs to service_role;
grant all on table public.research_job_items to service_role;

-- Recompute persisted counters and the terminal job state from the item rows.
-- Locks the job row first so two workers finishing at once serialize cleanly.
create or replace function public.refresh_research_job(p_job_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_job public.research_jobs%rowtype;
  v_total integer;
  v_completed integer;
  v_verified integer;
  v_skipped integer;
  v_failed integer;
  v_cancelled integer;
  v_pending integer;
  v_next_status text;
begin
  select * into v_job from public.research_jobs where id = p_job_id for update;
  if not found then
    return;
  end if;

  select
    count(*),
    count(*) filter (where status = 'completed'),
    count(*) filter (where status = 'completed' and outcome = 'verified'),
    count(*) filter (where status = 'skipped'),
    count(*) filter (where status = 'failed'),
    count(*) filter (where status = 'cancelled'),
    count(*) filter (where status in ('queued', 'processing'))
  into v_total, v_completed, v_verified, v_skipped, v_failed, v_cancelled, v_pending
  from public.research_job_items
  where job_id = p_job_id;

  v_next_status := v_job.status;
  if v_job.status not in ('cancelled', 'completed', 'completed_with_errors', 'failed') then
    if v_pending = 0 and v_total > 0 then
      if v_completed + v_skipped = 0 and v_failed > 0 then
        v_next_status := 'failed';
      elsif v_failed > 0 then
        v_next_status := 'completed_with_errors';
      else
        v_next_status := 'completed';
      end if;
    end if;
  end if;

  update public.research_jobs
  set total_items = v_total,
      completed_items = v_completed,
      verified_items = v_verified,
      skipped_items = v_skipped,
      failed_items = v_failed,
      cancelled_items = v_cancelled,
      status = v_next_status,
      finished_at = case
        when v_next_status in ('completed', 'completed_with_errors', 'failed')
          then coalesce(finished_at, now())
        else finished_at
      end,
      updated_at = now()
  where id = p_job_id;
end;
$$;

-- Atomically claim due items with FOR UPDATE SKIP LOCKED + a lease. A dead
-- serverless worker's expired lease is returned to the queue (or failed after
-- max_attempts) before new work is handed out.
create or replace function public.claim_research_job_items(
  p_owner_id text,
  p_job_id uuid,
  p_limit integer default 3,
  p_worker text default 'worker',
  p_lease_ms integer default 120000
)
returns setof public.research_job_items
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
begin
  select status into v_status
  from public.research_jobs
  where id = p_job_id and owner_id = p_owner_id
  for update;

  if not found then
    return;
  end if;
  if v_status in ('cancelled', 'completed', 'completed_with_errors', 'failed', 'paused') then
    return;
  end if;

  -- Recover abandoned leases for this job.
  update public.research_job_items
  set status = case when attempts >= max_attempts then 'failed' else 'queued' end,
      outcome = case when attempts >= max_attempts and outcome is null then 'abandoned' else outcome end,
      error = case
        when attempts >= max_attempts then coalesce(error, 'Worker stopped before finishing this lead.')
        else error
      end,
      next_attempt_at = case
        when attempts >= max_attempts then next_attempt_at
        else now() + (interval '5 seconds' * least(greatest(attempts, 1), 6))
      end,
      finished_at = case when attempts >= max_attempts then now() else finished_at end,
      claimed_by = null,
      claimed_until = null,
      updated_at = now()
  where job_id = p_job_id
    and status = 'processing'
    and claimed_until is not null
    and claimed_until < now();

  update public.research_jobs
  set status = 'running',
      started_at = coalesce(started_at, now()),
      heartbeat_at = now(),
      updated_at = now()
  where id = p_job_id;

  return query
  with due as (
    select id
    from public.research_job_items
    where job_id = p_job_id
      and owner_id = p_owner_id
      and status = 'queued'
      and next_attempt_at <= now()
    order by created_at asc, lead_id asc
    limit greatest(1, least(coalesce(p_limit, 3), 10))
    for update skip locked
  )
  update public.research_job_items i
  set status = 'processing',
      attempts = i.attempts + 1,
      claimed_by = p_worker,
      claimed_until = now() + (greatest(5000, coalesce(p_lease_ms, 120000)) * interval '1 millisecond'),
      started_at = coalesce(i.started_at, now()),
      updated_at = now()
  from due
  where i.id = due.id
  returning i.*;

  perform public.refresh_research_job(p_job_id);
end;
$$;

-- Persist one item's outcome. p_status: completed | skipped | failed | retry.
-- p_outcome: verified | limited_public_info | lead_not_found | ...
create or replace function public.complete_research_job_item(
  p_owner_id text,
  p_item_id uuid,
  p_status text,
  p_outcome text default null,
  p_result jsonb default null,
  p_error text default null,
  p_retry_after_ms integer default null
)
returns public.research_job_items
language plpgsql
security definer
set search_path = public
as $$
declare
  v_item public.research_job_items%rowtype;
  v_job_status text;
  v_next_status text;
  v_base_ms integer;
  v_delay_ms integer;
  v_retry integer;
begin
  select * into v_item
  from public.research_job_items
  where id = p_item_id and owner_id = p_owner_id
  for update;
  if not found then
    return null;
  end if;

  select status into v_job_status from public.research_jobs where id = v_item.job_id;

  if p_status not in ('completed', 'skipped', 'failed', 'retry') then
    p_status := 'failed';
  end if;

  if v_job_status = 'cancelled' and p_status not in ('completed', 'failed') then
    v_next_status := 'cancelled';
  elsif p_status = 'retry' then
    if v_item.attempts >= v_item.max_attempts then
      v_next_status := 'failed';
    else
      v_next_status := 'queued';
    end if;
  else
    v_next_status := p_status;
  end if;

  if p_status = 'retry' and v_next_status = 'queued' then
    v_base_ms := least(300000, 5000 * (2 ^ greatest(v_item.attempts - 1, 0)))::integer;
    v_retry := greatest(2000, least(300000, coalesce(p_retry_after_ms, v_base_ms)));
    -- jitter 0..30% so parallel jobs do not retry in lockstep
    v_delay_ms := v_retry + floor(random() * v_retry * 0.3)::integer;
  end if;

  update public.research_job_items
  set status = v_next_status,
      outcome = case
        when v_next_status in ('completed', 'skipped', 'failed') then coalesce(p_outcome, outcome)
        else outcome
      end,
      result = case when p_result is not null then p_result else result end,
      error = case
        when v_next_status = 'completed' then null
        when v_next_status = 'queued' then coalesce(p_error, error)
        else coalesce(p_error, error)
      end,
      next_attempt_at = case
        when v_next_status = 'queued' then now() + (coalesce(v_delay_ms, 5000) * interval '1 millisecond')
        else next_attempt_at
      end,
      claimed_by = null,
      claimed_until = null,
      finished_at = case when v_next_status in ('completed', 'skipped', 'failed', 'cancelled') then now() else finished_at end,
      updated_at = now()
  where id = p_item_id
  returning * into v_item;

  perform public.refresh_research_job(v_item.job_id);
  return v_item;
end;
$$;

create or replace function public.pause_research_job(p_owner_id text, p_job_id uuid)
returns public.research_jobs
language plpgsql
security definer
set search_path = public
as $$
declare
  v_job public.research_jobs%rowtype;
begin
  update public.research_jobs
  set status = 'paused', heartbeat_at = now(), updated_at = now()
  where id = p_job_id
    and owner_id = p_owner_id
    and status in ('queued', 'running')
  returning * into v_job;

  perform public.refresh_research_job(p_job_id);
  select * into v_job from public.research_jobs where id = p_job_id and owner_id = p_owner_id;
  return v_job;
end;
$$;

create or replace function public.resume_research_job(p_owner_id text, p_job_id uuid)
returns public.research_jobs
language plpgsql
security definer
set search_path = public
as $$
declare
  v_job public.research_jobs%rowtype;
begin
  update public.research_jobs
  set status = 'queued', heartbeat_at = now(), updated_at = now()
  where id = p_job_id
    and owner_id = p_owner_id
    and status = 'paused'
  returning * into v_job;
  select * into v_job from public.research_jobs where id = p_job_id and owner_id = p_owner_id;
  return v_job;
end;
$$;

create or replace function public.cancel_research_job(p_owner_id text, p_job_id uuid)
returns public.research_jobs
language plpgsql
security definer
set search_path = public
as $$
declare
  v_job public.research_jobs%rowtype;
begin
  update public.research_jobs
  set status = 'cancelled',
      cancelled_at = coalesce(cancelled_at, now()),
      finished_at = coalesce(finished_at, now()),
      updated_at = now()
  where id = p_job_id
    and owner_id = p_owner_id
    and status not in ('completed', 'completed_with_errors', 'failed', 'cancelled')
  returning * into v_job;

  update public.research_job_items
  set status = 'cancelled',
      claimed_by = null,
      claimed_until = null,
      finished_at = coalesce(finished_at, now()),
      updated_at = now()
  where job_id = p_job_id
    and owner_id = p_owner_id
    and status in ('queued', 'processing');

  perform public.refresh_research_job(p_job_id);
  select * into v_job from public.research_jobs where id = p_job_id and owner_id = p_owner_id;
  return v_job;
end;
$$;

-- Jobs abandoned mid-run become resumable instead of blocking the campaign
-- forever on the one-active-job unique index.
create or replace function public.recover_abandoned_research_jobs()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer := 0;
begin
  update public.research_jobs
  set status = 'paused', updated_at = now()
  where status = 'running'
    and coalesce(heartbeat_at, started_at, updated_at) < now() - interval '10 minutes';

  get diagnostics v_count = row_count;

  update public.research_job_items
  set status = case when attempts >= max_attempts then 'failed' else 'queued' end,
      outcome = case when attempts >= max_attempts and outcome is null then 'abandoned' else outcome end,
      next_attempt_at = case when attempts >= max_attempts then next_attempt_at else now() end,
      finished_at = case when attempts >= max_attempts then now() else finished_at end,
      claimed_by = null,
      claimed_until = null,
      updated_at = now()
  where status = 'processing'
    and claimed_until is not null
    and claimed_until < now();

  return v_count;
end;
$$;

revoke all on function public.refresh_research_job(uuid) from public, anon, authenticated;
revoke all on function public.claim_research_job_items(text, uuid, integer, text, integer) from public, anon, authenticated;
revoke all on function public.complete_research_job_item(text, uuid, text, text, jsonb, text, integer) from public, anon, authenticated;
revoke all on function public.pause_research_job(text, uuid) from public, anon, authenticated;
revoke all on function public.resume_research_job(text, uuid) from public, anon, authenticated;
revoke all on function public.cancel_research_job(text, uuid) from public, anon, authenticated;
revoke all on function public.recover_abandoned_research_jobs() from public, anon, authenticated;

grant execute on function public.refresh_research_job(uuid) to service_role;
grant execute on function public.claim_research_job_items(text, uuid, integer, text, integer) to service_role;
grant execute on function public.complete_research_job_item(text, uuid, text, text, jsonb, text, integer) to service_role;
grant execute on function public.pause_research_job(text, uuid) to service_role;
grant execute on function public.resume_research_job(text, uuid) to service_role;
grant execute on function public.cancel_research_job(text, uuid) to service_role;
grant execute on function public.recover_abandoned_research_jobs() to service_role;

-- Gatekeeper: add the explicit BLOCK state alongside passed / held / pending.
alter table if exists public.messages
  drop constraint if exists messages_gatekeeper_status_check;
alter table if exists public.messages
  add constraint messages_gatekeeper_status_check
  check (gatekeeper_status is null or gatekeeper_status in ('pending', 'passed', 'held', 'blocked'));

create index if not exists messages_gatekeeper_blocked_idx
  on public.messages (owner_id, gatekeeper_status)
  where gatekeeper_status in ('held', 'blocked');

-- Duplicate-message protection. Only created when existing data is clean, so
-- the migration can never fail on a database that already has duplicate rows.
do $$
begin
  if not exists (
    select 1
    from public.messages
    where status not in ('cancelled', 'failed')
    group by owner_id, lead_id, kind, step
    having count(*) > 1
  ) then
    execute 'create unique index if not exists messages_unique_step_idx
      on public.messages (owner_id, lead_id, kind, step)
      where status not in (''cancelled'', ''failed'')';
  end if;
end $$;

-- Scheduler due-index support (idempotent, cheap).
create index if not exists messages_due_scheduled_idx
  on public.messages (owner_id, status, scheduled_for)
  where status in ('scheduled', 'sending');
