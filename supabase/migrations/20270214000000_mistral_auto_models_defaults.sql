-- Mistral keys relabeled from Custom kept auto-only models in production.
-- Replace only that bug signature with named Mistral defaults. Enabled and
-- health state are preserved, so a paused subscription/billing key stays
-- paused. Idempotent: repaired rows no longer have auto-only models.
-- Runtime repair (repairCustomAdminKeyRecord) does the same at read/save.

update public.admin_ai_keys
set base_url = 'https://api.mistral.ai/openai/v1',
    models_json = '[{"id":"mistral-small-latest","displayName":"Mistral Small (Latest)","enabled":true,"seats":["balanced","fast","smart"],"capabilities":{"json":true,"tools":true,"vision":true,"reasoning":false},"isFreeTier":true},{"id":"mistral-large-latest","displayName":"Mistral Large (Latest)","enabled":true,"seats":["smart","balanced"],"capabilities":{"json":true,"tools":true,"vision":true,"reasoning":true},"isFreeTier":true},{"id":"codestral-latest","displayName":"Codestral (Latest)","enabled":true,"seats":["balanced","smart"],"capabilities":{"json":true,"tools":true,"vision":false,"reasoning":false},"isFreeTier":true}]'::jsonb,
    rpm_limit = case when rpm_limit = 60 then 30 else rpm_limit end,
    rpd_limit = case when rpd_limit = 5000 then 1000 else rpd_limit end,
    updated_at = now()
where provider = 'mistral'
  and (
    models_json is null
    or jsonb_typeof(models_json) <> 'array'
    or jsonb_array_length(models_json) = 0
    or (jsonb_array_length(models_json) = 1 and models_json -> 0 ->> 'id' = 'auto')
  );
