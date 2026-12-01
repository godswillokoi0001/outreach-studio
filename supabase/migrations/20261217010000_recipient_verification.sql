-- Recipient verification + do-not-contact.
--
-- The "Address not found" bounces were guessed role addresses (`pastor@`,
-- `info@`, `office@`) that no source ever confirmed. These columns record how
-- an address was obtained and whether it was verified, so the pre-send gate can
-- block an unconfirmed guess before Gmail sees it. `do_not_contact` is set by
-- the Gmail bounce sync and stops every future send or follow-up.

alter table if exists public.leads
  add column if not exists email_source text,
  add column if not exists email_verified boolean,
  add column if not exists do_not_contact boolean not null default false;

comment on column public.leads.email_source is
  'How the address was obtained: live_site, hunter, apollo, pattern_guess, manual, …';
comment on column public.leads.email_verified is
  'True only when a verification API or the prospect''s own site confirmed the mailbox.';
comment on column public.leads.do_not_contact is
  'Set when a bounce or opt-out proves this address must never be contacted again.';

create index if not exists leads_do_not_contact_idx
  on public.leads (owner_id, do_not_contact)
  where do_not_contact;

-- Message rows keep the full lifecycle, including the bounce that used to be
-- counted as a send.
comment on column public.messages.status is
  'draft | pending_approval | approved | scheduled | sending | sent | bounced | failed | skipped | cancelled. Only sent + a non-null gmail_id counts as a send.';
