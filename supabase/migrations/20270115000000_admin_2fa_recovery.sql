-- Migration: Admin 2FA recovery columns + audit log support + recovery procedure
-- Note: migration 20261201000000 already adds backup_codes_hashes to admin_accounts.
-- This migration adds the status column, populates backup_codes_hashes from knowledge,
-- and provides a safe recovery procedure for locked-out administrators.

-- 1. Add status column to admin_accounts (default active, check constraint).
-- Also ensure the columns this migration depends on exist: production was
-- missing backup_codes_hashes (20261201000000 only partially applied,
-- confirmed 2026-12-21), which aborted this migration.
ALTER TABLE IF EXISTS public.admin_accounts
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active'
  CHECK (status in ('active', 'suspended')),
  ADD COLUMN IF NOT EXISTS backup_codes_hashes jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS totp_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS totp_secret_encrypted text,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

-- 2. Ensure existing rows get the default status value
UPDATE public.admin_accounts
SET status = 'active'
WHERE status IS NULL;

-- 3. Populate backup_codes_hashes from knowledge fallback if empty (one-time migration)
--    (idempotent: only copies if the column is still at default '[]')
DO $$
DECLARE
  acct Record;
  kb_content text;
BEGIN
  FOR acct IN SELECT id, email, backup_codes_hashes FROM public.admin_accounts LOOP
    -- Check if backup_codes_hashes is still default (empty jsonb)
    IF acct.backup_codes_hashes IS NULL OR acct.backup_codes_hashes = '[]'::jsonb THEN
      -- Try to read from knowledge table fallback (if it exists)
      kb_content := NULL;
      IF to_regclass('public.knowledge') IS NOT NULL THEN
        SELECT content INTO kb_content
        FROM public.knowledge
        WHERE id = 'system_admin_accounts'
        AND owner_id = '__platform_admin__';
      END IF;

      IF kb_content IS NOT NULL AND jsonb_typeof(kb_content::jsonb) = 'array' THEN
        -- Copy backup_codes_hashes for the matching email, if present
        UPDATE public.admin_accounts a
        SET backup_codes_hashes = COALESCE(
          (
            SELECT elem -> 'backup_codes_hashes'
            FROM jsonb_array_elements(kb_content::jsonb) AS elem
            WHERE lower(elem ->> 'email') = lower(acct.email)
            LIMIT 1
          ),
          '[]'::jsonb
        )
        WHERE a.id = acct.id;
      ELSE
        -- No knowledge fallback, just ensure default
        UPDATE public.admin_accounts
        SET backup_codes_hashes = '[]'::jsonb
        WHERE id = acct.id;
      END IF;
    END IF;
  END LOOP;
END $$;

-- 4. Grant permissions
GRANT ALL ON public.admin_accounts TO service_role;

-- 5. Recovery procedure: reset 2FA enrollment for a specific admin email.
--    Intended to be called once by an operator with service-role access via
--    Supabase SQL editor or psql:  CALL admin_reset_2fa('censusokoi515@gmail.com');
--    Safety: only modifies the matching row; preserves email, password hash,
--    role, and all other data. Does NOT disable 2FA permanently — the admin
--    can re-enroll a new authenticator after this reset.
CREATE OR REPLACE FUNCTION admin_reset_2fa(admin_email text)
RETURNS void AS $$
DECLARE
  target_id text;
  now_ts timestamptz := now();
BEGIN
  -- Verify the account exists and is the rightful admin (exact match, case-insensitive)
  SELECT id INTO target_id
  FROM public.admin_accounts
  WHERE lower(email) = lower(admin_email);

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Admin account with email % not found.', admin_email;
  END IF;

  -- Invalidate outstanding login challenges / rate-limiting state.
  -- The SQL table stores the raw identifier (email); delete it.
  DELETE FROM public.admin_login_attempts
  WHERE identifier = admin_email;

  -- Clear the TOTP enrollment: preserve the account row but reset 2FA fields.
  -- totp_secret_encrypted is set to empty string (code treats as "no secret").
  UPDATE public.admin_accounts
  SET
    totp_enabled = false,
    totp_secret_encrypted = '',
    backup_codes_hashes = '[]'::jsonb,
    status = 'active',
    updated_at = now_ts
  WHERE id = target_id;

  -- Record in audit log (audit_logs has id, owner_id, action, entity, entity_id, detail, created_at)
  INSERT INTO public.audit_logs (id, owner_id, action, entity, entity_id, detail, created_at)
  VALUES (
    'recv2fa_' || encode(gen_random_bytes(3), 'hex'),
    '__platform_admin__',
    'admin_2fa_reset',
    'admin_account',
    target_id,
    jsonb_build_object(
      'actorId', 'server_recovery',
      'actorEmail', admin_email,
      'actorRole', 'super_admin',
      'action', 'admin_2fa_reset',
      'targetEmail', admin_email,
      'initiatedBy', 'server_recovery'
    ),
    now_ts
  );

  RETURN;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions;

-- 6. Only the service role may execute the recovery function. Postgres
-- grants EXECUTE to PUBLIC by default, so revoke it explicitly.
REVOKE ALL ON FUNCTION public.admin_reset_2fa(text) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_reset_2fa(text) TO service_role;
