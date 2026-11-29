-- Send-timing engine: queued emails carry the UTC instant they should go out.
-- Idempotent so it is safe to run on an existing project.
alter table public.messages
  add column if not exists scheduled_for timestamptz;

create index if not exists messages_scheduled_idx
  on public.messages (owner_id, status, scheduled_for);

comment on column public.messages.scheduled_for is
  'UTC instant the scheduler sends this email (status = scheduled). Null for everything else.';
