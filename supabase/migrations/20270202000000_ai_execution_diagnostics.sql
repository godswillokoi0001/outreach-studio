-- ============================================================================
-- AI execution diagnostics + distinct provider health states
-- ============================================================================

-- ai_execution_logs gains an explicit failure taxonomy, retry count and a
-- link to the durable research job (when the call belongs to one), so Admin
-- can answer "why did this task fail" without parsing free text.
alter table public.ai_execution_logs
  add column if not exists error_class text,
  add column if not exists retry_count integer not null default 0,
  add column if not exists job_id text,
  add column if not exists fallback_succeeded boolean not null default false;

create index if not exists ai_execution_logs_error_class_idx
  on public.ai_execution_logs (error_class);

create index if not exists ai_execution_logs_feature_idx
  on public.ai_execution_logs (feature, created_at desc);

create index if not exists ai_execution_logs_job_idx
  on public.ai_execution_logs (job_id)
  where job_id is not null;

-- admin_ai_keys.health_status is free text today. Normalise unexpected values
-- to healthy, and document the supported values for operators:
--   healthy | degraded | rate_limited | cooldown | quota_exhausted |
--   billing_blocked | invalid
update public.admin_ai_keys
set health_status = 'healthy'
where health_status is null
   or health_status not in (
     'healthy', 'degraded', 'rate_limited', 'cooldown',
     'quota_exhausted', 'billing_blocked', 'invalid'
   );

-- Older rows stored a temporary cooldown as an expired timestamp; clear them
-- so recovery does not leave stale keys benched.
update public.admin_ai_keys
set health_status = 'healthy',
    cooldown_until = null,
    cooldown_step = 0
where health_status = 'cooldown'
  and cooldown_until is not null
  and cooldown_until <= now();
