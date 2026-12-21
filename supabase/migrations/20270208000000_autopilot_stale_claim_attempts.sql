-- ============================================================================
-- Autopilot claim: stale-lock recovery must count attempts.
--
-- Before this, a worker killed mid-item (deploy rollout, function timeout)
-- left the item 'processing'; the claim released it back to 'queued' with
-- attempts unchanged and next_retry_at = now. The same lead could be
-- reclaimed forever, the mission never reached a terminal state, and the
-- UI showed a generic hiccup for tens of minutes at 0 of N.
--
-- Now: each stale recovery increments attempts, backs off, and at the cap
-- (8, matching AUTOPILOT_MAX_ATTEMPTS) the item is terminally failed and
-- the mission counter is incremented. Claims also order by attempts first,
-- so fresh items are worked before a repeatedly failing one — one bad lead
-- never blocks the rest of the queue.
-- Idempotent: safe to run more than once.
-- ============================================================================

create or replace function public.claim_autopilot_items(
  p_mission_id uuid,
  p_limit integer default 2,
  p_now timestamptz default now()
)
returns setof public.autopilot_mission_items
language plpgsql
security definer
set search_path = public
as $$
declare
  lim integer := greatest(1, least(coalesce(p_limit, 2), 3));
  terminal_count integer := 0;
begin
  -- Signed-in callers may only claim their own mission; the service-role cron
  -- worker has no auth.uid() and is allowed through.
  if auth.uid() is not null and not exists (
    select 1 from public.autopilot_missions m
     where m.id = p_mission_id and m.owner_id = auth.uid()::text
  ) then
    return;
  end if;

  -- Stale 'processing' rows (crashed/killed worker): count the attempt.
  with stale as (
    select id, attempts
      from public.autopilot_mission_items
     where mission_id = p_mission_id
       and status = 'processing'
       and (processing_started_at is null or processing_started_at < p_now - interval '3 minutes')
     for update skip locked
  ),
  recovered as (
    update public.autopilot_mission_items item
       set status = case when stale.attempts + 1 >= 8 then 'failed' else 'queued' end,
           attempts = stale.attempts + 1,
           processing_started_at = null,
           current_step = case
             when stale.attempts + 1 >= 8 then null
             else item.current_step
           end,
           next_retry_at = case
             when stale.attempts + 1 >= 8 then null
             else p_now + make_interval(secs => 30 * (stale.attempts + 1))
           end,
           last_error = coalesce(
             item.last_error,
             'Worker was interrupted before finishing this email (deploy or timeout).'
           ),
           outcome_summary = case
             when stale.attempts + 1 >= 8
               then 'Set aside after ' || (stale.attempts + 1) ||
                    ' tries — worker was interrupted before finishing this email.'
             else item.outcome_summary
           end,
           updated_at = p_now
      from stale
     where item.id = stale.id
    returning item.status
  )
  select count(*) into terminal_count from recovered where status = 'failed';

  if terminal_count > 0 then
    update public.autopilot_missions
       set failed_items = failed_items + terminal_count,
           last_activity_log = terminal_count ||
             ' email(s) set aside after repeated worker interruptions.',
           updated_at = p_now
     where id = p_mission_id;
  end if;

  return query
  with picked as (
    select id
      from public.autopilot_mission_items
     where mission_id = p_mission_id
       and status = 'queued'
       and (next_retry_at is null or next_retry_at <= p_now)
     order by attempts asc,
              (current_step = 'research_done') desc,
              updated_at asc
     limit lim
     for update skip locked
  )
  update public.autopilot_mission_items item
     set status = 'processing',
         processing_started_at = p_now,
         updated_at = p_now
    from picked
   where item.id = picked.id
  returning item.*;
end;
$$;

revoke all on function public.claim_autopilot_items(uuid, integer, timestamptz) from public, anon;
grant execute on function public.claim_autopilot_items(uuid, integer, timestamptz) to authenticated, service_role;
