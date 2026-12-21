-- ============================================================================
-- Knowrevo system repair: schema/code agreement for Gatekeeper, contact-name
-- verification and scheduled follow-ups.
--
-- Idempotent and non-destructive: adds missing columns/table/functions,
-- backfills only from data already stored on the row, and adds a trigger so
-- the database itself refuses approved/scheduled emails without a Gatekeeper
-- pass. No production rows are deleted.
-- ============================================================================

-- 1. Gatekeeper verified hash (written by lib/gatekeeper/server.ts on pass).
alter table if exists public.messages
  add column if not exists gatekeeper_verified_hash text;

-- 2. Explicit not_checked state. Legacy NULL means "never checked"; make that
--    explicit so no code path can mistake missing for passed.
alter table if exists public.messages
  alter column gatekeeper_status set default 'not_checked';

-- Drop the old constraint FIRST: it does not allow 'not_checked', so
-- backfilling before dropping it violates the old check (confirmed in
-- production 2026-12-21). Unknown legacy values are normalised to
-- 'not_checked' too: unknown must never be treated as passed.
alter table if exists public.messages
  drop constraint if exists messages_gatekeeper_status_check;

update public.messages
set gatekeeper_status = 'not_checked'
where gatekeeper_status is null
   or gatekeeper_status not in ('not_checked', 'pending', 'passed', 'held', 'blocked');

alter table if exists public.messages
  add constraint messages_gatekeeper_status_check
  check (gatekeeper_status in ('not_checked', 'pending', 'passed', 'held', 'blocked'));

create index if not exists messages_gatekeeper_status_idx
  on public.messages (owner_id, gatekeeper_status, status);
create index if not exists messages_owner_campaign_status_idx
  on public.messages (owner_id, campaign_id, status);

-- 3. Contact-name verification columns (read by Gatekeeper/compose/rewrite).
alter table if exists public.leads
  add column if not exists contact_name_verified boolean not null default false,
  add column if not exists contact_name_evidence jsonb;

-- Backfill from the research payload where verification was already recorded.
update public.leads
set
  contact_name_verified = coalesce((research ->> 'contact_name_verified')::boolean, false),
  contact_name_evidence = research -> 'contact_name_evidence'
where research is not null
  and research ? 'contact_name_verified'
  and contact_name_evidence is null;

-- 4. scheduled_followups: used throughout the app (scheduler, follow-ups API,
--    auto-sequence) but never created by an earlier migration.
create table if not exists public.scheduled_followups (
  id text primary key,
  owner_id text not null,
  lead_id text not null,
  campaign_id text,
  parent_message_id text,
  followup_step integer not null default 1,
  to_email text,
  subject text,
  body text,
  thread_id text,
  in_reply_to_message_id text,
  status text not null default 'scheduled',
  scheduled_for timestamptz,
  schedule_timezone text,
  schedule_reason text,
  processing_started_at timestamptz,
  send_attempts integer not null default 0,
  last_send_error text,
  gmail_id text,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- If the table already existed in production without some columns, add them.
alter table public.scheduled_followups
  add column if not exists campaign_id text,
  add column if not exists parent_message_id text,
  add column if not exists followup_step integer not null default 1,
  add column if not exists to_email text,
  add column if not exists thread_id text,
  add column if not exists in_reply_to_message_id text,
  add column if not exists schedule_timezone text,
  add column if not exists schedule_reason text,
  add column if not exists processing_started_at timestamptz,
  add column if not exists send_attempts integer not null default 0,
  add column if not exists last_send_error text,
  add column if not exists gmail_id text,
  add column if not exists sent_at timestamptz;

create index if not exists scheduled_followups_due_idx
  on public.scheduled_followups (status, scheduled_for)
  where status = 'scheduled';
create index if not exists scheduled_followups_owner_lead_idx
  on public.scheduled_followups (owner_id, lead_id, followup_step);
create index if not exists scheduled_followups_sending_lock_idx
  on public.scheduled_followups (processing_started_at)
  where status = 'sending';
-- One live follow-up per parent+step: retries/upserts cannot duplicate sends.
create unique index if not exists scheduled_followups_parent_step_live_idx
  on public.scheduled_followups (owner_id, parent_message_id, followup_step)
  where parent_message_id is not null
    and status in ('scheduled', 'sending', 'sent');

alter table public.scheduled_followups enable row level security;
revoke all on public.scheduled_followups from public, anon, authenticated;
grant all on public.scheduled_followups to service_role;

-- Atomic claim for due follow-ups (FOR UPDATE SKIP LOCKED), mirroring
-- claim_scheduled_messages so overlapping workers cannot double-send.
create or replace function public.claim_scheduled_followups(
  p_owner_id text,
  p_limit integer default 6,
  p_now timestamptz default now()
) returns setof public.scheduled_followups
language sql
security definer
set search_path = public
as $$
  with due as (
    select id
    from public.scheduled_followups
    where owner_id = p_owner_id
      and status = 'scheduled'
      and scheduled_for is not null
      and scheduled_for <= p_now
    order by scheduled_for asc
    limit greatest(1, least(coalesce(p_limit, 6), 25))
    for update skip locked
  )
  update public.scheduled_followups f
  set status = 'sending',
      processing_started_at = p_now,
      updated_at = p_now
  from due
  where f.id = due.id
  returning f.*;
$$;

revoke all on function public.claim_scheduled_followups(text, integer, timestamptz) from public, anon, authenticated;
grant execute on function public.claim_scheduled_followups(text, integer, timestamptz) to service_role;

-- Existing security-definer RPCs revoked only from anon/authenticated, but
-- Postgres grants EXECUTE to PUBLIC by default and anon inherits it: anyone
-- with the public anon key could claim scheduled messages for any owner.
-- Guarded by existence: production may not have every earlier migration
-- applied (admin_reset_2fa was confirmed absent in production on
-- 2026-12-20), and a missing function must not abort this whole migration.
-- When 20270115000000_admin_2fa_recovery.sql is later applied, its
-- grant-to-service_role still leaves PUBLIC execute in place, so re-run
-- the revoke below (or the standalone urgent SQL) after applying it.
do $$
begin
  if to_regprocedure('public.claim_scheduled_messages(text,integer,timestamptz)') is not null then
    revoke all on function public.claim_scheduled_messages(text, integer, timestamptz) from public, anon, authenticated;
    grant execute on function public.claim_scheduled_messages(text, integer, timestamptz) to service_role;
  else
    raise notice 'claim_scheduled_messages(text,integer,timestamptz) not found; skipping revoke';
  end if;
  if to_regprocedure('public.admin_reset_2fa(text)') is not null then
    revoke all on function public.admin_reset_2fa(text) from public, anon, authenticated;
    grant execute on function public.admin_reset_2fa(text) to service_role;
  else
    raise notice 'admin_reset_2fa(text) not found; skipping revoke';
  end if;
end $$;

-- 5. Database backstop for Gatekeeper/approval invariants on messages.
--    - Copy edits to an approved/scheduled email void approval + verdict.
--    - Entering approved/scheduled requires gatekeeper_status = 'passed'
--      in the same write (so approve+pass atomically is allowed, approve
--      while held/blocked/unchecked is refused by Postgres itself).
create or replace function public.enforce_message_gatekeeper()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'UPDATE'
     and (new.subject is distinct from old.subject or new.body is distinct from old.body)
     and old.status in ('approved', 'scheduled')
     and new.status in ('approved', 'scheduled') then
    new.status := 'pending_approval';
    new.gatekeeper_status := 'pending';
    new.gatekeeper_verified_hash := null;
    new.approved_at := null;
    new.scheduled_for := null;
    new.schedule_timezone := null;
    new.schedule_reason := null;
    new.processing_started_at := null;
  end if;

  if new.status in ('approved', 'scheduled')
     and coalesce(new.gatekeeper_status, 'not_checked') <> 'passed' then
    -- Demote rather than raise: a held/blocked/unchecked verdict recorded
    -- against an approved row must return it to Awaiting approval, never
    -- leave an approved-but-unpassed row and never lose the verdict.
    new.status := 'pending_approval';
    new.approved_at := null;
    new.scheduled_for := null;
    new.schedule_timezone := null;
    new.schedule_reason := null;
    new.processing_started_at := null;
  end if;

  if new.status = 'sent' and coalesce(new.gmail_id, '') = '' and new.kind <> 'reply' then
    raise exception 'Email % cannot be marked sent without a Gmail message id', new.id
      using errcode = '23514';
  end if;

  return new;
end;
$$;

drop trigger if exists messages_enforce_gatekeeper on public.messages;
create trigger messages_enforce_gatekeeper
  before insert or update on public.messages
  for each row execute function public.enforce_message_gatekeeper();

comment on column public.messages.gatekeeper_verified_hash is
  'sha256 of the exact subject/body that passed the Gatekeeper; cleared on any copy edit.';
comment on column public.leads.contact_name_verified is
  'True only with stored evidence in contact_name_evidence (source URL + quote).';
comment on table public.scheduled_followups is
  'Same-thread follow-up queue; claimed atomically by claim_scheduled_followups().';
