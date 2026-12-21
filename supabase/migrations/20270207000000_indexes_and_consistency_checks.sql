-- Indexes + consistency checks (app-wide repair, 2026-12-21).
-- NOT APPLIED by this change; apply manually after review like prior files.
-- Idempotent and non-destructive. Checks are added NOT VALID so existing
-- legacy rows can never abort the migration; they still guard new writes.
-- Validate later, after cleaning any violating legacy rows, e.g.:
--   alter table public.leads validate constraint leads_score_range_check;
-- Foreign keys are deliberately NOT added here: the app deletes leads while
-- keeping message history, so FKs need an explicit retention decision first.

create index if not exists leads_owner_status_idx
  on public.leads (owner_id, status);
create index if not exists messages_owner_status_scheduled_idx
  on public.messages (owner_id, status, scheduled_for)
  where scheduled_for is not null;
create index if not exists messages_owner_lead_kind_idx
  on public.messages (owner_id, lead_id, kind, step);
create index if not exists replies_owner_lead_idx
  on public.replies (owner_id, lead_id, received_at desc);
create index if not exists send_logs_owner_message_idx
  on public.send_logs (owner_id, message_id);

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'leads_score_range_check'
  ) then
    alter table public.leads
      add constraint leads_score_range_check
      check (score is null or (score >= 0 and score <= 100)) not valid;
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'messages_step_positive_check'
  ) then
    alter table public.messages
      add constraint messages_step_positive_check
      check (step >= 1) not valid;
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'messages_kind_check'
  ) then
    alter table public.messages
      add constraint messages_kind_check
      check (kind in ('initial', 'followup', 'reply')) not valid;
  end if;
end $$;
