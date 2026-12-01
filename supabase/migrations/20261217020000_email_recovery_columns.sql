-- Idempotent columns for the shared verify-or-recover engine.
--
-- `email_verified/source` already exist from the deliverability migration; this
-- adds the proof trail (`email_evidence_url`, `email_verified_at`) and the
-- message-level recipient used by the recovery update, so a scheduled email can
-- be re-pointed at a verified address without touching its lead link.

alter table if exists public.leads
  add column if not exists email_verified boolean not null default false,
  add column if not exists email_source text,
  add column if not exists email_evidence_url text,
  add column if not exists email_verified_at timestamptz;

comment on column public.leads.email_evidence_url is
  'Page URL where the verified address was published (live site or exact public result).';
comment on column public.leads.email_verified_at is
  'When the address was last verified; anything inside 14 days takes the MX-only fast path.';

alter table if exists public.messages
  add column if not exists to_email text;

comment on column public.messages.to_email is
  'Verified recipient used for this send; recovery re-points every unsent row when the lead address improves.';

create index if not exists messages_to_email_idx
  on public.messages (owner_id, to_email);
