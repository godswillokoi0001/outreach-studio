-- Store the verified research evidence behind each rewritten/approved email so
-- "✓ Research Verified" survives a reload and can be audited later.
alter table if exists public.messages
  add column if not exists rewrite_proof_receipt jsonb;
