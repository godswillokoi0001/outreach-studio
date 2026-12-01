-- Tracking ids and first-class open counters.
--
-- The pixel URL is now a short path (/api/track/open/<trackingId>) and the
-- counters live on the message row, so the Sent screen and the review queue can
-- show "Opened · 3:42 PM" without replaying the whole email_opens table on
-- every poll. `open_count` only ever counts a real prospect open: the pixel
-- ignores anything inside the 60-second post-send grace window, the sender's
-- own session cookie and known security/link scanners.

alter table if exists public.messages
  add column if not exists tracking_id text,
  add column if not exists opened_at timestamptz,
  add column if not exists last_opened_at timestamptz,
  add column if not exists open_count integer not null default 0;

-- Existing sent rows keep resolving: their id is a valid tracking id.
update public.messages
   set tracking_id = id
 where tracking_id is null;

create unique index if not exists messages_tracking_id_key
  on public.messages (tracking_id);

comment on column public.messages.tracking_id is
  'Opaque id embedded in the 1x1 tracking pixel; the message id for every send.';
comment on column public.messages.opened_at is
  'First real prospect open (never a self-open, scanner hit or an open inside the 60s grace window).';
comment on column public.messages.last_opened_at is
  'Most recent real prospect open.';
comment on column public.messages.open_count is
  'Number of real prospect opens recorded for this message.';
