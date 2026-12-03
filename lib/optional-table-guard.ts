/**
 * Short-circuit cache for optional Supabase tables that may not be migrated yet
 * (e.g. `user_auth_profiles`, `admin_notifications`).
 *
 * When PostgREST returns 404 / PGRST205 / 42P01, memoizes the missing-table state
 * for 10 minutes so callers fall back immediately without hammering Supabase with
 * hundreds of failing 404 requests per hour.
 */

const MISSING_TABLE_TTL_MS = 10 * 60_000;
const missingTableUntil = new Map<string, number>();

export function isMissingOptionalTableError(
  error: { code?: unknown; status?: unknown; message?: unknown } | null | undefined,
): boolean {
  if (!error) return false;
  const code = String(error.code ?? "").trim().toUpperCase();
  const status = Number(error.status ?? 0);
  const message = String(error.message ?? "");
  return (
    code === "PGRST205" ||
    code === "42P01" ||
    status === 404 ||
    /could not find the table|relation .* does not exist|schema cache/i.test(message)
  );
}

export function isOptionalTableMissing(table: string, nowMs = Date.now()): boolean {
  const until = missingTableUntil.get(table) ?? 0;
  if (until <= 0) return false;
  if (nowMs >= until) {
    missingTableUntil.delete(table);
    return false;
  }
  return true;
}

export function markOptionalTableMissingIfApplicable(
  table: string,
  error: { code?: unknown; status?: unknown; message?: unknown } | null | undefined,
  ttlMs = MISSING_TABLE_TTL_MS,
  nowMs = Date.now(),
): boolean {
  if (!isMissingOptionalTableError(error)) return false;
  missingTableUntil.set(table, nowMs + Math.max(1_000, ttlMs));
  return true;
}

export function __resetMissingOptionalTablesForTests(): void {
  missingTableUntil.clear();
}
