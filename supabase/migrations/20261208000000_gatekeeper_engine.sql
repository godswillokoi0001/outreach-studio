-- ============================================================================
-- Outreach Gatekeeper: pre-send / pre-schedule verification results
-- Idempotent: safe to run on a database that already has these columns.
-- ============================================================================

alter table if exists public.messages
  add column if not exists gatekeeper_status text,
  add column if not exists gatekeeper_score integer,
  add column if not exists gatekeeper_report jsonb,
  add column if not exists gatekeeper_checked_at timestamptz;

-- 'pending' | 'passed' | 'held'. Existing rows stay NULL (never checked yet).
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'messages_gatekeeper_status_check'
  ) then
    alter table public.messages
      add constraint messages_gatekeeper_status_check
      check (gatekeeper_status is null or gatekeeper_status in ('pending', 'passed', 'held'));
  end if;
end $$;

-- Only held rows are looked up by the Review tab and the repair flow, so this
-- partial index stays tiny even for large workspaces.
create index if not exists messages_gatekeeper_held_idx
  on public.messages (owner_id, gatekeeper_status)
  where gatekeeper_status = 'held';
