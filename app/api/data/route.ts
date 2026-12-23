import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { assessResearchCompleteness } from "@/lib/research-completeness";
import { AuthError, verifyRequest } from "@/lib/server-auth";
import { supabaseServer } from "@/lib/supabase-server";
import { EgressCache, probeSignature, probeTimestampColumn } from "@/lib/egress-cache";
import {
  GATEKEEPER_STATUSES,
  LEAD_STATUSES,
  MESSAGE_STATUSES,
  buildOwnerAggregates,
} from "@/lib/owner-aggregates";
import {
  DataTableError,
  buildOwnedWriteRow,
  cleanRowValues,
  dropUnsupportedColumn,
  guardMessageWrite,
  isProtectedClientCategory,
  isProtectedClientRecordId,
  isStatementTimeoutError,
  logDroppedColumns,
  normalizeWritePayload,
  partialSaveResponse,
  recordDroppedColumn,
  recordEgressSample,
  resolveColumns,
  resolveDataTable,
  resolveListWindow,
  slimListColumns,
  slimListRow,
  resolveOrder,
  stripOversizedInlineImages,
  unsupportedColumnFromError,
  utf8ByteLength,
  type DataRow,
} from "@/lib/data-write";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * The app's rows. Everything here is server-only (RLS + revoked anon), so the
 * browser talks to this route and the route scopes every statement to the
 * owner id resolved from the verified Supabase session.
 */
type Row = DataRow;

/**
 * Repeat-read cache (Supabase egress emergency): a poll re-reading 500 rows
 * to learn "nothing changed" still pays full egress. Probe count + newest
 * timestamp (~100 bytes); unchanged signature serves the cached body.
 * Writes through this route invalidate their table immediately.
 */
const listCache = new EgressCache<{ body: unknown; etag: string }>();

function invalidateTableCache(ownerId: string, table: string): void {
  listCache.invalidate(`${ownerId}|${table}|`);
}

async function probeTableSignature(
  table: string,
  ownerId: string,
  id: string | null,
  includeInternal: boolean,
): Promise<string | null> {
  if (!supabaseServer) return null;
  const tsColumn = probeTimestampColumn(table);
  if (!tsColumn) return null;
  try {
    let countQuery = supabaseServer
      .from(table as never)
      .select("id", { count: "exact", head: true })
      .eq("owner_id", ownerId);
    let newestQuery = supabaseServer
      .from(table as never)
      .select(tsColumn)
      .eq("owner_id", ownerId)
      .order(tsColumn, { ascending: false })
      .limit(1);
    if (id) {
      countQuery = countQuery.eq("id", id);
      newestQuery = newestQuery.eq("id", id);
    } else if (table === "knowledge" && !includeInternal) {
      countQuery = countQuery
        .not("id", "like", "system_%")
        .not("id", "like", "growth_advisor_%")
        .not("id", "like", "adm_log_%")
        .or("category.is.null,and(category.not.like.system_*,category.not.like.growth_advisor_*)");
      newestQuery = newestQuery
        .not("id", "like", "system_%")
        .not("id", "like", "growth_advisor_%")
        .not("id", "like", "adm_log_%")
        .or("category.is.null,and(category.not.like.system_*,category.not.like.growth_advisor_*)");
    }
    const [countRes, newestRes] = await Promise.all([countQuery, newestQuery.maybeSingle()]);
    if (countRes.error || newestRes.error) return null;
    const newest = (newestRes.data as Record<string, unknown> | null)?.[tsColumn];
    return probeSignature(countRes.count ?? 0, typeof newest === "string" ? newest : null);
  } catch {
    return null;
  }
}

/** Keep the route's HTTP contract: pure validation failures are 400/403. */
function resolveTable(name: string | null): string {
  try {
    return resolveDataTable(name);
  } catch (err) {
    if (err instanceof DataTableError) throw new AuthError(err.message, err.status);
    throw err;
  }
}

function assertSafeClientRecordId(id: string): void {
  // Every server-owned system_* record (password hash, BYOK/LLM vault,
  // platform/admin docs) is off-limits to the browser, even for its owner.
  // Only the client's own onboarding / structured-KB docs are exempt.
  if (isProtectedClientRecordId(id)) {
    throw new AuthError("Access to protected system security records is denied.", 403);
  }
}

function assertSafeClientValues(table: string, values: unknown): void {
  if (table !== "knowledge" || !values || typeof values !== "object") return;
  if (isProtectedClientCategory((values as Row).category)) {
    throw new AuthError("Access to protected system security records is denied.", 403);
  }
}

async function assertOwnership(table: string, id: string, ownerId: string): Promise<void> {
  assertSafeClientRecordId(id);
  if (!supabaseServer) throw new AuthError("Supabase is not configured on this deployment.", 503);
  const { data } = await supabaseServer
    .from(table as never)
    .select("owner_id")
    .eq("id", id)
    .maybeSingle();

  const existing = data as Row | null;
  if (existing && String(existing.owner_id ?? "") !== ownerId) {
    throw new AuthError("This record belongs to another account.", 403);
  }
}

/** Fetch the current row so write guards compare against database truth. */
async function fetchExisting(table: string, id: string, ownerId: string): Promise<Row | null> {
  if (!supabaseServer) return null;
  const columns =
    table === "messages"
      ? "status, subject, body, gatekeeper_status, gmail_id"
      : table === "leads"
        ? "research, research_at"
        : "id";
  const { data, error } = await supabaseServer
    .from(table as never)
    .select(columns)
    .eq("id", id)
    .eq("owner_id", ownerId)
    .maybeSingle();
  if (error) {
    // gatekeeper columns may not exist pre-migration: fall back to basics so
    // the guard still runs (status/copy), treating verdict as not_checked.
    if (table === "messages") {
      const retry = await supabaseServer
        .from(table as never)
        .select("status, subject, body, gmail_id")
        .eq("id", id)
        .eq("owner_id", ownerId)
        .maybeSingle();
      return (retry.data as Row | null) ?? null;
    }
    return null;
  }
  return (data as Row | null) ?? null;
}

/** Apply server-side invariants a browser write may never bypass. */
async function guardWrite(table: string, id: string, ownerId: string, cleaned: Row): Promise<Row> {
  assertSafeClientRecordId(id);
  assertSafeClientValues(table, cleaned);
  if (table === "messages") {
    const existing = await fetchExisting(table, id, ownerId);
    const guarded = guardMessageWrite(existing, cleaned);
    if (guarded.refusal) throw new AuthError(guarded.refusal, 422);
    return guarded.values;
  }
  if (table === "leads" && "research" in cleaned) {
    // research_ok is derived from evidence, never taken on trust.
    const research = (cleaned.research ?? null) as Parameters<typeof assessResearchCompleteness>[0]["research"];
    cleaned = {
      ...cleaned,
      research_ok: assessResearchCompleteness({
        research,
        researchAt: typeof cleaned.research_at === "string" ? cleaned.research_at : null,
      }).complete,
    };
  }
  return cleaned;
}

async function upsertRow(
  table: string,
  id: string,
  ownerId: string,
  values: unknown,
): Promise<string[]> {
  if (!supabaseServer) throw new AuthError("Supabase is not configured on this deployment.", 503);
  let cleaned: Row = await guardWrite(table, id, ownerId, buildOwnedWriteRow(table, id, ownerId, values));
  // A research payload with an inline screenshot would store megabytes in the
  // row. Strip oversized base64 images before the write reaches Postgres.
  if (table === "leads" && cleaned.research && typeof cleaned.research === "object") {
    cleaned = { ...cleaned, research: stripOversizedInlineImages(cleaned.research) };
  }
  let droppedColumns: string[] = [];
  let lastSaveError: { message: string } | null = null;

  // A database whose last migration is behind the code answers with "Could not
  // find the 'x' column". That is our schema drift, not the user's mistake: drop
  // the field and save the rest instead of failing the autosave with a 400. The
  // dropped field is reported, never silently lost.
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const { error } = await supabaseServer
      .from(table as never)
      .upsert(cleaned as never, { onConflict: "id" });
    if (!error) {
      lastSaveError = null;
      break;
    }
    lastSaveError = error;
    const missing = unsupportedColumnFromError(error.message);
    if (missing && missing in cleaned) {
      cleaned = dropUnsupportedColumn(cleaned, missing);
      droppedColumns = recordDroppedColumn(droppedColumns, missing);
      continue;
    }
    break;
  }

  if (lastSaveError) {
    throw new AuthError(`Could not save ${table}: ${lastSaveError.message}`, 500);
  }
  logDroppedColumns(table, "upsert", droppedColumns);
  return droppedColumns;
}

async function deleteRow(table: string, id: string, ownerId: string): Promise<void> {
  assertSafeClientRecordId(id);
  if (!supabaseServer) throw new AuthError("Supabase is not configured on this deployment.", 503);
  const { error } = await supabaseServer
    .from(table as never)
    .delete()
    .eq("id", id)
    .eq("owner_id", ownerId);
  if (error) throw new Error(`Could not delete from ${table}: ${error.message}`);
}

export async function GET(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    if (!supabaseServer) throw new AuthError("Supabase is not configured on this deployment.", 503);

    const params = req.nextUrl.searchParams;

    // Sidebar badges in ONE invocation. This used to be four parallel
    // /api/data calls (3 counts + latest reply) on every poll, page change
    // and data-refreshed event — 4x middleware + 4x function + 4x auth.
    if (params.get("badges") === "1") {
      const sb = supabaseServer;
      const head = (table: string) =>
        sb
          .from(table as never)
          .select("id", { count: "exact", head: true })
          .eq("owner_id", user.ownerId);
      const [review, replies, followups, followupLane, latest] = await Promise.all([
        head("messages").eq("status", "pending_approval"),
        head("replies").eq("handled", false),
        head("messages").eq("status", "scheduled").eq("kind", "followup"),
        // Follow-ups live in their own lane now; the badge must count both
        // or it disagrees with the Follow-ups screen.
        head("scheduled_followups").eq("status", "scheduled"),
        sb
          .from("replies" as never)
          .select("received_at")
          .eq("owner_id", user.ownerId)
          .order("received_at", { ascending: false })
          .limit(1)
          .maybeSingle(),
      ]);
      const latestRow = latest.data as { received_at?: string } | null;
      return NextResponse.json(
        {
          review: review.count ?? 0,
          replies: replies.count ?? 0,
          followups: (followups.count ?? 0) + (followupLane.count ?? 0),
          latestReplyAt: latestRow?.received_at ?? "",
        },
        { headers: { "Cache-Control": "private, no-store, max-age=0" } },
      );
    }

    // Headline counts for Dashboard/Leads/Research/Review/Analytics from
    // exact HEAD counts — no rows cross the wire, and every screen can agree
    // with the sidebar badges instead of counting a page-capped list.
    if (params.get("aggregates") === "1") {
      const sb = supabaseServer;
      const head = (table: string) =>
        sb.from(table as never).select("id", { count: "exact", head: true }).eq("owner_id", user.ownerId);
      const startOfTodayUtc = new Date();
      startOfTodayUtc.setUTCHours(0, 0, 0, 0);
      const verifiedSent = () =>
        head("messages").eq("status", "sent").not("gmail_id", "is", null).neq("gmail_id", "").not("sent_at", "is", null);
      const queries: [string, PromiseLike<{ count: number | null; error: unknown }>][] = [
        ["leads.total", head("leads")],
        ["leads.researched", head("leads").eq("research_ok", true)],
        ["messages.total", head("messages")],
        ["messages.verifiedSent", verifiedSent()],
        ["messages.verifiedSentToday", verifiedSent().gte("sent_at", startOfTodayUtc.toISOString())],
        ["campaigns.total", head("campaigns")],
        ["replies.total", head("replies")],
        ["replies.unhandled", head("replies").eq("handled", false)],
        ["emailOpens.total", head("email_opens")],
        ["suppressions.total", head("suppressions")],
        ["scheduledFollowups.total", head("scheduled_followups")],
        ["scheduledFollowups.scheduled", head("scheduled_followups").eq("status", "scheduled")],
        ["scheduledFollowups.sent", head("scheduled_followups").eq("status", "sent").not("gmail_id", "is", null).neq("gmail_id", "")],
        ...LEAD_STATUSES.map((status): [string, PromiseLike<{ count: number | null; error: unknown }>] => [
          `leads.status.${status}`,
          head("leads").eq("status", status),
        ]),
        ...MESSAGE_STATUSES.map((status): [string, PromiseLike<{ count: number | null; error: unknown }>] => [
          `messages.status.${status}`,
          head("messages").eq("status", status),
        ]),
        ...["initial", "followup", "reply"].map((kind): [string, PromiseLike<{ count: number | null; error: unknown }>] => [
          `messages.kind.${kind}`,
          head("messages").eq("kind", kind),
        ]),
        ...GATEKEEPER_STATUSES.map((status): [string, PromiseLike<{ count: number | null; error: unknown }>] => [
          `messages.gatekeeper.${status}`,
          head("messages").eq("gatekeeper_status", status),
        ]),
      ];
      const results = await Promise.all(queries.map(([, query]) => query));
      const counts: Record<string, number> = {};
      queries.forEach(([key], index) => {
        // A missing optional table/column (pre-migration) counts as 0 rather
        // than failing every headline number on the dashboard.
        counts[key] = results[index].error ? 0 : results[index].count ?? 0;
      });
      recordEgressSample("/api/data?aggregates=1", 512);
      return NextResponse.json(
        { aggregates: buildOwnerAggregates(counts) },
        { headers: { "Cache-Control": "private, no-store, max-age=0" } },
      );
    }

    const table = resolveTable(params.get("table"));
    const id = params.get("id");
    // A list/poll gets the slim projection; one row (`?id=…`) keeps the full
    // research payload so a drawer can load it on demand.
    const columns = id
      ? resolveColumns(table, params.get("columns"))
      : slimListColumns(table, params.get("columns"));
    const order = resolveOrder(table, params.get("order"));
    const window = resolveListWindow(params.get("limit"), params.get("offset"));

    if (id) assertSafeClientRecordId(id);

    const includeInternal = params.get("include_internal") === "1";

    // Badge counts ask for a number, never for rows: one HEAD count keeps the
    // response tiny no matter how large the table is.
    if (!id && params.get("count") === "1") {
      let countQuery = supabaseServer
        .from(table as never)
        .select("id", { count: "exact", head: true })
        .eq("owner_id", user.ownerId);
      if (table === "knowledge" && !includeInternal) {
        countQuery = countQuery
          .not("id", "like", "system_%")
          .not("id", "like", "growth_advisor_%")
          .not("id", "like", "adm_log_%");
      }
      const statusFilter = params.get("status");
      if (statusFilter) countQuery = countQuery.eq("status", statusFilter);
      const kindFilter = params.get("kind");
      if (kindFilter && (table === "messages" || table === "knowledge_sources")) countQuery = countQuery.eq("kind", kindFilter);
      const handledFilter = params.get("handled");
      if (handledFilter && table === "replies") countQuery = countQuery.eq("handled", handledFilter === "1");
      const { count, error } = await countQuery;
      if (error) throw new Error(`Could not count ${table}: ${error.message}`);
      recordEgressSample(`/api/data?table=${table}&count=1`, 64);
      return NextResponse.json(
        { count: count ?? 0 },
        { headers: { "Cache-Control": "private, no-store, max-age=0" } },
      );
    }

    // Probe-cache: unchanged table → cached body, ~100 bytes of egress
    // instead of the full list. Signature mismatch/age falls through.
    const cacheKey = `${user.ownerId}|${table}|${id ?? "list"}|${columns}|${params.get("order") ?? ""}|${window.limit}|${window.offset}|${includeInternal ? 1 : 0}|${params.get("exclude_category_prefix") ?? ""}`;
    const signature = await probeTableSignature(table, user.ownerId, id, includeInternal);
    if (signature) {
      const cached = listCache.get(cacheKey, signature);
      if (cached) {
        recordEgressSample(`/api/data?table=${table}${id ? "&id" : "&list"}&probe-cache`, 128);
        if (req.headers.get("if-none-match") === cached.etag) {
          return new NextResponse(null, {
            status: 304,
            headers: { ETag: cached.etag, "Cache-Control": "private, no-store, max-age=0" },
          });
        }
        return NextResponse.json(cached.body, {
          headers: { "Cache-Control": "private, no-store, max-age=0", ETag: cached.etag },
        });
      }
    }

    let rows: Row[] = [];
    let activeColumns = columns;
    let lastReadError: { code?: string; message: string } | null = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      let scoped = supabaseServer.from(table as never).select(activeColumns);
      scoped = id
        ? scoped.eq("id", id).eq("owner_id", user.ownerId)
        : scoped.eq("owner_id", user.ownerId);

      // Push internal state exclusions directly into Supabase SQL for knowledge list queries
      // so multi-MB rewrite workspaces (~1.16 MB), background jobs (~360 KB), and onboarding state (~154 KB)
      // never cross the network on ordinary Knowledge Bundle reads.
      if (!id && table === "knowledge" && !includeInternal) {
        scoped = scoped
          .not("id", "like", "system_%")
          .not("id", "like", "growth_advisor_%")
          .not("id", "like", "adm_log_%")
          .or("category.is.null,and(category.not.like.system_*,category.not.like.growth_advisor_*)");
      }

      if (order) {
        scoped = scoped.order(order.column, { ascending: order.ascending });
        // Stable tie-break so offset pagination never repeats/skips rows
        // that share the sort value (e.g. identical created_at).
        if (order.column !== "id") scoped = scoped.order("id", { ascending: true });
      } else if (!id && window.offset > 0) {
        scoped = scoped.order("id", { ascending: true });
      }
      // Explicit, bounded page: a list read can never stream an unbounded table.
      if (!id) scoped = scoped.range(window.from, window.to);

      const { data, error } = await scoped;
      if (!error) {
        rows = (data ?? []) as Row[];
        lastReadError = null;
        break;
      }
      lastReadError = error;
      if (isStatementTimeoutError(error)) {
        break;
      }
      const missing = unsupportedColumnFromError(error.message);
      if (missing && activeColumns !== "*") {
        const nextCols = activeColumns
          .split(",")
          .map((c) => c.trim())
          .filter((c) => c && c !== missing);
        if (nextCols.length > 0 && nextCols.join(",") !== activeColumns) {
          activeColumns = nextCols.join(",");
          continue;
        }
      }
      break;
    }

    if (lastReadError) {
      if (isStatementTimeoutError(lastReadError)) {
        throw new AuthError(`Query timed out while reading ${table}. Try again in a moment.`, 504);
      }
      throw new Error(`Could not read ${table}: ${lastReadError.message}`);
    }

    // Protected system records never leave through a list either — not even
    // with include_internal=1 (that flag exists so delete-all-knowledge can
    // see the client's own internal docs, not the password/key vaults).
    rows = rows.filter((row) => !isProtectedClientRecordId(String(row.id ?? "")));
    // Exact total (from the probe count, no extra query in the common case)
    // so paginating clients know whether more pages exist instead of
    // guessing from a full page. Knowledge with include_internal overstates
    // (protected rows are filtered above), so it reports null there.
    let total: number | null = null;
    if (!id && !(table === "knowledge" && includeInternal)) {
      const probed = signature ? Number(signature.split("|")[0]) : NaN;
      if (Number.isFinite(probed) && probed >= 0) {
        total = probed;
      } else {
        let countQuery = supabaseServer
          .from(table as never)
          .select("id", { count: "exact", head: true })
          .eq("owner_id", user.ownerId);
        if (table === "knowledge" && !includeInternal) {
          countQuery = countQuery
            .not("id", "like", "system_%")
            .not("id", "like", "growth_advisor_%")
            .not("id", "like", "adm_log_%")
            .or("category.is.null,and(category.not.like.system_*,category.not.like.growth_advisor_*)");
        }
        const countRes = await countQuery;
        total = countRes.error ? null : countRes.count ?? null;
      }
    }
    const body = id
      ? { row: rows[0] ?? null }
      : {
          rows: rows.map((row) => slimListRow(table, row)),
          limit: window.limit,
          offset: window.offset,
          total,
          hasMore: total !== null ? window.offset + rows.length < total : rows.length === window.limit,
        };
    recordEgressSample(
      `/api/data?table=${table}${id ? "&id" : "&list"}`,
      utf8ByteLength(body),
    );
    // Conditional read: unchanged polls answer 304 with no body, so repeat
    // list reads cost an invocation but ~zero Fast Origin Transfer.
    const etag = `W/"${createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 32)}"`;
    if (signature) listCache.set(cacheKey, signature, { body, etag }, utf8ByteLength(body));
    if (req.headers.get("if-none-match") === etag) {
      return new NextResponse(null, {
        status: 304,
        headers: { ETag: etag, "Cache-Control": "private, no-store, max-age=0" },
      });
    }
    return NextResponse.json(body, {
      headers: { "Cache-Control": "private, no-store, max-age=0", ETag: etag },
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const table = resolveTable(req.nextUrl.searchParams.get("table"));
    const body = (await req.json().catch(() => ({}))) as {
      id?: string;
      values?: unknown;
      ops?: { type?: string; id?: string; values?: unknown }[];
    };

    if (Array.isArray(body.ops)) {
      // Bounded and explicit: a malformed operation must fail loudly instead
      // of being skipped while the caller reports success.
      if (body.ops.length > 500) {
        throw new AuthError("Too many operations in one batch (maximum 500).", 400);
      }
      let droppedColumns: string[] = [];
      for (const op of body.ops) {
        const id = typeof op?.id === "string" ? op.id.trim() : "";
        if (!id || (op.type !== "delete" && op.type !== "upsert")) {
          throw new AuthError("A batch operation is missing its record id or type.", 400);
        }
        if (op.type === "delete") {
          await assertOwnership(table, id, user.ownerId);
          await deleteRow(table, id, user.ownerId);
        } else {
          await assertOwnership(table, id, user.ownerId);
          for (const column of await upsertRow(table, id, user.ownerId, op.values)) {
            droppedColumns = recordDroppedColumn(droppedColumns, column);
          }
        }
      }
      invalidateTableCache(user.ownerId, table);
    const result = partialSaveResponse(droppedColumns);
      return NextResponse.json(result.body, { headers: result.headers });
    }

    const write = normalizeWritePayload(table, body);
    await assertOwnership(write.table, write.id, user.ownerId);
    const droppedColumns = await upsertRow(write.table, write.id, user.ownerId, write.values);
    invalidateTableCache(user.ownerId, table);
    const result = partialSaveResponse(droppedColumns);
    return NextResponse.json(result.body, { headers: result.headers });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    if (!supabaseServer) throw new AuthError("Supabase is not configured on this deployment.", 503);

    const params = req.nextUrl.searchParams;
    const table = resolveTable(params.get("table"));
    const id = params.get("id");
    if (!id) throw new AuthError("An id is required.", 400);
    assertSafeClientRecordId(id);

    const body = (await req.json().catch(() => ({}))) as { values?: unknown };
    let values = await guardWrite(table, id, user.ownerId, cleanRowValues(table, body.values));
    if (Object.keys(values).length === 0) return NextResponse.json({ ok: true });

    let droppedColumns: string[] = [];
    let lastPatchError: { message: string } | null = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (Object.keys(values).length === 0) return NextResponse.json({ ok: true });
      const { error } = await supabaseServer
        .from(table as never)
        .update(values as never)
        .eq("id", id)
        .eq("owner_id", user.ownerId);
      if (!error) {
        lastPatchError = null;
        break;
      }
      lastPatchError = error;
      const missing = unsupportedColumnFromError(error.message);
      if (missing && missing in values) {
        values = dropUnsupportedColumn(values, missing);
        droppedColumns = recordDroppedColumn(droppedColumns, missing);
        continue;
      }
      break;
    }

    if (lastPatchError) throw new Error(`Could not update ${table}: ${lastPatchError.message}`);
    logDroppedColumns(table, "update", droppedColumns);
    invalidateTableCache(user.ownerId, table);
    const result = partialSaveResponse(droppedColumns);
    return NextResponse.json(result.body, { headers: result.headers });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const params = req.nextUrl.searchParams;
    const table = resolveTable(params.get("table"));
    const id = params.get("id");
    if (!id) throw new AuthError("An id is required.", 400);

    await deleteRow(table, id, user.ownerId);
    invalidateTableCache(user.ownerId, table);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
