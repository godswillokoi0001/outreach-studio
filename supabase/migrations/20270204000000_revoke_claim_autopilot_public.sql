-- claim_autopilot_items was granted to authenticated + service_role, but
-- EXECUTE was never revoked from PUBLIC, and Postgres grants it to PUBLIC
-- by default: anon could claim autopilot items for any mission id it knew
-- (auth.uid() is null for anon, which the function treats as the cron
-- worker). Confirmed in production on 2026-12-21.
-- Signed-in users still claim their own missions; service_role (cron)
-- is unaffected.
do $$
begin
  if to_regprocedure('public.claim_autopilot_items(uuid,integer,timestamptz)') is not null then
    revoke all on function public.claim_autopilot_items(uuid, integer, timestamptz) from public, anon;
    grant execute on function public.claim_autopilot_items(uuid, integer, timestamptz) to authenticated, service_role;
  else
    raise notice 'claim_autopilot_items(uuid,integer,timestamptz) not found; skipping revoke';
  end if;
end $$;
