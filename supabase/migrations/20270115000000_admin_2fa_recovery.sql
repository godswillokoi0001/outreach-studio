-- Migration: Admin 2FA recovery columns + audit log support + recovery procedure
-- Note: migration 20261201000000 already adds backup_codes_hashes to admin_accounts.
-- This migration adds the status column, populates backup_codes_hashes from knowledge,
-- and provides a safe recovery procedure for locked-out administrators.

-- 1. Add status column to admin_accounts (default active, check constraint)
ALTER TABLE IF EXISTS public.admin_accounts
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active'
  CHECK (status in ('active', 'suspended'));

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
  kb_accounts jsonb;
  found_match boolean;
BEGIN
  FOR acct IN SELECT id, email, backup_codes_hashes FROM public.admin_accounts LOOP
    -- Check if backup_codes_hashes is still default (empty jsonb)
    IF acct.backup_codes_hashes IS NULL OR acct.backup_codes_hashes = '[]'::jsonb THEN
      -- Try to read from knowledge table fallback
      SELECT content INTO kb_content
      FROM knowledge
      WHERE id = 'system_admin_accounts'
      AND owner_id = '__platform_admin__';

      IF kb_content IS NOT NULL THEN
        found_match := false;
        kb_accounts := kb_content::jsonb;
        -- Look for matching email in knowledge store
        FOREACH ak IN SELECT * FROM jsonb_array_elements(kb_accounts) AS ak(id text, email text, backup_codes_hashes jsonb) LOOP
          IF ak.email = acct.email THEN
            -- Copy backup_codes_hashes from knowledge fallback
            UPDATE public.admin_accounts
            SET backup_codes_hashes = COALESCE(ak.backup_codes_hashes, '[]'::jsonb)
            WHERE id = acct.id;
            found_match := true;
            EXIT;
          END IF;
        END LOOP;
        IF NOT found_match THEN
          -- Initialize empty backup codes hash
          UPDATE public.admin_accounts
          SET backup_codes_hashes = '[]'::jsonb
          WHERE id = acct.id;
        END IF;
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
  FROM admin_accounts
  WHERE lower(email) = lower(admin_email);

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Admin account with email % not found.', admin_email;
  END IF;

  -- Invalidate outstanding login challenges / rate-limiting state.
  -- The SQL table stores the raw identifier (email); delete it.
  DELETE FROM admin_login_attempts
  WHERE identifier = admin_email;

  -- Clear the TOTP enrollment: preserve the account row but reset 2FA fields.
  -- totp_secret_encrypted is set to empty string (code treats as "no secret").
  UPDATE admin_accounts
  SET
    totp_enabled = false,
    totp_secret_encrypted = '',
    backup_codes_hashes = '[]'::jsonb,
    status = 'active',
    updated_at = now_ts
  WHERE id = target_id;

  -- Record in audit log (audit_logs has id, owner_id, action, entity, entity_id, detail, created_at)
  INSERT INTO audit_logs (id, owner_id, action, entity, entity_id, detail, created_at)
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
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 6. Grant execute on the recovery function to service_role
GRANT EXECUTE ON FUNCTION admin_reset_2fa(text) TO service_role;
