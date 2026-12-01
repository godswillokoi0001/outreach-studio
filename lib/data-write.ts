/**
 * Pure rules for the owner-scoped data route.
 *
 * Keeping the table allowlist and the row scrubbing here (instead of inside
 * `app/api/data/route.ts`) means the write path can be tested directly — the
 * `operator_conversations` 400 regression started here, in a payload the route
 * forwarded to Postgres without checking.
 */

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
    "source", "source_ref", "sheet_row", "status", "score", "priority",
    "score_reason", "research", "research_at", "research_ok", "manual_research",
    "last_contacted_at", "created_at", "updated_at",
  ],
  messages: [
    "id", "owner_id", "lead_id", "campaign_id", "step", "kind", "subject", "body",
    "angle", "rationale", "service", "status", "gmail_id", "thread_id",
    "rfc_message_id", "sent_at", "error", "approved_at", "scheduled_for",
    "schedule_timezone", "schedule_reason", "processing_started_at", "send_attempts",
    "last_send_error", "created_at", "updated_at",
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

const TIMESTAMP_COLUMNS = new Set([
  "created_at", "updated_at", "approved_at", "scheduled_for", "processing_started_at", "sent_at", "research_at",
  "last_contacted_at", "received_at", "opened_at", "at", "started_at", "ended_at",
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
  const out: DataRow = {};

  for (const [key, value] of Object.entries(raw as DataRow)) {
    if (key === "id" || key === "owner_id") continue;
    if (!allowed.has(key) || value === undefined) continue;
    if (typeof value === "string" && value.trim() === "" && TIMESTAMP_COLUMNS.has(key)) {
      out[key] = null;
      continue;
    }
    out[key] = value;
  }
  return out;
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
