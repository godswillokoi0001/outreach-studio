-- Repair pooled AI keys saved as Custom/auto by the Add Pooled Key dialog bug.
-- Only the bug signature is touched: provider='custom', auto-only (or empty)
-- models, and a named provider implied by the label or base URL. Deliberate
-- custom endpoints with real models are never rewritten. Idempotent: repaired
-- rows read back as the named provider, so re-running matches nothing.
-- The app also repairs these rows at read time (repairCustomAdminKeyRecord)
-- and persists them, so this migration is belt-and-braces for stored data.

with repairs(provider, label_pattern, base_host, base_url, rpm_limit, rpd_limit, models_json) as (
  values
    ('sambanova', '%sambanova%', 'api.sambanova.ai', 'https://api.sambanova.ai/v1', 20, 60,
     '[{"id":"gpt-oss-120b","displayName":"GPT-OSS 120B (SambaNova)","enabled":true,"seats":["smart","balanced"],"capabilities":{"json":true,"tools":true,"vision":false,"reasoning":true},"isFreeTier":true},{"id":"gpt-oss-20b","displayName":"GPT-OSS 20B (SambaNova)","enabled":true,"seats":["fast","balanced"],"capabilities":{"json":true,"tools":true,"vision":false,"reasoning":false},"isFreeTier":true},{"id":"gemma-4-31B-it","displayName":"Gemma 4 31B IT (SambaNova)","enabled":true,"seats":["balanced","fast"],"capabilities":{"json":true,"tools":true,"vision":true,"reasoning":false},"isFreeTier":true}]'::jsonb),
    ('cohere', '%cohere%', 'api.cohere.ai', 'https://api.cohere.ai/compatibility/v1', 20, 33,
     '[{"id":"command-a-03-2025","displayName":"Command A (Cohere)","enabled":true,"seats":["smart","balanced"],"capabilities":{"json":true,"tools":false,"vision":false,"reasoning":false},"isFreeTier":true},{"id":"command-r-plus-08-2024","displayName":"Command R+ (Cohere)","enabled":true,"seats":["balanced","smart"],"capabilities":{"json":true,"tools":true,"vision":false,"reasoning":false},"isFreeTier":true},{"id":"command-r7b-12-2024","displayName":"Command R7B (Cohere)","enabled":true,"seats":["fast","balanced"],"capabilities":{"json":true,"tools":false,"vision":false,"reasoning":false},"isFreeTier":true}]'::jsonb),
    ('mistral', '%mistral%', 'api.mistral.ai', 'https://api.mistral.ai/openai/v1', 30, 1000,
     '[{"id":"mistral-small-latest","displayName":"Mistral Small (Latest)","enabled":true,"seats":["balanced","fast","smart"],"capabilities":{"json":true,"tools":true,"vision":true,"reasoning":false},"isFreeTier":true},{"id":"mistral-large-latest","displayName":"Mistral Large (Latest)","enabled":true,"seats":["smart","balanced"],"capabilities":{"json":true,"tools":true,"vision":true,"reasoning":true},"isFreeTier":true},{"id":"codestral-latest","displayName":"Codestral (Latest)","enabled":true,"seats":["balanced","smart"],"capabilities":{"json":true,"tools":true,"vision":false,"reasoning":false},"isFreeTier":true}]'::jsonb),
    ('deepinfra', '%deepinfra%', 'api.deepinfra.com', 'https://api.deepinfra.com/v1/openai', 20, 500,
     '[{"id":"meta-llama/Llama-3.3-70B-Instruct-Turbo","displayName":"Llama 3.3 70B Turbo (DeepInfra)","enabled":true,"seats":["balanced","smart"],"capabilities":{"json":true,"tools":true,"vision":false,"reasoning":false}},{"id":"openai/gpt-oss-120b","displayName":"GPT-OSS 120B (DeepInfra)","enabled":true,"seats":["smart","balanced"],"capabilities":{"json":true,"tools":true,"vision":false,"reasoning":true}},{"id":"Qwen/Qwen3-32B","displayName":"Qwen 3 32B (DeepInfra)","enabled":true,"seats":["balanced","fast"],"capabilities":{"json":true,"tools":true,"vision":false,"reasoning":true}}]'::jsonb),
    ('huggingface', '%hugging%face%', 'router.huggingface.co', 'https://router.huggingface.co/v1', 10, 100,
     '[{"id":"openai/gpt-oss-120b","displayName":"GPT-OSS 120B (HF Router)","enabled":true,"seats":["smart","balanced"],"capabilities":{"json":true,"tools":true,"vision":false,"reasoning":true}},{"id":"meta-llama/Llama-3.3-70B-Instruct","displayName":"Llama 3.3 70B (HF Router)","enabled":true,"seats":["balanced","smart"],"capabilities":{"json":true,"tools":true,"vision":false,"reasoning":false}},{"id":"Qwen/Qwen3-32B","displayName":"Qwen 3 32B (HF Router)","enabled":true,"seats":["balanced","fast"],"capabilities":{"json":true,"tools":true,"vision":false,"reasoning":true}}]'::jsonb),
    ('together', '%together%ai%', 'api.together.xyz', 'https://api.together.xyz/v1', 20, 500,
     '[{"id":"meta-llama/Llama-3.3-70B-Instruct-Turbo","displayName":"Llama 3.3 70B Turbo (Together)","enabled":true,"seats":["balanced","smart"],"capabilities":{"json":true,"tools":true,"vision":false,"reasoning":false}},{"id":"openai/gpt-oss-120b","displayName":"GPT-OSS 120B (Together)","enabled":true,"seats":["smart","balanced"],"capabilities":{"json":true,"tools":true,"vision":false,"reasoning":true}},{"id":"Qwen/Qwen2.5-72B-Instruct-Turbo","displayName":"Qwen 2.5 72B Turbo (Together)","enabled":true,"seats":["smart","balanced"],"capabilities":{"json":true,"tools":true,"vision":false,"reasoning":false}}]'::jsonb),
    ('fireworks', '%fireworks%ai%', 'api.fireworks.ai', 'https://api.fireworks.ai/inference/v1', 20, 500,
     '[{"id":"accounts/fireworks/models/llama-v3p3-70b-instruct","displayName":"Llama 3.3 70B (Fireworks)","enabled":true,"seats":["balanced","smart"],"capabilities":{"json":true,"tools":true,"vision":false,"reasoning":false}},{"id":"accounts/fireworks/models/gpt-oss-120b","displayName":"GPT-OSS 120B (Fireworks)","enabled":true,"seats":["smart","balanced"],"capabilities":{"json":true,"tools":true,"vision":false,"reasoning":true}},{"id":"accounts/fireworks/models/qwen3-32b","displayName":"Qwen 3 32B (Fireworks)","enabled":true,"seats":["balanced","fast"],"capabilities":{"json":true,"tools":true,"vision":false,"reasoning":true}}]'::jsonb)
)
update public.admin_ai_keys k
set provider = r.provider,
    base_url = r.base_url,
    models_json = r.models_json,
    rpm_limit = case when k.rpm_limit = 60 then r.rpm_limit else k.rpm_limit end,
    rpd_limit = case when k.rpd_limit = 5000 then r.rpd_limit else k.rpd_limit end,
    health_status = 'healthy',
    cooldown_until = null,
    cooldown_step = 0,
    last_error = null,
    updated_at = now()
from repairs r
where k.provider = 'custom'
  and (
    k.models_json is null
    or jsonb_typeof(k.models_json) <> 'array'
    or jsonb_array_length(k.models_json) = 0
    or (jsonb_array_length(k.models_json) = 1 and k.models_json -> 0 ->> 'id' = 'auto')
  )
  and (
    lower(coalesce(k.label, '')) like r.label_pattern
    or lower(coalesce(k.base_url, '')) like '%' || r.base_host || '%'
  );
