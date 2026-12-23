-- Live fixes 2026-12-23 (owner-directed): per-campaign cap 50 -> 200 where the
-- global cap is already 200 (stale default pair), opt-out footer ON, restore
-- 5-step follow-up sequence (1,3,5,7,14), hold follow-ups due 24-26 Dec 2026
-- until Mon 28 Dec 2026 (same Lagos time = US morning prime). Idempotent.

update public.settings
set campaign_limit = 200, updated_at = now()
where campaign_limit = 50 and daily_limit >= 200;

update public.settings
set include_opt_out_footer = true, updated_at = now()
where include_opt_out_footer is distinct from true;

-- Campaign-level send_limit stuck at the old 50 default.
update public.campaigns
set config = jsonb_set(config, '{send_limit}', '200'::jsonb), updated_at = now()
where (config ->> 'send_limit') = '50';

-- Follow-up settings document: 5 steps at 1,3,5,7,14 days, enabled preserved.
update public.knowledge
set content = jsonb_set(
      jsonb_set(content::jsonb, '{maxFollowUps}', '5'::jsonb),
      '{cadenceDays}', '[1,3,5,7,14]'::jsonb
    )::text,
    updated_at = now()
where id like 'system_followup_settings_%'
  and content ~ '^\s*\{';

-- Christmas hold: scheduled follow-ups due 24-26 Dec 2026 (Africa/Lagos date)
-- move to Mon 28 Dec 2026 at the same time of day. Later only, never earlier;
-- sent/sending rows untouched.
update public.scheduled_followups
set scheduled_for = scheduled_for
      + ((28 - extract(day from scheduled_for at time zone 'Africa/Lagos')::int) || ' days')::interval,
    schedule_reason = coalesce(schedule_reason, '') || ' Held over Christmas (24-26 Dec) to Mon 28 Dec morning by owner choice.',
    updated_at = now()
where status = 'scheduled'
  and extract(year from scheduled_for at time zone 'Africa/Lagos') = 2026
  and extract(month from scheduled_for at time zone 'Africa/Lagos') = 12
  and extract(day from scheduled_for at time zone 'Africa/Lagos') between 24 and 26;

update public.messages
set scheduled_for = scheduled_for
      + ((28 - extract(day from scheduled_for at time zone 'Africa/Lagos')::int) || ' days')::interval,
    updated_at = now()
where kind = 'followup'
  and status = 'scheduled'
  and scheduled_for is not null
  and extract(year from scheduled_for at time zone 'Africa/Lagos') = 2026
  and extract(month from scheduled_for at time zone 'Africa/Lagos') = 12
  and extract(day from scheduled_for at time zone 'Africa/Lagos') between 24 and 26;

-- Christmas hold for INITIAL emails too: scheduled initials due 24-26 Dec
-- 2026 move to Mon 28 Dec 2026 at the same time of day.
update public.messages
set scheduled_for = scheduled_for
      + ((28 - extract(day from scheduled_for at time zone 'Africa/Lagos')::int) || ' days')::interval,
    schedule_reason = coalesce(schedule_reason, '') || ' Held over Christmas (24-26 Dec) to Mon 28 Dec morning by owner choice.',
    updated_at = now()
where kind = 'initial'
  and status = 'scheduled'
  and scheduled_for is not null
  and extract(year from scheduled_for at time zone 'Africa/Lagos') = 2026
  and extract(month from scheduled_for at time zone 'Africa/Lagos') = 12
  and extract(day from scheduled_for at time zone 'Africa/Lagos') between 24 and 26;

-- Not-interested / opt-out / bounce / reply cleanup: no scheduled follow-up
-- may remain for a stopped prospect, and not-interested/opt-out addresses are
-- suppressed permanently so future campaigns cannot re-email them.
insert into public.suppressions (id, owner_id, email, reason)
select distinct on (owner_id, lower(email)) 'sup_' || md5(owner_id || ':' || lower(email)), owner_id, lower(email),
       'Stopped prospect (unsubscribed/suppressed) — do not contact again'
from public.leads
where status in ('unsubscribed', 'suppressed') and email is not null and email <> ''
on conflict do nothing;

insert into public.suppressions (id, owner_id, email, reason)
select distinct on (owner_id, lower(from_email)) 'sup_' || md5(owner_id || ':' || lower(from_email)), owner_id, lower(from_email),
       case when lower(classification) = 'not_interested'
            then 'Replied not interested — do not contact again'
            else 'Opted out by reply' end
from public.replies
where lower(coalesce(classification, '')) in ('not_interested', 'unsubscribe')
  and from_email is not null and from_email <> ''
on conflict do nothing;

update public.scheduled_followups f
set status = case when l.status = 'replied' then 'stopped_replied'
                  when l.status = 'bounced' then 'stopped_bounced'
                  else 'cancelled' end,
    scheduled_for = null,
    processing_started_at = null,
    last_send_error = 'Stopped automatically — prospect replied, opted out, bounced, or is suppressed',
    updated_at = now()
from public.leads l
where l.id = f.lead_id and l.owner_id = f.owner_id
  and f.status = 'scheduled'
  and (l.status in ('replied', 'unsubscribed', 'suppressed', 'bounced', 'disqualified', 'converted')
       or l.do_not_contact is true
       or exists (select 1 from public.suppressions s
                  where s.owner_id = f.owner_id
                    and lower(s.email) = lower(coalesce(f.to_email, l.email, '')))
       or exists (select 1 from public.replies r
                  where r.owner_id = f.owner_id and r.lead_id = f.lead_id
                    and lower(coalesce(r.classification, '')) <> 'bounce'));

update public.messages m
set status = 'cancelled', scheduled_for = null,
    error = 'Stopped automatically — prospect replied, opted out, bounced, or is suppressed',
    last_send_error = 'Stopped automatically — prospect replied, opted out, bounced, or is suppressed',
    updated_at = now()
from public.leads l
where l.id = m.lead_id and l.owner_id = m.owner_id
  and m.kind = 'followup' and m.status in ('scheduled', 'approved', 'pending_approval', 'draft')
  and (l.status in ('replied', 'unsubscribed', 'suppressed', 'bounced', 'disqualified', 'converted')
       or l.do_not_contact is true
       or exists (select 1 from public.suppressions s
                  where s.owner_id = m.owner_id
                    and lower(s.email) = lower(coalesce(m.to_email, l.email, ''))));
