/**
 * Supabase egress emergency cache.
 *
 * ETag/304 only saves Vercel→browser transfer. Supabase→Vercel egress is
 * charged on every query, so a poll that re-reads 500 rows to discover
 * "nothing changed" still costs the full rows. This cache answers repeat
 * reads from server memory after a tiny probe (HEAD count + newest
 * timestamp, ~100 bytes) proves the table unchanged.
 *
 * Correctness bounds:
 * - Any insert/delete changes the count; any update that bumps the
 *   timestamp column changes the probe. Migration
 *   20270211000000_updated_at_triggers.sql makes updated_at bump on every
 *   UPDATE for the main tables, so the probe is authoritative once applied.
 * - Entries also expire after MAX_AGE regardless of probe, bounding
 *   staleness for writes that somehow skip the timestamp.
 * - Writes through /api/data invalidate their table immediately.
 */

export const EGRESS_CACHE_MAX_AGE_MS = 5 * 60_000;
export const EGRESS_CACHE_MAX_ENTRIES = 64;
export const EGRESS_CACHE_MAX_BODY_BYTES = 4 * 1024 * 1024;

/** Timestamp column that moves when a row in the table changes. */
export const TABLE_PROBE_TIMESTAMP: Record<string, string> = {
  campaigns: "updated_at",
  leads: "updated_at",
  messages: "updated_at",
  scheduled_followups: "updated_at",
  replies: "updated_at",
  suppressions: "updated_at",
  knowledge: "updated_at",
  knowledge_sources: "updated_at",
  operator_conversations: "updated_at",
  send_logs: "created_at",
  audit_logs: "created_at",
  lead_events: "created_at",
  email_opens: "opened_at",
};

export function probeTimestampColumn(table: string): string | null {
  return TABLE_PROBE_TIMESTAMP[table] ?? null;
}

/** Signature of a table state: row count + newest change timestamp. */
export function probeSignature(count: number | null, newest: string | null): string {
  return `${count ?? -1}|${newest ?? ""}`;
}

export interface EgressCacheEntry<T> {
  signature: string;
  at: number;
  bytes: number;
  value: T;
}

export class EgressCache<T> {
  private entries = new Map<string, EgressCacheEntry<T>>();

  constructor(
    private maxEntries = EGRESS_CACHE_MAX_ENTRIES,
    private maxAgeMs = EGRESS_CACHE_MAX_AGE_MS,
  ) {}

  /** Cached value only when the probe signature matches and entry is fresh. */
  get(key: string, signature: string, now = Date.now()): T | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.signature !== signature || now - entry.at > this.maxAgeMs) {
      this.entries.delete(key);
      return null;
    }
    // LRU touch.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, signature: string, value: T, bytes: number, now = Date.now()): void {
    if (bytes > EGRESS_CACHE_MAX_BODY_BYTES) return;
    this.entries.delete(key);
    this.entries.set(key, { signature, at: now, bytes, value });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  /** Drop every entry whose key contains the marker (e.g. `|leads|`). */
  invalidate(marker: string): void {
    for (const key of Array.from(this.entries.keys())) {
      if (key.includes(marker)) this.entries.delete(key);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

/**
 * Slim a Gatekeeper report for list rows: the list/drawer only renders
 * reasons + headline checks. The full report (protocol traces, per-check
 * evidence) stays in the DB and on single-row reads.
 */
export function slimGatekeeperReport(report: unknown): unknown {
  if (!report || typeof report !== "object") return report;
  const r = report as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  // Every scalar the held/diagnosis/schedule UI reads; suggestedBody and
  // fixesApplied (the heavy fields) stay server-side.
  for (const key of [
    "checkedAt", "passed", "outcome", "score", "fixable", "cantBeFixed",
    "verifiedContentHash", "verifiedAt", "autoFixAttempts", "failureCategory",
  ]) {
    if (r[key] !== undefined) out[key] = r[key];
  }
  for (const key of ["cantBeFixedReason", "failureReason", "fixSummary", "suggestedSubject"]) {
    if (typeof r[key] === "string") out[key] = String(r[key]).slice(0, 300);
  }
  if (Array.isArray(r.reasons)) {
    out.reasons = r.reasons.slice(0, 4).map((x) => String(x).slice(0, 200));
  }
  if (Array.isArray(r.checks)) {
    // Failed checks only: passed checks carry no list-view information.
    out.checks = r.checks.filter((c) => c && typeof c === "object" && (c as Record<string, unknown>).passed === false).slice(0, 10).map((check) => {
      if (!check || typeof check !== "object") return check;
      const c = check as Record<string, unknown>;
      const slim: Record<string, unknown> = {};
      for (const key of ["id", "label", "passed", "layer"]) {
        if (c[key] !== undefined) slim[key] = c[key];
      }
      if (typeof c.reason === "string") slim.reason = c.reason.slice(0, 100);
      return slim;
    });
  }
  return out;
}

/** Slim a qualification score_reason for list rows (reasons capped). */
export function slimScoreReason(reason: unknown): unknown {
  if (!reason || typeof reason !== "object") return reason;
  const r = reason as Record<string, unknown>;
  const out: Record<string, unknown> = { ...r };
  if (Array.isArray(r.reasons)) out.reasons = r.reasons.slice(0, 6).map((x) => String(x).slice(0, 240));
  if (Array.isArray(r.evidence)) out.evidence = r.evidence.slice(0, 4).map((x) => String(x).slice(0, 200));
  for (const [key, value] of Object.entries(out)) {
    if (typeof value === "string" && value.length > 500) out[key] = `${value.slice(0, 500)}…`;
    else if (value && typeof value === "object" && !Array.isArray(value)) {
      // Nested evidence objects are drawer-only detail; keep scalars only.
      const nested: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v === null || ["string", "number", "boolean"].includes(typeof v)) {
          nested[k] = typeof v === "string" ? v.slice(0, 200) : v;
        }
      }
      out[key] = nested;
    }
  }
  return out;
}
