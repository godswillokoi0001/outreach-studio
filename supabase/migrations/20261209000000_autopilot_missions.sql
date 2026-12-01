-- ============================================================================
-- Autopilot Missions: durable queue for the "set it & go sleep" engine
-- Idempotent: safe to run more than once.
-- ============================================================================

create table if not exists public.autopilot_missions (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null,
  title text not null,
  goal text not null,
  status text not null default 'running',
  config jsonb not null default '{}'::jsonb,
  total_items integer not null default 0,
  completed_items integer not null default 0,
  auto_repaired_items integer not null default 0,
  held_items integer not null default 0,
  failed_items integer not null default 0,
  paused_until timestamptz,
  last_activity_log text,
  activity_feed jsonb not null default '[]'::jsonb,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  updated_at timestamptz not null default now()
);

create index if not exists autopilot_missions_owner_idx
  on public.autopilot_missions (owner_id, status, updated_at desc);

create table if not exists public.autopilot_mission_items (
  id uuid primary key default gen_random_uuid(),
  mission_id uuid not null references public.autopilot_missions(id) on delete cascade,
  owner_id text not null,
  lead_id text,
  message_id text,
  status text not null default 'queued',
  current_step text,
  attempts integer not null default 0,
  repair_attempts integer not null default 0,
  next_retry_at timestamptz,
  processing_started_at timestamptz,
  last_error text,
  outcome_summary text,
  updated_at timestamptz not null default now()
);

create index if not exists autopilot_items_owner_idx
  on public.autopilot_mission_items (owner_id, mission_id);

-- Claim path: only queued rows are scanned, retries ordered by readiness.
create index if not exists autopilot_items_queued_idx
  on public.autopilot_mission_items (mission_id, status, next_retry_at)
  where status = 'queued';

create index if not exists autopilot_items_processing_idx
  on public.autopilot_mission_items (processing_started_at)
  where status = 'processing';

-- Constrain the small status vocabularies without breaking older rows.
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'autopilot_missions_status_check') then
    alter table public.autopilot_missions
      add constraint autopilot_missions_status_check
      check (status in ('running', 'cooling_down', 'paused', 'completed', 'stopped'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'autopilot_missions_goal_check') then
    alter table public.autopilot_missions
      add constraint autopilot_missions_goal_check
      check (goal in ('research_only', 'research_and_rewrite', 'full_to_approved', 'full_to_scheduled'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'autopilot_items_status_check') then
    alter table public.autopilot_mission_items
      add constraint autopilot_items_status_check
      check (status in ('queued', 'processing', 'completed', 'held', 'failed', 'skipped'));
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Atomic, self-healing claim. Stale 'processing' rows (a crashed serverless
-- call) are released first, then up to p_limit rows are claimed with
-- FOR UPDATE SKIP LOCKED so a browser tick and a cron tick can never process
-- the same lead twice.
-- ---------------------------------------------------------------------------
create or replace function public.claim_autopilot_items(
  p_mission_id uuid,
  p_limit integer default 2,
  p_now timestamptz default now()
)
returns setof public.autopilot_mission_items
language plpgsql
security definer
set search_path = public
as $$
declare
  lim integer := greatest(1, least(coalesce(p_limit, 2), 3));
begin
  -- Signed-in callers may only claim their own mission; the service-role cron
  -- worker has no auth.uid() and is allowed through.
  if auth.uid() is not null and not exists (
    select 1 from public.autopilot_missions m
     where m.id = p_mission_id and m.owner_id = auth.uid()::text
  ) then
    return;
  end if;

  update public.autopilot_mission_items
     set status = 'queued',
         processing_started_at = null,
         next_retry_at = p_now,
         last_error = coalesce(last_error, 'Recovered after a stale worker lock.'),
         updated_at = p_now
   where mission_id = p_mission_id
     and status = 'processing'
     and (processing_started_at is null or processing_started_at < p_now - interval '3 minutes');

  return query
  with picked as (
    select id
      from public.autopilot_mission_items
     where mission_id = p_mission_id
       and status = 'queued'
       and (next_retry_at is null or next_retry_at <= p_now)
     order by updated_at asc
     limit lim
     for update skip locked
  )
  update public.autopilot_mission_items item
     set status = 'processing',
         processing_started_at = p_now,
         updated_at = p_now
    from picked
   where item.id = picked.id
  returning item.*;
end;
$$;

grant execute on function public.claim_autopilot_items(uuid, integer, timestamptz) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Row level security: each owner only sees their own missions. The cron worker
-- uses the service role, which bypasses RLS by design.
-- ---------------------------------------------------------------------------
alter table public.autopilot_missions enable row level security;
alter table public.autopilot_mission_items enable row level security;

drop policy if exists autopilot_missions_owner_select on public.autopilot_missions;
create policy autopilot_missions_owner_select on public.autopilot_missions
  for select using (owner_id = auth.uid()::text);

drop policy if exists autopilot_missions_owner_write on public.autopilot_missions;
create policy autopilot_missions_owner_write on public.autopilot_missions
  for all using (owner_id = auth.uid()::text)
  with check (owner_id = auth.uid()::text);

drop policy if exists autopilot_items_owner_select on public.autopilot_mission_items;
create policy autopilot_items_owner_select on public.autopilot_mission_items
  for select using (owner_id = auth.uid()::text);

drop policy if exists autopilot_items_owner_write on public.autopilot_mission_items;
create policy autopilot_items_owner_write on public.autopilot_mission_items
  for all using (owner_id = auth.uid()::text)
  with check (owner_id = auth.uid()::text);
