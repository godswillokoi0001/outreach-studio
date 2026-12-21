-- Duplicate-draft prevention at the recipient-inbox level.
--
-- Live finding (2026-12-21): one church inbox had 3-5 held drafts because
-- research created one lead row per role and each row was drafted. The app
-- now dedupes on owner + campaign + normalized recipient email + kind +
-- step (lib/draft-dedupe.ts). This migration adds the database backstop
-- where it safely can, without touching existing duplicate rows:
--
-- 1. Backfill leads.email_norm from email where it is missing AND doing so
--    cannot collide with another row for the same owner/inbox. Rows that
--    would collide are left untouched for manual cleanup (keep the newest /
--    best record, delete the rest in the app) — never auto-deleted here.
-- 2. A partial unique index on live messages keyed by recipient inbox,
--    created only when existing data is already clean (same pattern as
--    messages_unique_step_idx), so applying this can never fail on a
--    database that still has duplicates. Re-run after cleanup to get it.

update public.leads as l
set email_norm = lower(trim(l.email))
where (l.email_norm is null or trim(l.email_norm) = '')
  and l.email is not null
  and trim(l.email) <> ''
  and not exists (
    select 1
    from public.leads as other
    where other.owner_id = l.owner_id
      and other.id <> l.id
      and lower(trim(coalesce(other.email_norm, other.email, ''))) = lower(trim(l.email))
  );

create index if not exists leads_owner_email_lower_idx
  on public.leads (owner_id, lower(trim(email)))
  where email is not null;

do $$
begin
  if not exists (
    select 1
    from public.messages
    where status not in ('cancelled', 'failed')
      and to_email is not null
      and trim(to_email) <> ''
    group by owner_id, campaign_id, lower(trim(to_email)), kind, step
    having count(*) > 1
  ) then
    execute 'create unique index if not exists messages_unique_recipient_step_idx
      on public.messages (owner_id, campaign_id, lower(trim(to_email)), kind, step)
      where status not in (''cancelled'', ''failed'')
        and to_email is not null and trim(to_email) <> ''''';
  end if;
end $$;
