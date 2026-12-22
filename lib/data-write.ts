/**
 * Pure rules for the owner-scoped data route.
 *
 * Keeping the table allowlist and the row scrubbing here (instead of inside
 * `app/api/data/route.ts`) means the write path can be tested directly — the
 * `operator_conversations` 400 regression started here, in a payload the route
 * forwarded to Postgres without checking.
 */

import { slimGatekeeperReport, slimScoreReason } from "./egress-cache";

export class DataTableError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/** Tables the browser may read and write through /api/data. */
export const DATA_COLUMNS: Record<string, string[]> = {
  campaigns: [
    "id", "owner_id", "name", "instruction", "config", "status", "sheet_source",
    "approved_at", "created_at", "updated_at",
  ],
  leads: [
    "id", "owner_id", "campaign_id", "business", "contact_name", "role", "email",
    "email_norm", "website", "phone", "location", "industry", "notes", "extra",
    "email_source", "email_verified", "email_evidence_url", "email_verified_at", "do_not_contact",
    "email_verification_state", "email_verification_reason", "email_verification_checked_at", "email_verification_email",
    "source", "source_ref", "sheet_row", "status", "score", "priority", "contact_name_verified", "contact_name_evidence",
    "score_reason", "research", "research_at", "research_ok", "manual_research",
    "last_contacted_at", "created_at", "updated_at",
  ],
  messages: [
    "id", "owner_id", "lead_id", "campaign_id", "step", "kind", "subject", "body",
    "angle", "rationale", "service", "status", "gmail_id", "thread_id",
    "gatekeeper_status", "gatekeeper_score", "gatekeeper_report", "gatekeeper_checked_at", "gatekeeper_verified_hash",
    "rfc_message_id", "sent_at", "error", "approved_at", "scheduled_for",
    "schedule_timezone", "schedule_reason", "processing_started_at", "send_attempts",
    "last_send_error", "to_email", "tracking_id", "opened_at", "last_opened_at", "open_count",
    "created_at", "updated_at",
  ],
  scheduled_followups: [
    "id", "owner_id", "lead_id", "campaign_id", "parent_message_id", "followup_step",
    "to_email", "subject", "body", "thread_id", "in_reply_to_message_id", "status",
    "scheduled_for", "schedule_timezone", "schedule_reason", "processing_started_at",
    "send_attempts", "last_send_error", "gmail_id", "sent_at", "created_at", "updated_at",
  ],
  replies: [
    "id", "owner_id", "lead_id", "thread_id", "gmail_id", "from_email", "subject",
    "snippet", "body", "received_at", "classification", "summary",
    "recommended_action", "draft_reply", "handled", "created_at", "updated_at",
  ],
  suppressions: ["id", "owner_id", "email", "reason", "created_at", "updated_at"],
  send_logs: ["id", "owner_id", "lead_id", "message_id", "status", "at", "created_at"],
  audit_logs: ["id", "owner_id", "action", "entity", "entity_id", "detail", "created_at"],
  lead_events: ["id", "owner_id", "lead_id", "action", "detail", "created_at"],
  knowledge: [
    "id", "owner_id", "category", "title", "content", "sort", "is_master",
    "created_at", "updated_at",
  ],
  knowledge_sources: ["id", "owner_id", "label", "kind", "url", "content", "created_at", "updated_at"],
  email_opens: ["id", "owner_id", "message_id", "lead_id", "opened_at", "user_agent"],
  operator_conversations: [
    "id", "owner_id", "title", "mode", "model", "provider_id", "messages", "contents",
    "started_at", "ended_at", "duration_seconds", "created_at", "updated_at",
  ],
};

/**
 * Columns the browser may READ but never write. Gatekeeper verdicts and
 * contact-name verification are server-issued proof; letting the client
 * write them would let anyone forge a pass through /api/data.
 */
export const READ_ONLY_COLUMNS: Record<string, string[]> = {
  messages: [
    "gatekeeper_status", "gatekeeper_score", "gatekeeper_report",
    "gatekeeper_checked_at", "gatekeeper_verified_hash",
  ],
  leads: ["contact_name_verified", "contact_name_evidence", "email_verification_state", "email_verification_reason", "email_verification_checked_at", "email_verification_email"],
};

const TIMESTAMP_COLUMNS = new Set([
  "created_at", "updated_at", "approved_at", "scheduled_for", "processing_started_at", "sent_at", "research_at",
  "last_contacted_at", "received_at", "opened_at", "at", "started_at", "ended_at", "gatekeeper_checked_at", "email_verification_checked_at",
]);

/** Global intelligence and system security tables are never browser data. */
const RESTRICTED_TABLES = new Set([
  "global_knowledge_modules",
  "user_business_profiles",
  "background_jobs",
  "admin_accounts",
  "admin_login_attempts",
]);

export type DataRow = Record<string, unknown>;

export function resolveDataTable(name: string | null): string {
  if (name && RESTRICTED_TABLES.has(name)) {
    throw new DataTableError("Access to restricted global intelligence or system tables is denied.", 403);
  }
  if (!name || !DATA_COLUMNS[name]) {
    throw new DataTableError(`Unknown data table: ${name ?? "(none)"}.`, 400);
  }
  return name;
}

/** Screens that only need counters ask for a few columns instead of `*`. */
export function resolveColumns(table: string, raw: string | null): string {
  if (!raw) return "*";
  const allowed = new Set(DATA_COLUMNS[table] ?? []);
  const requested = raw
    .split(",")
    .map((value) => value.trim())
    .filter((value) => /^[a-z][a-z0-9_]*$/.test(value) && allowed.has(value));
  if (requested.length === 0) return "*";
  // Every row needs its id: the client turns it into the document handle.
  if (!requested.includes("id")) requested.unshift("id");
  return requested.join(",");
}

/* ------------------------------------------------------------------ */
/* Slim list projection (Fast Origin Transfer)                         */
/* ------------------------------------------------------------------ */

/**
 * Columns a list/poll never needs. `leads.research` is the heavy one: it holds
 * page HTML, Lighthouse payloads and screenshot data URLs that used to be sent
 * with every poll of every screen.
 */
export const LIST_OMITTED_COLUMNS: Record<string, string[]> = {
  // Omit multi-megabyte research blobs from leads list queries at the SQL SELECT level.
  // Single-row reads (?id=…) still return the full row on demand.
  leads: ["research", "manual_research"],
  operator_conversations: ["contents", "messages"],
  email_opens: ["user_agent"],
};

/** Internal system/state categories stored in `public.knowledge` that list views must exclude at the SQL level. */
export const INTERNAL_KNOWLEDGE_CATEGORIES = [
  "system_email_rewrites",
  "system_background_jobs",
  "system_onboarding_state",
  "system_kb_structured",
  "system_growth_run",
  "system_growth_report",
  "system_followup_settings",
  "system_alerts_read",
  "system_user_avatar",
  "system_user_password",
  "system_user_settings",
  "system_business_profile",
  "system_sender_ips",
  "system_platform_notifications",
  "system_platform_checks",
  "system_platform_cleanup",
  "system_platform_admin_auth",
  "system_platform_admin_chat",
  "growth_advisor_profile",
  "growth_advisor_report",
] as const;

export const INTERNAL_KNOWLEDGE_CATEGORY_PREFIXES = ["system_", "growth_advisor_"] as const;
export const INTERNAL_KNOWLEDGE_ID_PREFIXES = ["system_", "growth_advisor_", "adm_log_"] as const;

/**
 * Server-owned records the browser must never read, write or delete through
 * /api/data — even its own owner's. Password hashes
 * (`system_user_password_<owner>`), BYOK/LLM key vaults
 * (`system_llm_user_keys_<owner>`, `system_user_byok_<owner>`), platform and
 * admin documents all live in `knowledge` under an owner id, and the old
 * prefix list missed several of them: a signed-in user could fetch their
 * password-hash / encrypted-key documents with `?id=` or `include_internal=1`,
 * and PATCH had no check at all.
 *
 * The only `system_*` documents the client itself owns are its onboarding
 * state and structured knowledge base; everything else `system_*` (and
 * `adm_log_*`) is protected.
 */
const CLIENT_OWNED_SYSTEM_ID_PREFIXES = ["system_onboarding_", "system_kb_structured_"] as const;
const CLIENT_OWNED_SYSTEM_CATEGORIES = new Set(["system_onboarding_state", "system_kb_structured"]);

export function isProtectedClientRecordId(id: string): boolean {
  if (CLIENT_OWNED_SYSTEM_ID_PREFIXES.some((prefix) => id.startsWith(prefix))) return false;
  return id.startsWith("system_") || id.startsWith("adm_log_");
}

/** True when a client write tries to file a row under a server-owned category. */
export function isProtectedClientCategory(category: unknown): boolean {
  const value = typeof category === "string" ? category.trim() : "";
  if (!value || CLIENT_OWNED_SYSTEM_CATEGORIES.has(value)) return false;
  return value.startsWith("system_") || value.startsWith("adm_log_");
}

/** True when PostgREST/Postgres failed with a 57014 statement timeout — never retry full-table scans on it. */
export function isStatementTimeoutError(error: { code?: unknown; message?: unknown } | null | undefined): boolean {
  if (!error) return false;
  const code = String(error.code ?? "").trim();
  const msg = String(error.message ?? "");
  return code === "57014" || /statement timeout|canceling statement/i.test(msg);
}

/**
 * The explicit column list a list request gets when it does not name one.
 * A single row (`?id=…`) still returns everything, so a research drawer can
 * load its heavy payload on demand.
 */
/** The explicit column array a list read should request for a table. */
export function listColumns(table: string): string[] {
  const omitted = new Set(LIST_OMITTED_COLUMNS[table] ?? []);
  const keep = (DATA_COLUMNS[table] ?? []).filter((column) => !omitted.has(column));
  if (keep.length > 0 && !keep.includes("id")) keep.unshift("id");
  return keep;
}

export function slimListColumns(table: string, raw: string | null): string {
  const requested = resolveColumns(table, raw);
  if (requested !== "*") return requested;
  const omitted = new Set(LIST_OMITTED_COLUMNS[table] ?? []);
  const keep = (DATA_COLUMNS[table] ?? []).filter((column) => !omitted.has(column));
  if (keep.length === 0) return "*";
  if (!keep.includes("id")) keep.unshift("id");
  return keep.join(",");
}

const HEAVY_VALUE_KEY = /(?:raw_html|scraped_html|screenshot|pagespeed|research_payload|html_source)/i;
const MAX_STRING_CHARS = 2_000;

/** Deep-strip base64/HTML blobs from a research object before it is sent. */
function slimValue(value: unknown, key: string, depth: number): unknown {
  if (depth > 6) return undefined;
  if (typeof value === "string") {
    if (HEAVY_VALUE_KEY.test(key)) return undefined;
    if (/^data:[a-z]+\/[a-z0-9.+-]+;base64,/i.test(value)) return undefined;
    if (/<html|<!doctype html|<body/i.test(value)) return undefined;
    return value.length > MAX_STRING_CHARS ? `${value.slice(0, MAX_STRING_CHARS)}…` : value;
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, 50)
      .map((item) => slimValue(item, key, depth + 1))
      .filter((item) => item !== undefined);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [childKey, child] of Object.entries(value as Record<string, unknown>)) {
      if (HEAVY_VALUE_KEY.test(childKey)) continue;
      const cleaned = slimValue(child, childKey, depth + 1);
      if (cleaned !== undefined) out[childKey] = cleaned;
    }
    return out;
  }
  return value;
}

/**
 * Drop raw HTML, base64 blobs and oversized strings from a list row.
 * `research` stays useful for a card or a drawer header, without the payload.
 */
const LIST_JSON_COLUMNS = new Set(["research","score_reason","gatekeeper_report","detail","config","extra"]);
const LIST_TEXT_CAPS: Record<string, number> = { body: 4000, draft_reply: 2000, notes: 1000, rationale: 1000, content: 20000, snippet: 500, summary: 1000 };
/** Cap heavy JSON/text in every list row; single-row reads stay full. */
export function slimListRow(table: string, row: DataRow): DataRow {
  void table;
  let out: DataRow | null = null;
  for (const [key, value] of Object.entries(row)) {
    let next = value;
    if (key === "gatekeeper_report" && value && typeof value === "object") next = slimGatekeeperReport(value);
    else if (key === "score_reason" && value && typeof value === "object") next = slimScoreReason(value);
    else if (LIST_JSON_COLUMNS.has(key) && value && typeof value === "object") next = slimValue(value, key, 0) ?? null;
    else if (typeof value === "string" && LIST_TEXT_CAPS[key] && value.length > LIST_TEXT_CAPS[key]) next = `${value.slice(0, LIST_TEXT_CAPS[key])}…`;
    if (next !== value) { out ??= { ...row }; out[key] = next; }
  }
  return out ?? row;
}

export function resolveOrder(table: string, raw: string | null): { column: string; ascending: boolean } | null {
  if (!raw) return null;
  const [column, direction] = raw.split(".");
  const allowed = new Set(DATA_COLUMNS[table] ?? []);
  if (!column || !/^[a-z][a-z0-9_]*$/.test(column) || !allowed.has(column)) return null;
  return { column, ascending: direction !== "desc" };
}

/** Drop unknown keys, ownership fields and empty timestamps before writing. */
export function cleanRowValues(table: string, raw: unknown): DataRow {
  if (!raw || typeof raw !== "object") return {};
  const allowed = new Set(DATA_COLUMNS[table] ?? []);
  const readOnly = new Set(READ_ONLY_COLUMNS[table] ?? []);
  const out: DataRow = {};

  for (const [key, value] of Object.entries(raw as DataRow)) {
    if (key === "id" || key === "owner_id" || key === "ownerId") continue;
    if (readOnly.has(key)) continue;
    if (!allowed.has(key) || value === undefined) continue;
    if (typeof value === "string" && value.trim() === "" && TIMESTAMP_COLUMNS.has(key)) {
      out[key] = null;
      continue;
    }
    out[key] = value;
  }
  return out;
}

/** Attach ownership only after removing all client-supplied identity fields. */
export function buildOwnedWriteRow(
  table: string,
  id: string,
  ownerId: string,
  raw: unknown,
): DataRow {
  return { ...cleanRowValues(table, raw), id, owner_id: ownerId };
}

/**
 * A write must name its row. `values` is optional (a bare touch is valid), but
 * an unready autosave that arrives without an id is a client bug, and answering
 * it with a silent success would hide the loss — so it is rejected clearly.
 */
export function normalizeWritePayload(
  tableName: string | null,
  body: unknown,
): { table: string; id: string; values: DataRow } {
  const table = resolveDataTable(tableName);
  const payload = (body && typeof body === "object" ? body : {}) as { id?: unknown; values?: unknown };
  const id = typeof payload.id === "string" ? payload.id.trim() : "";
  if (!id) throw new DataTableError("An id is required to save a record.", 400);
  return { table, id, values: cleanRowValues(table, payload.values) };
}

/**
 * PostgREST names the column it could not find. Reading it lets the write retry
 * without that field, so an autosave still lands on a database whose last
 * migration is behind the code instead of failing with a 400 forever.
 */
export function unsupportedColumnFromError(message: string | null | undefined): string | null {
  if (!message) return null;
  const quoted = message.match(/find the '([a-z0-9_]+)' column/i);
  if (quoted?.[1]) return quoted[1];
  const plain = message.match(/column "?([a-z0-9_]+)"? (?:of relation .* )?does not exist/i);
  if (plain?.[1]) return plain[1];
  return null;
}

/** Remove one offending column (id/owner_id can never be dropped). */
export function dropUnsupportedColumn(values: DataRow, column: string): DataRow {
  if (column === "id" || column === "owner_id") return values;
  const next = { ...values };
  delete next[column];
  return next;
}

/**
 * The operator autosave must never fire before there is something to save or
 * before the signed-in account is known — that is what produced the empty 400s.
 */
export function isOperatorAutosaveReady(input: {
  userId?: string | null;
  messages?: unknown[] | null;
  memoryReady?: boolean;
}): boolean {
  if (input.memoryReady === false) return false;
  if (typeof input.userId !== "string" || !input.userId.trim()) return false;
  return Array.isArray(input.messages) && input.messages.length > 0;
}

/** A 400/403 will never succeed on retry: stop the loop instead of flooding. */
export function isFatalAutosaveStatus(status: number | null | undefined): boolean {
  return status === 400 || status === 403 || status === 404;
}

/** Read the HTTP status the data client attached to a rejected write. */
export function isFatalAutosaveError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = Number((error as { status?: unknown }).status ?? 0);
  return isFatalAutosaveStatus(status);
}

/* ------------------------------------------------------------------ */
/* Partial-save reporting (schema drift)                               */
/* ------------------------------------------------------------------ */

/** Non-breaking response header naming the columns a save had to drop. */
export const DROPPED_COLUMNS_HEADER = "X-Knowrevo-Dropped-Columns";

/**
 * Fold one schema-drift drop into the report. Ownership columns are never
 * "dropped", and the same column is only reported once.
 */
export function recordDroppedColumn(droppedColumns: string[], column: string): string[] {
  if (!column || column === "id" || column === "owner_id") return droppedColumns;
  if (droppedColumns.includes(column)) return droppedColumns;
  return [...droppedColumns, column];
}

/** One structured warning per partial save; silent when nothing was dropped. */
export function logDroppedColumns(
  table: string,
  operation: "upsert" | "update",
  droppedColumns: string[],
): void {
  if (droppedColumns.length === 0) return;
  console.warn("[data-write] partial_save_dropped_columns", {
    table,
    operation,
    droppedColumns,
  });
}

/* ------------------------------------------------------------------ */
/* Pagination (list routes never read an unbounded table)              */
/* ------------------------------------------------------------------ */

/** Rows a list read returns when the caller does not ask for a page. */
export const DEFAULT_LIST_LIMIT = 500;
/** Hard ceiling for one list read — larger screens must page with `offset`. */
export const MAX_LIST_LIMIT = 1000;

export interface ListWindow {
  limit: number;
  offset: number;
  /** PostgREST `.range(from, to)` bounds (inclusive). */
  from: number;
  to: number;
}

/** Parse `limit` / `offset` into a bounded `.range(from, to)` window. */
export function resolveListWindow(
  rawLimit: string | number | null,
  rawOffset: string | number | null,
): ListWindow {
  const parsedLimit = Number(rawLimit);
  const parsedOffset = Number(rawOffset);
  const limit =
    Number.isFinite(parsedLimit) && parsedLimit > 0
      ? Math.min(Math.floor(parsedLimit), MAX_LIST_LIMIT)
      : DEFAULT_LIST_LIMIT;
  const offset =
    Number.isFinite(parsedOffset) && parsedOffset > 0 ? Math.floor(parsedOffset) : 0;
  return { limit, offset, from: offset, to: offset + limit - 1 };
}

/* ------------------------------------------------------------------ */
/* Payload caps (Postgres never stores multi-MB blobs)                 */
/* ------------------------------------------------------------------ */

/** Largest inline base64 image allowed inside `leads.research`. */
export const MAX_STORED_INLINE_IMAGE_BYTES = 35 * 1024;
/** Largest JSON payload allowed in one `search_enrichment_cache` row. */
export const MAX_CACHE_PAYLOAD_BYTES = 8 * 1024;

export function utf8ByteLength(value: unknown): number {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
  if (!text) return 0;
  return new TextEncoder().encode(text).length;
}

const INLINE_IMAGE = /^data:image\/[a-z0-9.+-]+;base64,/i;

/**
 * Remove inline base64 images larger than 35 KB from a research object so a
 * single screenshot can never add megabytes to `leads.research`.
 */
export function stripOversizedInlineImages<T>(value: T, depth = 0): T {
  if (depth > 8) return value;
  if (typeof value === "string") {
    return (INLINE_IMAGE.test(value) && value.length > MAX_STORED_INLINE_IMAGE_BYTES
      ? `[inline image removed: ${Math.round(value.length / 1024)} KB]`
      : value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripOversizedInlineImages(item, depth + 1)) as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = stripOversizedInlineImages(child, depth + 1);
    }
    return out as T;
  }
  return value;
}

/**
 * Shrink an arbitrary payload until its JSON form fits `maxBytes`.
 * Inline data URLs are dropped outright; long strings, arrays and deep objects
 * are progressively truncated, and a payload that still cannot fit becomes a
 * tiny truncation marker rather than an unbounded Postgres row.
 */
export function capJsonPayload<T>(payload: T, maxBytes = MAX_CACHE_PAYLOAD_BYTES): T {
  if (utf8ByteLength(payload) <= maxBytes) return stripInlineImages(payload);
  for (const maxString of [4000, 2000, 1000, 500, 200, 80, 20]) {
    const candidate = shrinkPayload(payload, maxString, 0);
    if (utf8ByteLength(candidate) <= maxBytes) return candidate as T;
  }
  return { truncated: true } as T;
}

function stripInlineImages<T>(value: T, depth = 0): T {
  if (depth > 8) return value;
  if (typeof value === "string") {
    return (INLINE_IMAGE.test(value) ? "[inline image removed]" : value) as T;
  }
  if (Array.isArray(value)) return value.map((item) => stripInlineImages(item, depth + 1)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = stripInlineImages(child, depth + 1);
    }
    return out as T;
  }
  return value;
}

function shrinkPayload(value: unknown, maxString: number, depth: number): unknown {
  if (depth > 7) return undefined;
  if (typeof value === "string") {
    if (INLINE_IMAGE.test(value)) return "[inline image removed]";
    return value.length > maxString ? `${value.slice(0, maxString)}…` : value;
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, 25)
      .map((item) => shrinkPayload(item, maxString, depth + 1))
      .filter((item) => item !== undefined);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const cleaned = shrinkPayload(child, maxString, depth + 1);
      if (cleaned !== undefined) out[key] = cleaned;
    }
    return out;
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* Egress telemetry                                                    */
/* ------------------------------------------------------------------ */

/** A single read larger than this is suspicious and worth a warning. */
export const EGRESS_WARN_BYTES = 100 * 1024;

export interface EgressSample {
  endpoint: string;
  calls: number;
  totalBytes: number;
  maxBytes: number;
  warnings: number;
  lastAt: string;
}

const egressSamples = new Map<string, EgressSample>();

/**
 * Record the byte size of one read. Logs `[EGRESS_WARN]` above 100 KB and
 * keeps a small per-endpoint aggregate for Admin → System Health.
 */
export function recordEgressSample(endpoint: string, bytes: number): void {
  if (!endpoint || !Number.isFinite(bytes) || bytes < 0) return;
  const current = egressSamples.get(endpoint) ?? {
    endpoint,
    calls: 0,
    totalBytes: 0,
    maxBytes: 0,
    warnings: 0,
    lastAt: new Date().toISOString(),
  };
  current.calls += 1;
  current.totalBytes += bytes;
  current.maxBytes = Math.max(current.maxBytes, bytes);
  current.lastAt = new Date().toISOString();
  if (bytes > EGRESS_WARN_BYTES) {
    current.warnings += 1;
    console.warn("[EGRESS_WARN] oversized read", {
      endpoint,
      bytes,
      kb: Math.round(bytes / 1024),
    });
  }
  egressSamples.set(endpoint, current);
}

/** Heaviest endpoints first — the fastest way to spot a new leak. */
export function getEgressReport(limit = 10): {
  totalBytes: number;
  totalCalls: number;
  warnings: number;
  thresholdBytes: number;
  endpoints: EgressSample[];
} {
  const endpoints = Array.from(egressSamples.values()).sort((a, b) => b.totalBytes - a.totalBytes);
  return {
    totalBytes: endpoints.reduce((sum, e) => sum + e.totalBytes, 0),
    totalCalls: endpoints.reduce((sum, e) => sum + e.calls, 0),
    warnings: endpoints.reduce((sum, e) => sum + e.warnings, 0),
    thresholdBytes: EGRESS_WARN_BYTES,
    endpoints: endpoints.slice(0, limit),
  };
}

export function __resetEgressTelemetryForTests(): void {
  egressSamples.clear();
}

/**
 * A partial save is still a success: `ok` and the caller's shape stay intact,
 * and the dropped columns are added to the body plus a response header.
 */
export function partialSaveResponse(droppedColumns: string[]): {
  body: Record<string, unknown>;
  headers: Record<string, string>;
} {
  if (droppedColumns.length === 0) return { body: { ok: true }, headers: {} };
  return {
    body: { ok: true, droppedColumns: [...droppedColumns] },
    headers: { [DROPPED_COLUMNS_HEADER]: droppedColumns.join(",") },
  };
}

/* ------------------------------------------------------------------ */
/* Message write guard (server-side Gatekeeper/approval enforcement)   */
/* ------------------------------------------------------------------ */

export interface ExistingMessageRow {
  status?: string | null;
  subject?: string | null;
  body?: string | null;
  gatekeeper_status?: string | null;
  gmail_id?: string | null;
}

/**
 * Enforce, on every browser write to `messages`:
 * - a new row can never be created pre-approved/scheduled/sent;
 * - `approved`/`scheduled` requires an existing Gatekeeper `passed` verdict
 *   on the exact copy being approved (no simultaneous edit);
 * - editing subject/body invalidates approval + Gatekeeper pass and returns
 *   the email to Awaiting approval (unscheduling it);
 * - sent/sending copy is immutable from the browser;
 * - `sent` requires a real Gmail id.
 * Returns the values to write, or a refusal reason.
 */
export function guardMessageWrite(
  existing: ExistingMessageRow | null,
  values: DataRow,
): { values: DataRow; refusal: string | null } {
  const next: DataRow = { ...values };
  const wantedStatus = typeof next.status === "string" ? next.status : null;
  if (!existing) {
    const isSentReply = wantedStatus === "sent" && next.kind === "reply" && String(next.gmail_id ?? "").trim();
    if (wantedStatus && ["approved", "scheduled", "sending", "sent"].includes(wantedStatus) && !isSentReply) {
      return { values: next, refusal: "A new email cannot be created already approved, scheduled or sent. It must pass the Gatekeeper and be approved first." };
    }
    return { values: next, refusal: null };
  }
  const contentChanged =
    ("subject" in next && String(next.subject ?? "") !== String(existing.subject ?? "")) ||
    ("body" in next && String(next.body ?? "") !== String(existing.body ?? ""));
  if (contentChanged && (existing.status === "sent" || existing.status === "sending")) {
    return { values: next, refusal: "This email has already been sent (or is sending), so its copy cannot be edited." };
  }
  if (contentChanged) {
    // Any copy change voids the previous verdict and approval.
    next.gatekeeper_status = "pending";
    next.gatekeeper_verified_hash = null;
    next.approved_at = null;
    if (
      existing.status === "approved" || existing.status === "scheduled" ||
      wantedStatus === "approved" || wantedStatus === "scheduled" || wantedStatus === "sending"
    ) {
      next.status = "pending_approval";
      next.scheduled_for = null;
      next.schedule_timezone = null;
      next.schedule_reason = null;
      next.processing_started_at = null;
    }
    return { values: next, refusal: null };
  }
  if (wantedStatus === "approved" || wantedStatus === "scheduled") {
    if (existing.gatekeeper_status !== "passed") {
      const state = existing.gatekeeper_status ?? "not_checked";
      return {
        values: next,
        refusal: `This email cannot be ${wantedStatus} because its Gatekeeper status is "${state}", not "passed". Run the Gatekeeper first.`,
      };
    }
    if (existing.status === "sent" || existing.status === "sending") {
      return { values: next, refusal: "This email was already sent; it cannot be approved again." };
    }
  }
  if (wantedStatus === "sent") {
    const gmailId = String(next.gmail_id ?? existing.gmail_id ?? "").trim();
    if (!gmailId) {
      return { values: next, refusal: "An email can only be marked sent with a real Gmail message id." };
    }
    if (existing.gatekeeper_status !== "passed" && existing.status !== "sending") {
      return { values: next, refusal: "This email has not passed the Gatekeeper, so it cannot be marked sent." };
    }
  }
  return { values: next, refusal: null };
}
