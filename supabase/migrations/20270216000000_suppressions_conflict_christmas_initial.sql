-- Repair migration 2026-12-23: 20270215000000 could fail on
-- ON CONFLICT (id) when suppressions' unique key is not (id) alone, aborting
-- the script. Bare ON CONFLICT DO NOTHING skips any unique violation.
-- Also hold scheduled INITIAL emails due 24-26 Dec 2026 to Mon 28 Dec.
-- Idempotent; safe whether or not 20270215000000 partially applied.

insert into public.suppressions (id, owner_id, email, reason)
select distinct on (owner_id, lower(email))
       'sup_' || md5(owner_id || ':' || lower(email)), owner_id, lower(email),
       'Stopped prospect (unsubscribed/suppressed) — do not contact again'
from public.leads
where status in ('unsubscribed', 'suppressed') and email is not null and email <> ''
on conflict do nothing;

insert into public.suppressions (id, owner_id, email, reason)
select distinct on (owner_id, lower(from_email))
       'sup_' || md5(owner_id || ':' || lower(from_email)), owner_id, lower(from_email),
       case when lower(classification) = 'not_interested'
            then 'Replied not interested — do not contact again'
            else 'Opted out by reply' end
from public.replies
where lower(coalesce(classification, '')) in ('not_interested', 'unsubscribe')
  and from_email is not null and from_email <> ''
on conflict do nothing;

update public.messages
set scheduled_for = scheduled_for
      + ((28 - extract(day from scheduled_for at time zone 'Africa/Lagos')::int) || ' days')::interval,
    schedule_reason = coalesce(schedule_reason, '') || ' Held over Christmas (24-26 Dec) to Mon 28 Dec morning by owner choice.',
    updated_at = now()
where kind in ('initial', 'followup')
  and status = 'scheduled'
  and scheduled_for is not null
  and extract(year from scheduled_for at time zone 'Africa/Lagos') = 2026
  and extract(month from scheduled_for at time zone 'Africa/Lagos') = 12
  and extract(day from scheduled_for at time zone 'Africa/Lagos') between 24 and 26;

update public.scheduled_followups
set scheduled_for = scheduled_for
      + ((28 - extract(day from scheduled_for at time zone 'Africa/Lagos')::int) || ' days')::interval,
    updated_at = now()
where status = 'scheduled'
  and extract(year from scheduled_for at time zone 'Africa/Lagos') = 2026
  and extract(month from scheduled_for at time zone 'Africa/Lagos') = 12
  and extract(day from scheduled_for at time zone 'Africa/Lagos') between 24 and 26;
