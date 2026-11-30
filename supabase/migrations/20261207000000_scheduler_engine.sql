-- Per-lead scheduling engine, atomic worker locking and server-side Google
-- credentials for the scheduled-send worker.
--
-- Idempotent: every statement is safe to run on an existing project.

alter table public.messages
  add column if not exists schedule_timezone text,
  add column if not exists schedule_reason text,
  add column if not exists processing_started_at timestamptz,
  add column if not exists send_attempts integer not null default 0,
  add column if not exists last_send_error text;

-- The worker's hot path: "what is due right now?" stays a tiny index scan.
create index if not exists messages_scheduled_due_idx
  on public.messages (status, scheduled_for)
  where status = 'scheduled';

create index if not exists messages_sending_lock_idx
  on public.messages (processing_started_at)
  where status = 'sending';

comment on column public.messages.schedule_timezone is
  'IANA zone the send was timed for, e.g. America/Chicago.';
comment on column public.messages.schedule_reason is
  'Plain-English reason, e.g. "Tue 9:15 AM local (Church prime window)".';
comment on column public.messages.processing_started_at is
  'Atomic claim lock set when a worker takes the row; stale locks are released after 5 minutes.';
comment on column public.messages.send_attempts is
  'Transient send failures; three strikes marks the row failed.';
comment on column public.messages.last_send_error is
  'Last readable send failure, kept even when retries continue.';

-- Atomic claim: a single UPDATE ... FOR UPDATE SKIP LOCKED statement. Two
-- overlapping worker runs can never claim the same email, so a prospect can
-- never receive the same message twice.
create or replace function public.claim_scheduled_messages(
  p_owner_id text,
  p_limit integer default 6,
  p_now timestamptz default now()
) returns setof public.messages
language sql
security definer
set search_path = public
as $$
  with due as (
    select id
    from public.messages
    where owner_id = p_owner_id
      and status = 'scheduled'
      and scheduled_for is not null
      and scheduled_for <= p_now
    order by scheduled_for asc
    limit greatest(1, least(coalesce(p_limit, 6), 25))
    for update skip locked
  )
  update public.messages m
  set status = 'sending',
      processing_started_at = p_now,
      updated_at = p_now
  from due
  where m.id = due.id
  returning m.*;
$$;

revoke all on function public.claim_scheduled_messages(text, integer, timestamptz) from anon, authenticated;

-- The Google refresh token used to live only in the browser's HttpOnly cookie,
-- which a cron worker cannot read. The sealed (encrypted) record is mirrored
-- here so the scheduler can send while nobody is signed in. RLS is on and every
-- API/anon grant is revoked: only the service-role worker reads it.
create table if not exists public.google_connections (
  owner_id text primary key,
  supabase_user_id text,
  email text,
  sealed_token text not null,
  updated_at timestamptz not null default now()
);

alter table public.google_connections enable row level security;
revoke all on public.google_connections from anon, authenticated;

comment on table public.google_connections is
  'Encrypted Google refresh token per owner, read only by the server-side scheduled-send worker.';
