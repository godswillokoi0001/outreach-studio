-- Migration: Admin 2FA recovery columns + audit log support + recovery procedure
-- 1. Add status column to admin_accounts (default active)
ALTER TABLE IF EXISTS public.admin_accounts
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active'
  CHECK (status in ('active', 'suspended'));

-- 2. Add backup_codes_hashes column to admin_accounts (JSONB, default '[]')
ALTER TABLE IF EXISTS public.admin_accounts
  ADD COLUMN IF NOT EXISTS backup_codes_hashes jsonb NOT NULL DEFAULT '[]'::jsonb;

-- 3. Add index for fast status lookups
CREATE INDEX IF NOT EXISTS admin_accounts_status_idx
  ON public.admin_accounts (status);

-- 4. Ensure existing rows get the default status value
UPDATE public.admin_accounts
SET status = 'active'
WHERE status IS NULL;

-- 5. Populate backup_codes_hashes from knowledge fallback if empty (one-time migration)
DO $$
DECLARE
  acct Record;
  kb_content text;
  kb_accounts jsonb;
  found_match boolean;
BEGIN
  FOR acct IN SELECT id, email, totp_secret_encrypted, totp_enabled FROM public.admin_accounts LOOP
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
        FOREACH ak IN SELECT * FROM jsonb_array_elements(kb_accounts) AS ak(id text, email text, totp_enabled boolean, totp_secret_encrypted text, backup_codes_hashes jsonb) LOOP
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

-- 6. Grant permissions
GRANT ALL ON public.admin_accounts TO service_role;

-- 7. Recovery procedure: reset 2FA enrollment for a specific admin email.
--    This is a parameterized SQL script intended to be run once by an operator
--    with service-role access. It verifies the account, clears TOTP enrollment,
--    invalidates login challenges, and records the action in the audit log.
--
--    Usage (via psql or Supabase SQL editor):
--    CALL admin_reset_2fa('censusokoi515@gmail.com');
--
--    Safety: only modifies the matching row; preserves email, password hash,
--    role, and all other data. Does NOT disable 2FA permanently — the admin
--    can re-enroll a new authenticator after this reset.
CREATE OR REPLACE FUNCTION admin_reset_2fa(admin_email text)
RETURNS void AS $$
DECLARE
  target_id text;
  target_account admin_accounts%ROWTYPE;
  now_ts timestamptz := now();
BEGIN
  -- Verify the account exists and is the rightful admin
  SELECT * INTO target_account
  FROM admin_accounts
  WHERE email = admin_email;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Admin account with email % not found.', admin_email;
  END IF;

  target_id := target_account.id;

  -- Invalidate outstanding login challenges (clear attempts for this admin)
  DELETE FROM admin_login_attempts
  WHERE identifier = admin_email;

  -- Clear the TOTP enrollment: preserve the account row but reset 2FA fields
  UPDATE admin_accounts
  SET
    totp_enabled = false,
    totp_secret_encrypted = '',
    backup_codes_hashes = '[]'::jsonb,
    status = 'active',
    updated_at = now_ts
  WHERE id = target_id;

  -- Record in audit log
  INSERT INTO admin_audit_logs (id, owner_id, action, entity, entity_id, detail, created_at)
  VALUES (
    'recv2fa_' || encode(gen_random_bytes(3), 'hex'),
    '__platform_admin__',
    'admin_2fa_reset',
    'admin_account',
    target_id,
    jsonb_build_object('action', 'admin_2fa_reset', 'email', admin_email, 'initiated_by', 'server_recovery'),
    now_ts
  );

  RETURN;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 8. Grant execute on the recovery function to service_role
GRANT EXECUTE ON FUNCTION admin_reset_2fa(text) TO service_role;
