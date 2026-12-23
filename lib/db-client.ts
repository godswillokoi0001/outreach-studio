"use client";

import { getAccessToken } from "./auth";
import { batchFailureError, planBatchCommits, type BatchOperation } from "./batch-plan";
import type { OwnerAggregates } from "./owner-aggregates";
import {
  isRequestTimeout,
  requestDeadline,
  requestTimeoutError,
} from "./request-timeout";

/**
 * The app's data access layer, backed by Supabase through the authenticated
 * `/api/data` route.
 *
 * Every read and write is owner-scoped on the server from the verified session;
 * nothing here sends an owner id the browser could forge.
 */

export const db = { name: "supabase" } as const;

export enum OperationType {
  CREATE = "create",
  UPDATE = "update",
  DELETE = "delete",
  LIST = "list",
  GET = "get",
  WRITE = "write",
}

export interface DataErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: { userId?: string | null; email?: string | null };
}

export function handleDataError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): never {
  const errInfo: DataErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path,
    authInfo: {},
  };
  console.error("Data layer error:", JSON.stringify(errInfo));
  throw new Error(errInfo.error);
}

/** A timestamp value kept for callers that build dates explicitly. */
export class Timestamp {
  private readonly ms: number;
  constructor(ms: number) {
    this.ms = ms;
  }
  toDate(): Date {
    return new Date(this.ms);
  }
  static now(): Timestamp {
    return new Timestamp(Date.now());
  }
  static fromDate(date: Date): Timestamp {
    return new Timestamp(date.getTime());
  }
}

const SERVER_TIMESTAMP = "__server_timestamp__";

/** Marker resolved to the current time when the write is sent. */
export function serverTimestamp(): unknown {
  return { [SERVER_TIMESTAMP]: true };
}

export interface DocumentReference {
  readonly kind: "doc";
  readonly table: string;
  readonly id: string;
  readonly path: string;
}

export interface CollectionReference {
  readonly kind: "collection";
  readonly table: string;
  readonly path: string;
}

export interface QueryConstraint {
  readonly kind: "where";
}

export interface DocumentSnapshot {
  readonly id: string;
  readonly ref: DocumentReference;
  exists(): boolean;
  data(): Record<string, unknown>;
}

export interface QuerySnapshot {
  readonly docs: DocumentSnapshot[];
  readonly empty: boolean;
}

const TABLE_BY_COLLECTION: Record<string, string> = {
  campaigns: "campaigns",
  leads: "leads",
  messages: "messages",
  replies: "replies",
  suppressions: "suppressions",
  sendLogs: "send_logs",
  auditLogs: "audit_logs",
  leadEvents: "lead_events",
  knowledge: "knowledge",
  knowledgeSources: "knowledge_sources",
  tracking: "email_opens",
  operatorMemory: "operator_conversations",
};

function tableForCollection(name: string): string {
  const table = TABLE_BY_COLLECTION[name];
  if (!table) throw new Error(`Unknown data collection: ${name}`);
  return table;
}

/** `users/{uid}/leads/{id}` and `tracking` both resolve to a table. */
function resolvePath(rawPath: string): { table: string; id?: string } {
  const parts = rawPath.split("/").filter(Boolean);
  const scoped = parts[0] === "users" ? parts.slice(2) : parts;
  if (scoped.length === 0) throw new Error(`Unsupported data path: ${rawPath}`);
  return { table: tableForCollection(scoped[0]), id: scoped[1] };
}

const TO_SNAKE: Record<string, string> = {
  ownerId: "owner_id",
  createdAt: "created_at",
  updatedAt: "updated_at",
};

const TO_CAMEL: Record<string, string> = {
  owner_id: "ownerId",
  created_at: "createdAt",
  updated_at: "updatedAt",
};

function encodeValues(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    const column = TO_SNAKE[key] ?? key;
    if (value && typeof value === "object" && SERVER_TIMESTAMP in (value as Record<string, unknown>)) {
      out[column] = new Date().toISOString();
    } else if (value instanceof Timestamp) {
      out[column] = value.toDate().toISOString();
    } else {
      out[column] = value;
    }
  }
  return out;
}

function decodeRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    out[TO_CAMEL[key] ?? key] = value;
  }
  return out;
}

/** Provider and database errors arrive as objects; never render "[object Object]". */
function describeApiError(parsed: unknown): string | null {
  if (!parsed || typeof parsed !== "object" || !("error" in parsed)) return null;
  const value = (parsed as { error: unknown }).error;
  if (typeof value === "string") return value.trim() && value.trim() !== "[object Object]" ? value.trim() : null;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["message", "error_description", "details", "hint", "reason"]) {
      const nested = record[key];
      if (typeof nested === "string" && nested.trim()) return nested.trim();
    }
    try {
      return JSON.stringify(value);
    } catch {
      return null;
    }
  }
  return null;
}

/** Last ETag + body per GET path, for conditional (304) re-reads. */
const etagCache = new Map<string, { etag: string; parsed: unknown }>();

export function rowsFromDataResponse(data: unknown): Record<string, unknown>[] {
  if (!data || typeof data !== "object") return [];
  const rows = (data as { rows?: unknown }).rows;
  return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
}

async function api<T>(
  path: string,
  init?: RequestInit & { timeoutMs?: number | null },
  retriedUnconditional = false,
): Promise<T> {
  const token = await getAccessToken();
  if (!token) throw new Error("Sign in with Google to continue.");

  const { timeoutMs: explicitTimeout, signal: callerSignal, ...requestInit } = init ?? {};
  // Same default deadline as lib/client.ts: a hung /api/data read must
  // surface as an error, never as a screen that loads forever.
  const { signal, deadline, timeoutMs } = requestDeadline(
    path,
    explicitTimeout,
    callerSignal ?? undefined,
  );
  const isGet = !requestInit.method || requestInit.method === "GET";
  const conditional = isGet && !retriedUnconditional ? etagCache.get(path) : undefined;
  let res: Response;
  try {
    res = await fetch(path, {
      ...requestInit,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...(conditional ? { "If-None-Match": conditional.etag } : {}),
        Authorization: `Bearer ${token}`,
        ...(requestInit.headers ?? {}),
      },
      cache: "no-store",
      credentials: "same-origin",
      signal,
    });
  } catch (err) {
    if (isRequestTimeout(deadline, callerSignal ?? undefined)) {
      throw requestTimeoutError(path, timeoutMs);
    }
    throw err;
  }

  if (res.status === 304 && conditional) return conditional.parsed as T;
  const text = await res.text().catch(() => "");
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (isGet && res.ok && (parsed === null || typeof parsed !== "object")) {
    // A 200 with an empty/non-JSON body (truncated list response, stale
    // conditional cache) used to flow through as `null` and crash every
    // list screen with "Cannot read properties of null (reading 'rows')".
    // Never cache it; retry once without If-None-Match, then fail readably.
    etagCache.delete(path);
    if (!retriedUnconditional) return api<T>(path, init, true);
    throw new Error("The workspace returned an empty response. Please retry in a moment.");
  }
  if (isGet && res.ok) {
    const etag = res.headers.get("etag");
    if (etag) etagCache.set(path, { etag, parsed });
  }
  if (!isGet) {
    // A write invalidates conditional reads for its table.
    const table = new URLSearchParams(path.split("?")[1] ?? "").get("table");
    if (table) {
      for (const key of Array.from(etagCache.keys())) {
        if (key.includes(`table=${table}`)) etagCache.delete(key);
      }
    }
  }

  if (!res.ok) {
    // The status travels with the error so callers can tell a payload the server
    // will always reject (400/403) from a transient failure worth retrying.
    const failure = new Error(describeApiError(parsed) ?? `Request failed (HTTP ${res.status}).`) as Error & {
      status?: number;
    };
    failure.status = res.status;
    throw failure;
  }
  return parsed as T;
}

/**
 * Short-lived client cache.
 *
 * Every screen used to re-read its whole table on each visit, which made
 * navigation slow and burned Supabase disk IO. Reads are now cached per
 * table + column set, concurrent identical reads share one request, and any
 * write drops the cache for that table so the next read is fresh.
 */
export interface ReadOptions {
  /** Return only these columns. */
  columns?: readonly string[];
  /** Server-side ordering, e.g. "created_at.desc". */
  order?: string;
  /** Maximum rows to return (server caps this; lists page with `offset`). */
  limit?: number;
  /** Rows to skip for the next page of a list read. */
  offset?: number;
  /** Skip the cache (pollers use this so they always see new rows). */
  force?: boolean;
  /** How often an `onSnapshot` listener re-reads, in milliseconds. */
  pollMs?: number;
  /** Exclude internal system/prefix categories on `knowledge` list reads at SQL level. */
  excludeCategoryPrefixes?: readonly string[];
  /** Explicitly include internal system rows (e.g. account deletion cleanup). */
  includeInternal?: boolean;
  /** Deadline override; defaults to 20s like every other authed request. */
  timeoutMs?: number | null;
  /**
   * Page through the whole table (1,000-row pages, stable order) instead of
   * silently truncating at the first page. For loaders whose counts must
   * agree with the server badges (leads/messages/replies/opens).
   */
  paginateAll?: boolean;
}

interface CacheEntry {
  rows: Record<string, unknown>[];
  at: number;
}

// Long enough that moving between screens never re-reads a table, short enough
// that server-side changes (a send, a sync) show up without a manual reload.
// Every write in this tab clears the affected table immediately.
const CACHE_TTL_MS = 5 * 60_000;
const rowCache = new Map<string, CacheEntry>();
const pendingReads = new Map<string, Promise<Record<string, unknown>[]>>();

function cacheKey(table: string, path: string, options?: ReadOptions): string {
  // The owner is part of the key: two accounts in the same browser must never
  // see each other's cached rows.
  const owner = path.startsWith("users/") ? path.split("/")[1] ?? "" : "shared";
  const filterFlag = options?.includeInternal
    ? "all"
    : options?.excludeCategoryPrefixes?.length
      ? options.excludeCategoryPrefixes.join(",")
      : "default";
  return `${owner}|${table}|${options?.columns?.join(",") ?? "*"}|${options?.order ?? ""}|${options?.limit ?? ""}|${options?.offset ?? ""}|${filterFlag}|${options?.paginateAll ? "all" : "page"}`;
}

/** Drops cached rows for a table (all column variants). */
export function invalidateDataCache(table?: string): void {
  if (!table) {
    rowCache.clear();
    pendingReads.clear();
    return;
  }
  for (const key of Array.from(rowCache.keys())) {
    if (key.split("|")[1] === table) rowCache.delete(key);
  }
  for (const key of Array.from(pendingReads.keys())) {
    if (key.split("|")[1] === table) pendingReads.delete(key);
  }
}

if (typeof window !== "undefined") {
  // The runners announce real writes; drop the cache so pages do not show
  // the state from before the sync or send.
  window.addEventListener("os:data-refreshed", () => { for (const t of ["messages","replies","leads","email_opens"]) invalidateDataCache(t); });
}

function snapshotFromRows(ref: CollectionReference, rows: Record<string, unknown>[]): QuerySnapshot {
  const docs = rows.map((row) => {
    const id = String(row.id ?? "");
    return {
      id,
      ref: { kind: "doc" as const, table: ref.table, id, path: `${ref.path}/${id}` },
      exists: () => true,
      data: () => decodeRow(row),
    };
  });
  return { docs, empty: docs.length === 0 };
}

async function readRowsPage(
  table: string,
  options: ReadOptions | undefined,
  limit: number,
  offset: number,
): Promise<{ rows: Record<string, unknown>[]; total: number | null; hasMore: boolean }> {
  const params = new URLSearchParams({ table });
  if (options?.columns?.length) params.set("columns", options.columns.join(","));
  const order = options?.order ?? (options?.paginateAll ? "id.asc" : undefined);
  if (order) params.set("order", order);
  if (limit > 0) params.set("limit", String(limit));
  if (offset > 0) params.set("offset", String(offset));
  if (options?.excludeCategoryPrefixes?.length) {
    params.set("exclude_category_prefix", options.excludeCategoryPrefixes.join(","));
  }
  if (options?.includeInternal) params.set("include_internal", "1");
  const data = await api<{
    rows?: Record<string, unknown>[];
    total?: number | null;
    hasMore?: boolean;
  }>(`/api/data?${params.toString()}`, { timeoutMs: options?.timeoutMs });
  const rows = rowsFromDataResponse(data);
  return {
    rows,
    total: typeof data.total === "number" ? data.total : null,
    hasMore: data.hasMore ?? rows.length === limit,
  };
}

const MAX_PAGINATED_ROWS = 50_000;

async function readRows(table: string, options?: ReadOptions): Promise<Record<string, unknown>[]> {
  if (!options?.paginateAll) {
    const page = await readRowsPage(table, options, options?.limit ?? 0, options?.offset ?? 0);
    return page.rows;
  }
  const pageSize = Math.min(1000, Math.max(1, options.limit ?? 1000));
  const rows: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (let offset = options.offset ?? 0; ; offset += pageSize) {
    const page = await readRowsPage(table, options, pageSize, offset);
    for (const row of page.rows) {
      const id = String(row.id ?? "");
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      rows.push(row);
    }
    if (page.rows.length < pageSize || !page.hasMore) return rows;
    if (page.total !== null && rows.length >= page.total) return rows;
    if (rows.length >= MAX_PAGINATED_ROWS) {
      throw new Error(
        `Refusing to show a truncated ${table} list: more than ${MAX_PAGINATED_ROWS} rows. ` +
          "Use the server aggregates for counts at this size.",
      );
    }
  }
}

/** Exact headline counts from the server (HEAD counts, no rows transferred). */
export async function fetchOwnerAggregates(): Promise<OwnerAggregates | null> {
  try {
    const data = await api<{ aggregates?: OwnerAggregates }>("/api/data?aggregates=1");
    return data?.aggregates ?? null;
  } catch {
    return null;
  }
}

export function collection(_database: unknown, path: string): CollectionReference {
  const { table } = resolvePath(path);
  return { kind: "collection", table, path };
}

export function doc(_database: unknown, ...segments: string[]): DocumentReference {
  const path = segments.join("/");
  const { table, id } = resolvePath(path);
  if (!id) throw new Error(`A document id is required for ${path}`);
  return { kind: "doc", table, id, path };
}

export function where(field: string, op: string, value: unknown): QueryConstraint {
  void field;
  void op;
  void value;
  return { kind: "where" };
}

export function query(ref: CollectionReference, ...constraints: QueryConstraint[]): CollectionReference {
  void constraints;
  return ref;
}

export async function getDocs(ref: CollectionReference, options?: ReadOptions): Promise<QuerySnapshot> {
  const key = cacheKey(ref.table, ref.path, options);
  const cached = rowCache.get(key);
  if (!options?.force && cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return snapshotFromRows(ref, cached.rows);
  }

  const pending = pendingReads.get(key);
  if (pending) return snapshotFromRows(ref, await pending);

  const request = readRows(ref.table, options)
    .then((rows) => {
      rowCache.set(key, { rows, at: Date.now() });
      return rows;
    })
    .finally(() => pendingReads.delete(key));

  pendingReads.set(key, request);
  return snapshotFromRows(ref, await request);
}

/**
 * A badge count without downloading rows: one HEAD request returns `count`.
 * Navbars and tab badges use this instead of reading a table and calling
 * `.length`, which transferred every row just to render a number.
 */
export async function countDocs(
  ref: CollectionReference,
  options?: { status?: string; kind?: string; handled?: boolean },
): Promise<number> {
  const params = new URLSearchParams({ table: ref.table, count: "1" });
  if (options?.status) params.set("status", options.status);
  if (options?.kind) params.set("kind", options.kind);
  if (options?.handled !== undefined) params.set("handled", options.handled ? "1" : "0");
  try {
    const data = await api<{ count?: number }>(`/api/data?${params.toString()}`);
    return typeof data?.count === "number" ? data.count : 0;
  } catch {
    return 0;
  }
}

export async function getDoc(ref: DocumentReference): Promise<DocumentSnapshot> {
  const key = `${cacheKey(ref.table, ref.path)}|id=${ref.id}`;
  const cached = rowCache.get(key);
  let row: Record<string, unknown> | null;
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    row = cached.rows[0] ?? null;
  } else {
    const data = await api<{ row?: Record<string, unknown> | null }>(
      `/api/data?table=${encodeURIComponent(ref.table)}&id=${encodeURIComponent(ref.id)}`,
    );
    row = data?.row ?? null;
    rowCache.set(key, { rows: row ? [row] : [], at: Date.now() });
  }
  return {
    id: ref.id,
    ref,
    exists: () => row !== null,
    data: () => (row ? decodeRow(row) : {}),
  };
}

export async function setDoc(ref: DocumentReference, values: Record<string, unknown>): Promise<void> {
  await api(`/api/data?table=${encodeURIComponent(ref.table)}`, {
    method: "POST",
    body: JSON.stringify({ id: ref.id, values: encodeValues(values) }),
  });
  invalidateDataCache(ref.table);
}

export async function updateDoc(ref: DocumentReference, values: Record<string, unknown>): Promise<void> {
  await api(
    `/api/data?table=${encodeURIComponent(ref.table)}&id=${encodeURIComponent(ref.id)}`,
    {
      method: "PATCH",
      body: JSON.stringify({ values: encodeValues(values) }),
    },
  );
  invalidateDataCache(ref.table);
}

export async function deleteDoc(ref: DocumentReference): Promise<void> {
  await api(
    `/api/data?table=${encodeURIComponent(ref.table)}&id=${encodeURIComponent(ref.id)}`,
    { method: "DELETE" },
  );
  invalidateDataCache(ref.table);
}

export interface WriteBatch {
  set(ref: DocumentReference, values: Record<string, unknown>): void;
  update(ref: DocumentReference, values: Record<string, unknown>): void;
  delete(ref: DocumentReference): void;
  commit(): Promise<void>;
}

export interface BatchOp {
  type: "upsert" | "delete";
  id: string;
  values: Record<string, unknown>;
}

/** Group batch ops by table, preserving first-seen table order. */
export function groupBatchOps(
  entries: readonly { table: string; op: BatchOp }[],
): [string, BatchOp[]][] {
  const byTable = new Map<string, BatchOp[]>();
  for (const { table, op } of entries) {
    const list = byTable.get(table) ?? [];
    list.push(op);
    byTable.set(table, list);
  }
  return [...byTable.entries()];
}

export function writeBatch(_database: unknown): WriteBatch {
  void _database;
  const ops: BatchOperation[] = [];

  return {
    set(ref, values) {
      ops.push({ type: "upsert", table: ref.table, id: ref.id, values: encodeValues(values) });
    },
    update(ref, values) {
      ops.push({ type: "upsert", table: ref.table, id: ref.id, values: encodeValues(values) });
    },
    delete(ref) {
      ops.push({ type: "delete", table: ref.table, id: ref.id, values: {} });
    },
    async commit() {
      if (ops.length === 0) return;
      // A batch may span tables (deleting a prospect touches messages,
      // replies, lead events and the lead). The endpoint applies one table
      // per request, so commit ordered same-table runs in queue order:
      // children queued before their parent are still removed first.
      const commits = planBatchCommits(ops);
      const touched = new Set<string>();
      let applied = 0;
      try {
        for (const commit of commits) {
          touched.add(commit.table);
          await api(`/api/data?table=${encodeURIComponent(commit.table)}`, {
            method: "POST",
            body: JSON.stringify({ ops: commit.ops }),
          });
          applied += commit.ops.length;
        }
      } catch (err) {
        throw batchFailureError(applied, ops.length, err);
      } finally {
        // Even a partly applied batch changed rows; never serve the cache
        // from before it.
        for (const table of touched) invalidateDataCache(table);
      }
    },
  };
}

/**
 * Supabase keeps no client subscriptions here, so these collections are polled.
 *
 * The interval is deliberately calm: every tick is a real table read on
 * Supabase, and four of them every 15 seconds (one per sidebar badge) was the
 * largest source of disk IO. Polling is now once a minute, skipped while the
 * tab is in the background, and only re-reads what the caller asked for.
 */
const POLL_INTERVAL_MS = 120_000; // egress emergency: was 60s

export function onSnapshot(
  ref: CollectionReference,
  next: (snapshot: QuerySnapshot) => void,
  error?: (err: Error) => void,
  options?: ReadOptions,
): () => void {
  let active = true;
  let lastHash = "";
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const baseMs = options?.pollMs ?? POLL_INTERVAL_MS;
  const schedule = () => {
    if (!active) return;
    const delay = Math.min(baseMs * 2 ** Math.min(failures, 4), 15 * 60_000);
    timer = setTimeout(() => void tick(), delay);
  };
  const tick = async () => {
    if (!active) return;
    if (typeof document !== "undefined" && document.hidden) { schedule(); return; }
    try {
      const snapshot = await getDocs(ref, { ...options, force: true });
      failures = 0;
      // No refetch consequence when unchanged: skip downstream re-renders/reloads.
      const hash = snapshot.docs.map((d) => `${d.id}:${String(d.data().updatedAt ?? d.data().updated_at ?? "")}`).join("|");
      if (active && hash !== lastHash) { lastHash = hash; next(snapshot); }
    } catch (err) {
      failures += 1;
      if (active) error?.(err instanceof Error ? err : new Error(String(err)));
    } finally { schedule(); }
  };

  void tick();
  // Rapid tab switching must not turn into a burst of table reads: a resume
  // read only happens when the last one is at least 5s old.
  let lastTickAt = Date.now();
  const onVisible = () => {
    if (document.hidden) return;
    if (Date.now() - lastTickAt < 5_000) return;
    lastTickAt = Date.now();
    void tick();
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);

  return () => {
    active = false;
    if (timer) clearTimeout(timer);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
  };
}
