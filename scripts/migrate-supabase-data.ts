#!/usr/bin/env node
/**
 * One-time, idempotent data migration: OLD Supabase project -> NEW Supabase project.
 *
 * Safety contract:
 *   - The OLD project is read-only here: only `select`, exact counts and
 *     `auth.admin.listUsers()` are ever called against it.
 *   - Rows are copied whole, so `id`, `owner_id`, `lead_id`, `campaign_id` and
 *     `created_at` stay byte-identical.
 *   - Writes are batched upserts on each table's primary key (200 rows), so a
 *     re-run updates the same rows instead of duplicating them.
 *   - A table missing in either project is reported and skipped, never fatal.
 *   - A column that exists in the source but not in the target schema is
 *     stripped and the same batch is retried, so deploy lag cannot block data.
 *
 * Credentials come from CLI flags, the process environment, or `.env.migration`
 * (git-ignored). Nothing is hardcoded.
 *
 * Usage:
 *   npx --yes tsx scripts/migrate-supabase-data.ts
 *   npx --yes tsx scripts/migrate-supabase-data.ts --env-file .env.migration
 *   npx --yes tsx scripts/migrate-supabase-data.ts --old-url ... --old-key ... --new-url ... --new-key ...
 *   npx --yes tsx scripts/migrate-supabase-data.ts --env-file .env.migration --reset-admin-2fa
 *
 * `.env.migration` format (service-role keys, never committed):
 *   OLD_SUPABASE_URL=https://<old-ref>.supabase.co
 *   OLD_SUPABASE_SERVICE_ROLE_KEY=<old service_role key>
 *   NEW_SUPABASE_URL=https://<new-ref>.supabase.co
 *   NEW_SUPABASE_SERVICE_ROLE_KEY=<new service_role key>
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createClient,
  type AdminUserAttributes,
  type SupabaseClient,
  type User,
} from "@supabase/supabase-js";

/* ------------------------------------------------------------------ */
/* Configuration                                                       */
/* ------------------------------------------------------------------ */

const BATCH_SIZE = 200;
const READ_PAGE_SIZE = 500;
const DEFAULT_ENV_FILE = ".env.migration";
const SCHEMA_RETRY_LIMIT = 20;

type Row = Record<string, unknown>;

interface TableSpec {
  table: string;
  /** Primary key used for `onConflict`. Identity columns are never dropped. */
  pk: string;
}

/**
 * Application tables in dependency order (parents first). Primary keys come
 * from `supabase/migrations/` (`20251125000000_full_app_schema.sql`,
 * `20251129000000_global_knowledge_and_profiles.sql`,
 * `20251130000000_tenant_isolation_and_platform_jobs.sql`,
 * `20261128000000_search_cache_quotas_and_runs.sql`,
 * `20261129000000_email_review_rewrites.sql`,
 * `20261201000000_password_avatar_sessions_admin_ops.sql`,
 * `20261209000000_autopilot_missions.sql`); `lib/data-write.ts` confirms which
 * of these are owner-scoped browser data.
 */
const TABLES: readonly TableSpec[] = [
  { table: "admin_accounts", pk: "id" },
  { table: "user_auth_profiles", pk: "owner_id" },
  { table: "settings", pk: "id" },
  { table: "campaigns", pk: "id" },
  { table: "leads", pk: "id" },
  { table: "messages", pk: "id" },
  { table: "scheduled_followups", pk: "id" },
  { table: "replies", pk: "id" },
  { table: "knowledge", pk: "id" },
  { table: "global_knowledge_modules", pk: "id" },
  { table: "suppressions", pk: "id" },
  { table: "account_links", pk: "email" },
  { table: "google_connections", pk: "owner_id" },
  { table: "admin_ai_settings", pk: "id" },
  { table: "admin_ai_providers", pk: "id" },
  { table: "admin_ai_keys", pk: "id" },
  { table: "user_ai_settings", pk: "owner_id" },
  { table: "user_ai_keys", pk: "id" },
  { table: "search_provider_quotas", pk: "provider" },
  { table: "search_enrichment_cache", pk: "cache_key" },
  { table: "ai_execution_logs", pk: "id" },
  { table: "autopilot_missions", pk: "id" },
  { table: "operator_conversations", pk: "id" },
  // Owner profiles + knowledge sources.
  { table: "user_business_profiles", pk: "owner_id" },
  { table: "knowledge_sources", pk: "id" },
  { table: "email_rewrite_workspaces", pk: "owner_id" },
  { table: "background_jobs", pk: "id" },
  // Child of autopilot_missions (copied above).
  { table: "autopilot_mission_items", pk: "id" },
  { table: "growth_execute_runs", pk: "id" },
  // Activity/audit rows depend on leads, messages and campaigns above.
  { table: "send_logs", pk: "id" },
  { table: "email_opens", pk: "id" },
  { table: "lead_events", pk: "id" },
  { table: "audit_logs", pk: "id" },
  { table: "admin_notifications", pk: "id" },
  { table: "admin_chat_conversations", pk: "id" },
];

interface CliOptions {
  envFile: string;
  oldUrl?: string;
  oldKey?: string;
  newUrl?: string;
  newKey?: string;
  resetAdmin2fa: boolean;
  skipAuth: boolean;
  help: boolean;
}

type TableStatus = "ok" | "extra" | "mismatch" | "skipped" | "error";

interface TableReport {
  table: string;
  pk: string;
  oldCount: number | null;
  newCount: number | null;
  copied: number;
  droppedColumns: string[];
  status: TableStatus;
  note?: string;
}

interface AuthReport {
  oldUsers: number;
  newUsersBefore: number;
  created: number;
  existing: number;
  skippedNoEmail: number;
  banned: string[];
  failed: { email: string; reason: string }[];
}

/* ------------------------------------------------------------------ */
/* CLI + credentials                                                   */
/* ------------------------------------------------------------------ */

function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    envFile: DEFAULT_ENV_FILE,
    resetAdmin2fa: false,
    skipAuth: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    const [flag, inlineValue] = arg.split("=", 2);
    const nextValue = (): string | undefined => {
      if (inlineValue !== undefined) return inlineValue;
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) return undefined;
      index += 1;
      return value;
    };

    switch (flag) {
      case "--env-file":
        options.envFile = nextValue() ?? options.envFile;
        break;
      case "--old-url":
        options.oldUrl = nextValue();
        break;
      case "--old-key":
        options.oldKey = nextValue();
        break;
      case "--new-url":
        options.newUrl = nextValue();
        break;
      case "--new-key":
        options.newKey = nextValue();
        break;
      case "--reset-admin-2fa":
        options.resetAdmin2fa = true;
        break;
      case "--skip-auth":
        options.skipAuth = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}. Run with --help for usage.`);
    }
  }

  return options;
}

function printHelp(): void {
  console.log(
    [
      "One-time Supabase -> Supabase data migration (idempotent, old project read-only).",
      "",
      "Usage:",
      "  npx --yes tsx scripts/migrate-supabase-data.ts [options]",
      "",
      "Options:",
      `  --env-file <path>   Credentials file (default: ${DEFAULT_ENV_FILE})`,
      "  --old-url <url>     Old project URL (overrides the env file)",
      "  --old-key <key>     Old service_role key",
      "  --new-url <url>     New project URL",
      "  --new-key <key>     New service_role key",
      "  --reset-admin-2fa   Clear stale TOTP/2FA + lock flags on admin_accounts in the NEW project",
      "  --skip-auth         Do not recreate auth users (data tables only)",
      "  --help              Show this help",
      "",
      `${DEFAULT_ENV_FILE} format:`,
      "  OLD_SUPABASE_URL=https://<old-ref>.supabase.co",
      "  OLD_SUPABASE_SERVICE_ROLE_KEY=<old service_role key>",
      "  NEW_SUPABASE_URL=https://<new-ref>.supabase.co",
      "  NEW_SUPABASE_SERVICE_ROLE_KEY=<new service_role key>",
    ].join("\n"),
  );
}

function loadEnvFile(path: string): Record<string, string> {
  const absolute = resolve(path);
  if (!existsSync(absolute)) return {};
  const values: Record<string, string> = {};
  for (const rawLine of readFileSync(absolute, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

function pickSetting(name: string, flagValue: string | undefined, fileValues: Record<string, string>): string {
  return (flagValue ?? process.env[name] ?? fileValues[name] ?? "").trim();
}

function createServiceClient(url: string, key: string): SupabaseClient {
  return createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/* ------------------------------------------------------------------ */
/* Target schema + error parsing                                       */
/* ------------------------------------------------------------------ */

interface OpenApiSpec {
  definitions?: Record<string, { properties?: Record<string, unknown> }>;
}

/**
 * Target column allowlist from the project's own PostgREST OpenAPI document.
 * Best effort only: when unavailable, the upsert loop strips offending
 * columns from the server's error message instead.
 */
async function loadTargetSchema(url: string, key: string): Promise<Map<string, Set<string>> | null> {
  try {
    const response = await fetch(`${url.replace(/\/+$/, "")}/rest/v1/`, {
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        Accept: "application/openapi+json",
      },
    });
    if (!response.ok) {
      console.warn(`⚠ Target schema unavailable (HTTP ${response.status}); using error-driven column stripping.`);
      return null;
    }
    const spec = (await response.json()) as OpenApiSpec;
    const schema = new Map<string, Set<string>>();
    for (const [name, definition] of Object.entries(spec.definitions ?? {})) {
      if (definition?.properties) {
        schema.set(name.replace(/^public\./, ""), new Set(Object.keys(definition.properties)));
      }
    }
    return schema;
  } catch (error) {
    console.warn(`⚠ Target schema unavailable (${errorMessage(error)}); using error-driven column stripping.`);
    return null;
  }
}

/** True when PostgREST/Postgres says the table itself is missing. */
function isMissingTableError(error: { code?: string | null; message?: string | null; details?: string | null }): boolean {
  const code = String(error.code ?? "");
  const text = `${error.message ?? ""} ${error.details ?? ""}`;
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    /could not find the table|relation .* does not exist|no such table/i.test(text)
  );
}

/**
 * PostgREST names the column it could not find. Identity columns are never
 * dropped: a target missing `id`/`owner_id`/the primary key is a real problem.
 */
function unsupportedColumnFromError(message: string | null | undefined, pk: string): string | null {
  if (!message) return null;
  const quoted = message.match(/find the '([a-z0-9_]+)' column/i);
  const plain = message.match(/column "?([a-z0-9_]+)"? (?:of relation .* )?does not exist/i);
  const column = quoted?.[1] ?? plain?.[1] ?? null;
  if (!column) return null;
  if (column === "id" || column === "owner_id" || column === pk) return null;
  return column;
}

/* ------------------------------------------------------------------ */
/* Counts                                                              */
/* ------------------------------------------------------------------ */

type CountResult =
  | { ok: true; count: number }
  | { ok: false; missing: boolean; message: string };

async function countRows(client: SupabaseClient, spec: TableSpec): Promise<CountResult> {
  const { count, error } = await client
    .from(spec.table)
    .select(spec.pk, { count: "exact", head: true });
  if (error) return { ok: false, missing: isMissingTableError(error), message: error.message };
  return { ok: true, count: count ?? 0 };
}

/* ------------------------------------------------------------------ */
/* Table copy                                                          */
/* ------------------------------------------------------------------ */

/** Keep only target columns; identity columns are always kept. */
function prepareRow(
  row: Row,
  targetColumns: Set<string> | null,
  spec: TableSpec,
  dropped: Set<string>,
): Row {
  if (!targetColumns) return { ...row };
  const out: Row = {};
  for (const [key, value] of Object.entries(row)) {
    if (targetColumns.has(key) || key === spec.pk) {
      out[key] = value;
    } else {
      dropped.add(key);
    }
  }
  return out;
}

async function upsertBatch(
  client: SupabaseClient,
  spec: TableSpec,
  rows: Row[],
): Promise<{ error: string | null; dropped: string[] }> {
  let current = rows;
  const dropped: string[] = [];

  for (let attempt = 0; attempt <= SCHEMA_RETRY_LIMIT; attempt += 1) {
    const { error } = await client.from(spec.table).upsert(current, { onConflict: spec.pk });
    if (!error) return { error: null, dropped };

    const column = unsupportedColumnFromError(error.message, spec.pk);
    if (!column || !current.some((row) => column in row)) {
      return { error: error.message, dropped };
    }

    current = current.map((row) => {
      const copy = { ...row };
      delete copy[column];
      return copy;
    });
    dropped.push(column);
    console.warn(`  ⚠ ${spec.table}: target is missing "${column}" — stripped it and retrying the batch.`);
  }

  return { error: `gave up after ${SCHEMA_RETRY_LIMIT} unknown-column retries`, dropped };
}

async function migrateTable(
  oldClient: SupabaseClient,
  newClient: SupabaseClient,
  spec: TableSpec,
  targetSchema: Map<string, Set<string>> | null,
): Promise<TableReport> {
  const report: TableReport = {
    table: spec.table,
    pk: spec.pk,
    oldCount: null,
    newCount: null,
    copied: 0,
    droppedColumns: [],
    status: "ok",
  };

  const oldCount = await countRows(oldClient, spec);
  if (!oldCount.ok) {
    report.status = "skipped";
    report.note = oldCount.missing
      ? "not present in source (skipped)"
      : `source count failed: ${oldCount.message}`;
    console.warn(
      oldCount.missing
        ? `⚠ ${spec.table}: does not exist in the OLD project — skipped.`
        : `✗ ${spec.table}: could not count source rows — ${oldCount.message}`,
    );
    report.status = oldCount.missing ? "skipped" : "error";
    return report;
  }
  report.oldCount = oldCount.count;

  const newCountBefore = await countRows(newClient, spec);
  if (!newCountBefore.ok) {
    report.status = "skipped";
    report.note = newCountBefore.missing
      ? "not present in target (skipped)"
      : `target count failed: ${newCountBefore.message}`;
    console.warn(
      newCountBefore.missing
        ? `⚠ ${spec.table}: does not exist in the NEW project (run the migrations first) — skipped.`
        : `✗ ${spec.table}: could not count target rows — ${newCountBefore.message}`,
    );
    if (!newCountBefore.missing) report.status = "error";
    return report;
  }

  const targetColumns = targetSchema?.get(spec.table) ?? null;
  if (targetSchema && !targetColumns) {
    report.status = "skipped";
    report.note = "not in target schema cache (skipped)";
    console.warn(`⚠ ${spec.table}: not exposed by the NEW project schema cache — skipped.`);
    return report;
  }

  const dropped = new Set<string>();
  let read = 0;

  for (let offset = 0; ; offset += READ_PAGE_SIZE) {
    const { data, error } = await oldClient
      .from(spec.table)
      .select("*")
      .order(spec.pk, { ascending: true })
      .range(offset, offset + READ_PAGE_SIZE - 1);

    if (error) {
      report.status = "error";
      report.note = `source read failed: ${error.message}`;
      console.error(`✗ ${spec.table}: source read failed at offset ${offset} — ${error.message}`);
      return report;
    }

    const rows = (data ?? []) as Row[];
    if (rows.length === 0) break;
    read += rows.length;

    const prepared = rows.map((row) => prepareRow(row, targetColumns, spec, dropped));

    for (let index = 0; index < prepared.length; index += BATCH_SIZE) {
      const batch = prepared.slice(index, index + BATCH_SIZE);
      const result = await upsertBatch(newClient, spec, batch);
      for (const column of result.dropped) dropped.add(column);

      if (result.error) {
        report.status = "error";
        report.note = `upsert failed at row ${offset + index}: ${result.error}`;
        console.error(`✗ ${spec.table}: upsert failed near row ${offset + index} — ${result.error}`);
        break;
      }
      report.copied += batch.length;
    }

    if (report.status === "error") break;
    if (rows.length < READ_PAGE_SIZE) break;
  }

  if (report.status === "error") {
    report.droppedColumns = [...dropped];
    return report;
  }

  report.droppedColumns = [...dropped];

  const newCount = await countRows(newClient, spec);
  report.newCount = newCount.ok ? newCount.count : null;

  if (!newCount.ok) {
    report.status = "error";
    report.note = `target count failed after copy: ${newCount.message}`;
  } else if (newCount.count < oldCount.count) {
    report.status = "mismatch";
    report.note = `${oldCount.count - newCount.count} row(s) short`;
  } else if (newCount.count > oldCount.count) {
    report.status = "extra";
    report.note = `${newCount.count - oldCount.count} pre-existing extra row(s) in target`;
  }

  const state = report.status === "ok" ? "✓" : report.status === "error" ? "✗" : "⚠";
  console.log(
    `${state} ${spec.table}: source ${read} row(s), upserted ${report.copied}, target ${report.newCount ?? "?"}`,
  );
  if (report.droppedColumns.length > 0) {
    console.warn(
      `  ⚠ ${spec.table}: stripped source column(s) absent from target: ${report.droppedColumns.join(", ")}`,
    );
  }

  return report;
}

/* ------------------------------------------------------------------ */
/* Auth users                                                          */
/* ------------------------------------------------------------------ */

async function listAllUsers(client: SupabaseClient): Promise<User[]> {
  const users: User[] = [];
  for (let page = 1; ; page += 1) {
    const { data, error } = await client.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw new Error(error.message);
    const batch = data?.users ?? [];
    users.push(...batch);
    if (batch.length < 1000) break;
  }
  return users;
}

async function createAuthUser(
  client: SupabaseClient,
  user: User,
): Promise<{ id: string }> {
  const base: AdminUserAttributes & { id?: string } = {
    email: user.email as string,
    email_confirm: Boolean(user.email_confirmed_at),
    user_metadata: user.user_metadata ?? {},
    // Preserve the auth user id when the API accepts it, so owner_id lookups
    // by user id keep working; email remains the guaranteed link either way.
    id: user.id,
  };
  const withPhone: AdminUserAttributes & { id?: string } = user.phone
    ? { ...base, phone: user.phone, phone_confirm: Boolean(user.phone_confirmed_at) }
    : base;

  const first = await client.auth.admin.createUser(withPhone);
  if (!first.error && first.data.user) return { id: first.data.user.id };

  if (user.phone) {
    const second = await client.auth.admin.createUser(base);
    if (!second.error && second.data.user) return { id: second.data.user.id };
    throw new Error(second.error?.message ?? first.error?.message ?? "createUser failed");
  }
  throw new Error(first.error?.message ?? "createUser failed");
}

async function migrateAuthUsers(
  oldClient: SupabaseClient,
  newClient: SupabaseClient,
): Promise<AuthReport> {
  const report: AuthReport = {
    oldUsers: 0,
    newUsersBefore: 0,
    created: 0,
    existing: 0,
    skippedNoEmail: 0,
    banned: [],
    failed: [],
  };

  let oldUsers: User[];
  let newUsers: User[];
  try {
    oldUsers = await listAllUsers(oldClient);
    newUsers = await listAllUsers(newClient);
  } catch (error) {
    console.warn(`⚠ Auth users could not be listed (${errorMessage(error)}); tables still migrated.`);
    report.failed.push({ email: "(listUsers)", reason: errorMessage(error) });
    return report;
  }

  report.oldUsers = oldUsers.length;
  report.newUsersBefore = newUsers.length;

  const knownIds = new Set(newUsers.map((user) => user.id));
  const knownEmails = new Set(
    newUsers.map((user) => user.email?.toLowerCase()).filter((email): email is string => Boolean(email)),
  );

  for (const user of oldUsers) {
    if (!user.email) {
      report.skippedNoEmail += 1;
      continue;
    }
    const email = user.email.toLowerCase();
    if (knownIds.has(user.id) || knownEmails.has(email)) {
      report.existing += 1;
      continue;
    }
    if (user.banned_until && new Date(user.banned_until).getTime() > Date.now()) {
      report.banned.push(user.email);
    }

    try {
      const created = await createAuthUser(newClient, user);
      knownIds.add(created.id);
      knownEmails.add(email);
      report.created += 1;
      console.log(`  ✓ auth user recreated: ${user.email}${created.id === user.id ? "" : ` (new id ${created.id}, old ${user.id})`}`);
    } catch (error) {
      report.failed.push({ email: user.email, reason: errorMessage(error) });
      console.error(`  ✗ auth user ${user.email}: ${errorMessage(error)}`);
    }
  }

  return report;
}

function printAuthReport(report: AuthReport): void {
  console.log("\nAuth users (email + user_metadata preserved)");
  console.log(`  Old project users:     ${report.oldUsers}`);
  console.log(`  New project before:    ${report.newUsersBefore}`);
  console.log(`  Recreated now:         ${report.created}`);
  console.log(`  Already present:       ${report.existing}`);
  if (report.skippedNoEmail > 0) {
    console.log(`  Skipped (no email):    ${report.skippedNoEmail}`);
  }
  if (report.banned.length > 0) {
    console.warn(`  ⚠ Banned in old project (recreate ban manually): ${report.banned.join(", ")}`);
  }
  if (report.failed.length > 0) {
    console.warn(`  ⚠ Failed: ${report.failed.map((entry) => entry.email).join(", ")}`);
  }
}

/* ------------------------------------------------------------------ */
/* Admin 2FA reset (NEW project only)                                  */
/* ------------------------------------------------------------------ */

async function resetAdmin2fa(
  newClient: SupabaseClient,
  targetSchema: Map<string, Set<string>> | null,
): Promise<boolean> {
  console.log("\nResetting stale admin 2FA/lock flags in the NEW project…");
  const spec: TableSpec = { table: "admin_accounts", pk: "id" };
  const probe = await countRows(newClient, spec);
  if (!probe.ok) {
    console.error(`✗ admin_accounts unavailable in the new project: ${probe.message}`);
    return false;
  }

  const columns = targetSchema?.get("admin_accounts") ?? null;
  const patch: Row = {
    totp_enabled: false,
    failed_attempts: 0,
    locked_until: null,
  };
  if (!columns || columns.has("totp_secret_encrypted")) patch.totp_secret_encrypted = null;
  if (!columns || columns.has("backup_codes_hashes")) patch.backup_codes_hashes = [];

  const { data, error } = await newClient
    .from("admin_accounts")
    .update(patch)
    .not("id", "is", null)
    .select("id, email");

  if (error) {
    console.error(`✗ Admin 2FA reset failed: ${error.message}`);
    return false;
  }

  const rows = (data ?? []) as { email?: string | null }[];
  if (rows.length === 0) {
    console.warn("⚠ No admin_accounts rows found in the new project — nothing to reset.");
    return true;
  }
  for (const row of rows) {
    console.log(`  ✓ 2FA + lock flags cleared for ${row.email ?? "(no email)"}`);
  }
  console.log("  → Sign in as admin now and re-pair the authenticator app immediately.");
  return true;
}

/* ------------------------------------------------------------------ */
/* Verification table                                                  */
/* ------------------------------------------------------------------ */

function printVerification(reports: readonly TableReport[]): void {
  const label = (value: string | number) => String(value);
  console.log("\nRow-count verification (OLD vs NEW)");
  console.log(
    `${"Table".padEnd(32)}${"Old".padStart(8)}${"New".padStart(8)}  Status`,
  );
  console.log("-".repeat(72));

  let oldTotal = 0;
  let newTotal = 0;
  for (const report of reports) {
    const oldValue = report.oldCount === null ? "-" : label(report.oldCount);
    const newValue = report.newCount === null ? "-" : label(report.newCount);
    if (report.oldCount !== null) oldTotal += report.oldCount;
    if (report.newCount !== null) newTotal += report.newCount;

    const mark =
      report.status === "ok"
        ? "✓ ok"
        : report.status === "extra"
          ? "⚠ extra"
          : report.status === "mismatch"
            ? "✗ MISMATCH"
            : report.status === "skipped"
              ? "– skipped"
              : "✗ error";
    const detail = report.note ? `  (${report.note})` : "";
    console.log(
      `${report.table.padEnd(32)}${oldValue.padStart(8)}${newValue.padStart(8)}  ${mark}${detail}`,
    );
  }

  console.log("-".repeat(72));
  console.log(`${"TOTAL".padEnd(32)}${label(oldTotal).padStart(8)}${label(newTotal).padStart(8)}`);
  console.log("\nThe OLD project was never modified (select/count/listUsers only).");
}

/* ------------------------------------------------------------------ */
/* Entry point                                                         */
/* ------------------------------------------------------------------ */

async function main(): Promise<void> {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(errorMessage(error));
    process.exitCode = 1;
    return;
  }

  if (options.help) {
    printHelp();
    return;
  }

  const envFile = loadEnvFile(options.envFile);
  const oldUrl = pickSetting("OLD_SUPABASE_URL", options.oldUrl, envFile);
  const oldKey = pickSetting("OLD_SUPABASE_SERVICE_ROLE_KEY", options.oldKey, envFile);
  const newUrl = pickSetting("NEW_SUPABASE_URL", options.newUrl, envFile);
  const newKey = pickSetting("NEW_SUPABASE_SERVICE_ROLE_KEY", options.newKey, envFile);

  if (!newUrl || !newKey) {
    console.error(
      `Missing NEW_SUPABASE_URL / NEW_SUPABASE_SERVICE_ROLE_KEY.\n` +
        `Pass --new-url and --new-key, or create ${options.envFile} (see --help).`,
    );
    process.exitCode = 1;
    return;
  }
  if (!/^https?:\/\//i.test(newUrl) || !/^https?:\/\//i.test(oldUrl || "http://placeholder")) {
    console.error("Supabase URLs must start with http:// or https://.");
    process.exitCode = 1;
    return;
  }
  if (oldUrl && oldUrl.replace(/\/+$/, "") === newUrl.replace(/\/+$/, "")) {
    console.error(
      "OLD_SUPABASE_URL and NEW_SUPABASE_URL point at the same project. Refusing to run so the old project is never written to.",
    );
    process.exitCode = 1;
    return;
  }

  const newClient = createServiceClient(newUrl, newKey);
  const targetSchema = await loadTargetSchema(newUrl, newKey);
  let failed = false;

  const migrate = Boolean(oldUrl && oldKey);
  if (!migrate && !options.resetAdmin2fa) {
    console.error(
      `Missing OLD_SUPABASE_URL / OLD_SUPABASE_SERVICE_ROLE_KEY.\n` +
        `Pass --old-url and --old-key, or create ${options.envFile}. ` +
        `(Use --reset-admin-2fa alone to only clear 2FA on the new project.)`,
    );
    process.exitCode = 1;
    return;
  }

  if (migrate) {
    console.log(`Migrating ${newUrl} ← ${oldUrl} (batches of ${BATCH_SIZE}, upsert on primary key).`);
    const oldClient = createServiceClient(oldUrl, oldKey);

    if (options.skipAuth) {
      console.log("Auth users: skipped (--skip-auth).");
    } else {
      console.log("\nAuth users…");
      const authReport = await migrateAuthUsers(oldClient, newClient);
      printAuthReport(authReport);
      if (authReport.failed.length > 0) failed = true;
    }

    console.log("\nTables…");
    const reports: TableReport[] = [];
    for (const spec of TABLES) {
      const report = await migrateTable(oldClient, newClient, spec, targetSchema);
      reports.push(report);
      if (report.status === "mismatch" || report.status === "error") failed = true;
    }

    printVerification(reports);
  } else {
    console.log("Only the admin 2FA reset will run (no old-project credentials given).");
  }

  if (options.resetAdmin2fa) {
    const resetOk = await resetAdmin2fa(newClient, targetSchema);
    if (!resetOk) failed = true;
  } else if (migrate) {
    console.log(
      "\nIf the founder is locked out by stale 2FA, run this once more with --reset-admin-2fa.",
    );
  }

  if (failed) {
    console.error("\nFinished with problems — review the ✗/⚠ lines above. Re-running is safe.");
    process.exitCode = 1;
  } else {
    console.log("\nMigration complete. Re-running is safe (upsert on primary key).");
  }
}

main().catch((error: unknown) => {
  console.error(`Migration crashed: ${errorMessage(error)}`);
  process.exitCode = 1;
});
