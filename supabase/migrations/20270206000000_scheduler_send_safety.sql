-- Scheduler/Gmail send-safety (slice fix/slice-scheduler).
--
-- FLAGGED, NOT APPLIED by this branch. Code degrades honestly before this
-- runs: follow-up RFC Message-IDs are deterministic from the row id and ride
-- in the email header even if they cannot be stored yet.
--
-- Statuses send_unknown / blocked_auth / held are plain text in the existing
-- schema (no status check constraint on messages or scheduled_followups), so
-- the parked states work before this migration; it adds storage + indexes.

alter table public.scheduled_followups
  add column if not exists rfc_message_id text;

comment on column public.scheduled_followups.rfc_message_id is
  'Deterministic RFC Message-ID stored before dispatch for send reconciliation.';

create index if not exists messages_send_unknown_idx
  on public.messages (owner_id, updated_at)
  where status = 'send_unknown';

create index if not exists messages_blocked_auth_idx
  on public.messages (status, updated_at)
  where status = 'blocked_auth';

create index if not exists scheduled_followups_send_unknown_idx
  on public.scheduled_followups (owner_id, updated_at)
  where status = 'send_unknown';

create index if not exists scheduled_followups_blocked_auth_idx
  on public.scheduled_followups (status, updated_at)
  where status = 'blocked_auth';

create index if not exists scheduled_followups_held_idx
  on public.scheduled_followups (owner_id, updated_at)
  where status = 'held';
