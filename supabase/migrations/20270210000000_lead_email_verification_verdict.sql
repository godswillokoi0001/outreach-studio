-- Persisted contact-verification verdict in slim columns.
--
-- Bug: Verify contacts recorded invalid/risky/unverifiable only inside the
-- heavy `research` JSON, which list reads omit for egress. An invalid lead
-- therefore looked identical to a merely unverified one in Leads: not
-- identifiable, not filterable, and bulk delete could not target it.
-- These columns are carried by list reads; the code tolerates their
-- absence pre-migration (drops them on read/write, research JSON remains
-- the fallback), so deploy order is safe either way.

alter table public.leads
  add column if not exists email_verification_state text
    check (email_verification_state in ('verified', 'risky', 'unverifiable', 'invalid')),
  add column if not exists email_verification_reason text,
  add column if not exists email_verification_checked_at timestamptz,
  add column if not exists email_verification_email text;

comment on column public.leads.email_verification_state is
  'Server-issued verification verdict: verified|risky|unverifiable|invalid. Invalid = proven dead (no MX / SMTP rejection / disposable). Risky/unverifiable are never invalid.';
comment on column public.leads.email_verification_email is
  'Address the verdict was recorded against; a changed address voids the verdict.';

-- Backfill verdicts already recorded in research JSON by Verify contacts,
-- so existing invalid leads become identifiable/filterable immediately.
update public.leads
set
  email_verification_state = research ->> 'contact_verification_state',
  email_verification_reason = research ->> 'contact_verification_reason',
  email_verification_checked_at = nullif(research ->> 'contact_checked_at', '')::timestamptz,
  email_verification_email = lower(coalesce(email_norm, email))
where email_verification_state is null
  and research ->> 'contact_verification_state' in ('verified', 'risky', 'unverifiable', 'invalid');

-- Verified flag without a recorded verdict still gets an honest state.
update public.leads
set
  email_verification_state = 'verified',
  email_verification_checked_at = email_verified_at,
  email_verification_email = lower(coalesce(email_norm, email))
where email_verification_state is null
  and email_verified is true;

create index if not exists leads_owner_email_verification_state_idx
  on public.leads (owner_id, email_verification_state);
