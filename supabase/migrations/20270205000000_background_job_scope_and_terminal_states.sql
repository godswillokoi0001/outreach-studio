-- ============================================================================
-- Background jobs: scope-bound dedupe + honest terminal states.
--
-- ⚠️ NOT APPLIED by the code change that added this file. Apply manually
-- (Supabase SQL editor / migration runner) after review. The application
-- code works honestly before this is applied: the scope key is also stored
-- in payload and dedupe is checked in code, and terminal writes the legacy
-- status constraint rejects fall back to the knowledge row and are merged
-- back on read. This migration makes both guarantees durable in the table.
--
-- What it does:
--   1. Aligns background_jobs columns with what the code writes (the table
--      may have been created by the 20251130 shape, which used integer
--      current_step / percent and a status check that does not allow
--      'succeeded' or 'completed_with_errors', so job writes silently fell
--      back to knowledge rows).
--   2. Adds idempotency_key: hash of owner + job type + sorted target ids
--      + campaigns + instruction, so a different bulk selection is a
--      different job instead of reusing whatever job happens to be active.
--   3. Unique partial index: at most one ACTIVE job per owner+type+scope.
--   4. Status check allowing queued/running/succeeded/
--      completed_with_errors/failed (plus legacy 'completed').
--   5. Server-only RLS, revoking PUBLIC as well as anon/authenticated.
--
-- Idempotent: safe to re-run. No rows are deleted; the only data change is
-- failing older duplicate ACTIVE jobs that share one scope key (they are
-- duplicates of the same work and would block the unique index).
-- ============================================================================

create table if not exists public.background_jobs (
  id text primary key,
  owner_id text not null,
  job_type text not null,
  status text not null default 'queued',
  current_step text not null default '',
  total_steps integer not null default 0,
  progress_pct integer not null default 0,
  estimated_seconds_remaining integer not null default 0,
  steps_json jsonb not null default '[]'::jsonb,
  payload jsonb not null default '{}'::jsonb,
  idempotency_key text,
  result jsonb,
  error_message text,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 1. Column alignment for tables created by older migrations.
alter table public.background_jobs
  add column if not exists total_steps integer not null default 0,
  add column if not exists progress_pct integer not null default 0,
  add column if not exists estimated_seconds_remaining integer not null default 0,
  add column if not exists steps_json jsonb not null default '[]'::jsonb,
  add column if not exists payload jsonb not null default '{}'::jsonb,
  add column if not exists idempotency_key text,
  add column if not exists result jsonb,
  add column if not exists error_message text,
  add column if not exists finished_at timestamptz;

-- current_step was an integer in the 20251130 shape; the code writes the
-- step label text. Convert in place (existing integers become their text).
do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public'
      and table_name = 'background_jobs'
      and column_name = 'current_step'
      and data_type <> 'text'
  ) then
    alter table public.background_jobs
      alter column current_step type text using current_step::text;
    alter table public.background_jobs
      alter column current_step set default '';
  end if;
end $$;

-- Backfill the scope key from payload for jobs created before this column.
update public.background_jobs
set idempotency_key = payload ->> 'idempotencyKey'
where idempotency_key is null
  and payload ? 'idempotencyKey';

-- 2. Fail older duplicate ACTIVE jobs sharing one scope key so the unique
--    index can be created. The newest active job per scope is kept.
update public.background_jobs older
set status = 'failed',
    error_message = 'Superseded duplicate of the same scoped job (migration 20270205000000).',
    finished_at = now(),
    updated_at = now()
where older.status in ('queued', 'running')
  and older.idempotency_key is not null
  and exists (
    select 1 from public.background_jobs newer
    where newer.owner_id = older.owner_id
      and newer.job_type = older.job_type
      and newer.idempotency_key = older.idempotency_key
      and newer.status in ('queued', 'running')
      and (newer.created_at, newer.id) > (older.created_at, older.id)
  );

-- 3. One active job per owner + type + scope. Different selections (different
--    keys) may run concurrently; the same selection can never duplicate.
create unique index if not exists background_jobs_one_active_per_scope
  on public.background_jobs (owner_id, job_type, idempotency_key)
  where idempotency_key is not null and status in ('queued', 'running');

create index if not exists background_jobs_owner_type_created_idx
  on public.background_jobs (owner_id, job_type, created_at desc);

-- 4. Honest terminal states. NOT VALID so pre-existing legacy rows can never
--    fail the migration; the check still applies to every new write. After
--    confirming no legacy statuses remain, optionally run:
--      alter table public.background_jobs
--        validate constraint background_jobs_status_check;
alter table public.background_jobs
  drop constraint if exists background_jobs_status_check;
alter table public.background_jobs
  add constraint background_jobs_status_check
  check (status in ('queued', 'running', 'succeeded', 'completed', 'completed_with_errors', 'failed'))
  not valid;

-- 5. Server-only access (PUBLIC included: anon inherits PUBLIC grants).
alter table public.background_jobs enable row level security;
revoke all on table public.background_jobs from public, anon, authenticated;
grant all on table public.background_jobs to service_role;
