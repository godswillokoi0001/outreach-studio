-- ============================================================================
-- Repairs after the Autopilot launch:
--   1. `operator_conversations` is guaranteed to exist with the session columns
--      the client autosave writes (the 400 on POST /api/data).
--   2. Autopilot missions gain `last_error` + `consecutive_failures`, so a
--      crashing tick can pause itself after two failures and explain why.
-- Idempotent: safe to run more than once.
-- ============================================================================

-- 1. Operator conversation memory ------------------------------------------
create table if not exists public.operator_conversations (
  id text primary key,
  owner_id text not null,
  title text not null default '',
  mode text not null default 'agent',
  model text,
  provider_id text,
  messages jsonb not null default '[]'::jsonb,
  contents jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Session timing columns. Added separately so an older table is repaired too.
alter table if exists public.operator_conversations
  add column if not exists started_at timestamptz,
  add column if not exists ended_at timestamptz,
  add column if not exists duration_seconds integer not null default 0;

create index if not exists operator_conversations_owner_idx
  on public.operator_conversations (owner_id, updated_at desc);

alter table public.operator_conversations enable row level security;
revoke all on table public.operator_conversations from anon, authenticated;
grant all on table public.operator_conversations to service_role;

-- 2. Autopilot failure tracking --------------------------------------------
alter table if exists public.autopilot_missions
  add column if not exists last_error text,
  add column if not exists consecutive_failures integer not null default 0;

create index if not exists autopilot_missions_last_error_idx
  on public.autopilot_missions (owner_id, last_error)
  where last_error is not null;
