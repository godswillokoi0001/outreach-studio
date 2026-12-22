/**
 * Admin authenticator (TOTP/backup-code) feature flag.
 *
 * Testing default: OFF. Password + signed admin session are still required;
 * only the extra authenticator challenge / confirm-it-is-you re-auth is skipped.
 * Set ADMIN_2FA_ENABLED=true (or 1/yes/on) in the deployment environment to
 * restore the stored admin two-factor policy.
 */
export function isAdminTwoFactorEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = String(env.ADMIN_2FA_ENABLED ?? "").trim().toLowerCase();
  return raw === "true" || raw === "1" || raw === "yes" || raw === "on";
}
