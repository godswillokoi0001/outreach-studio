import { randomId } from "./crypto";
import { getRewriteStore } from "./email-rewrite-server";
import { supabaseServer } from "./supabase-server";

/**
 * Permanently delete one prospect and everything that belongs to it.
 *
 * The old client cascade queued messages, replies, lead events and the lead
 * into a single-table write batch, which threw "A batch cannot mix tables."
 * for any prospect with history — and it never touched scheduled follow-ups,
 * so an orphaned follow-up could still have been sent to a deleted prospect.
 *
 * This runs server-side, scoped to the verified owner on every statement:
 * scheduled follow-ups go first (nothing may send to this prospect again),
 * then queue/tracking/history rows, emails, replies, and the lead last. If
 * any step fails the lead row is kept and the error says what failed, so the
 * UI never reports a deletion that did not happen. Retrying is safe: every
 * delete is idempotent.
 */

export class DeleteLeadError extends Error {
  readonly status: number;
  constructor(message: string, status = 500) {
    super(message);
    this.name = "DeleteLeadError";
    this.status = status;
  }
}

export interface DeleteLeadCounts {
  messages: number;
  scheduledFollowups: number;
  replies: number;
  leadEvents: number;
  sendLogs: number;
  emailOpens: number;
  autopilotItems: number;
  researchJobItems: number;
}

export interface DeleteLeadResult {
  ok: true;
  leadId: string;
  deleted: DeleteLeadCounts;
}

export interface DeleteLeadDeps {
  /** True when a lead with this id exists for this owner. Throws on read failure. */
  leadExists: (ownerId: string, leadId: string) => Promise<boolean>;
  /** Every message id belonging to the lead (paged; no silent 500-row cap). */
  loadMessageIds: (ownerId: string, leadId: string) => Promise<string[]>;
  /**
   * Delete owner-scoped rows where `column` equals one of `values`.
   * Returns how many rows were removed. A table that does not exist yet
   * (pre-migration) counts as zero; any other failure throws.
   */
  deleteRowsWhere: (
    table: string,
    column: string,
    ownerId: string,
    values: string[],
  ) => Promise<number>;
  /** Remove Rewrite Studio cards for the deleted messages. Best-effort. */
  pruneStudioItems: (ownerId: string, messageIds: string[]) => Promise<void>;
  /** Delete the lead row itself; false when it was already gone. */
  deleteLeadRow: (ownerId: string, leadId: string) => Promise<boolean>;
  /** Audit trail. Best-effort: never fails a completed deletion. */
  writeAudit: (ownerId: string, leadId: string, counts: DeleteLeadCounts) => Promise<void>;
}

let testDeps: Partial<DeleteLeadDeps> | null = null;

export function __configureDeleteLeadDepsForTests(deps: Partial<DeleteLeadDeps> | null): void {
  testDeps = deps;
}

const OPTIONAL_TABLE_MISSING = /does not exist|schema cache|relation/i;
const PAGE_SIZE = 1000;
const DELETE_CHUNK_SIZE = 100;

function requireServer() {
  if (!supabaseServer) {
    throw new DeleteLeadError("Supabase is not configured on this deployment.", 503);
  }
  return supabaseServer;
}

/** Page through ids so a prospect with long history is never half-read. */
async function loadIdsWhere(
  table: string,
  column: string,
  ownerId: string,
  values: string[],
): Promise<string[]> {
  const server = requireServer();
  const ids: string[] = [];
  for (let i = 0; i < values.length; i += DELETE_CHUNK_SIZE) {
    const chunk = values.slice(i, i + DELETE_CHUNK_SIZE);
    for (let from = 0; ; from += PAGE_SIZE) {
      const { data, error } = await server
        .from(table as never)
        .select("id")
        .eq("owner_id", ownerId)
        .in(column, chunk)
        .range(from, from + PAGE_SIZE - 1);
      if (error) {
        if (OPTIONAL_TABLE_MISSING.test(error.message)) return ids;
        throw new Error(`Could not read ${table}: ${error.message}`);
      }
      const rows = (data ?? []) as Array<{ id?: unknown }>;
      ids.push(...rows.map((row) => String(row.id ?? "")).filter(Boolean));
      if (rows.length < PAGE_SIZE) break;
    }
  }
  return ids;
}

function defaultDeps(): DeleteLeadDeps {
  return {
    leadExists: async (ownerId, leadId) => {
      const server = requireServer();
      const { data, error } = await server
        .from("leads")
        .select("id")
        .eq("owner_id", ownerId)
        .eq("id", leadId)
        .maybeSingle();
      if (error) throw new Error(`Could not read the prospect: ${error.message}`);
      return Boolean(data);
    },
    loadMessageIds: (ownerId, leadId) => loadIdsWhere("messages", "lead_id", ownerId, [leadId]),
    deleteRowsWhere: async (table, column, ownerId, values) => {
      const clean = Array.from(new Set(values.map((v) => String(v ?? "").trim()).filter(Boolean)));
      if (clean.length === 0) return 0;
      const server = requireServer();
      const ids = await loadIdsWhere(table, column, ownerId, clean);
      let removed = 0;
      for (let i = 0; i < ids.length; i += DELETE_CHUNK_SIZE) {
        const chunk = ids.slice(i, i + DELETE_CHUNK_SIZE);
        const { data, error } = await server
          .from(table as never)
          .delete()
          .eq("owner_id", ownerId)
          .in("id", chunk)
          .select("id");
        if (error) {
          if (OPTIONAL_TABLE_MISSING.test(error.message)) return removed;
          throw new Error(`Could not delete from ${table}: ${error.message}`);
        }
        removed += ((data ?? []) as unknown[]).length;
      }
      return removed;
    },
    pruneStudioItems: async (ownerId, messageIds) => {
      if (messageIds.length === 0) return;
      try {
        const store = getRewriteStore();
        const workspace = await store.loadWorkspace(ownerId);
        if (!workspace?.itemsByMessageId) return;
        const nextItems = { ...workspace.itemsByMessageId };
        let changed = false;
        for (const id of messageIds) {
          if (id in nextItems) {
            delete nextItems[id];
            changed = true;
          }
        }
        if (changed) {
          await store.saveWorkspace(ownerId, {
            ...workspace,
            itemsByMessageId: nextItems,
            updatedAt: new Date().toISOString(),
          });
        }
      } catch {
        /* non-blocking: Studio cards for missing messages are inert */
      }
    },
    deleteLeadRow: async (ownerId, leadId) => {
      const server = requireServer();
      const { data, error } = await server
        .from("leads")
        .delete()
        .eq("owner_id", ownerId)
        .eq("id", leadId)
        .select("id");
      if (error) throw new Error(`Could not delete the prospect: ${error.message}`);
      return ((data ?? []) as unknown[]).length > 0;
    },
    writeAudit: async (ownerId, leadId, counts) => {
      if (!supabaseServer) return;
      try {
        await supabaseServer.from("audit_logs").insert({
          id: randomId("aud"),
          owner_id: ownerId,
          action: "lead_deleted",
          entity: "lead",
          entity_id: leadId,
          detail: { ...counts },
        } as never);
      } catch {
        /* best-effort */
      }
    },
  };
}

function depsForRun(): DeleteLeadDeps {
  return { ...defaultDeps(), ...(testDeps ?? {}) };
}

export async function permanentlyDeleteLead(input: {
  ownerId: string;
  leadId: string;
}): Promise<DeleteLeadResult> {
  const leadId = String(input.leadId ?? "").trim();
  if (!leadId) throw new DeleteLeadError("A prospect id is required to delete it.", 400);
  const ownerId = String(input.ownerId ?? "").trim();
  if (!ownerId) throw new DeleteLeadError("Sign in to delete a prospect.", 401);

  const deps = depsForRun();

  let exists: boolean;
  try {
    exists = await deps.leadExists(ownerId, leadId);
  } catch (err) {
    if (err instanceof DeleteLeadError) throw err;
    throw new DeleteLeadError(
      `Could not delete this prospect: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!exists) {
    // Another owner's prospect looks exactly like a missing one: no leak,
    // and nothing was deleted, so never claim success.
    throw new DeleteLeadError(
      "That prospect was not found in your account, so nothing was deleted. Refresh the list and try again.",
      404,
    );
  }

  const counts: DeleteLeadCounts = {
    messages: 0,
    scheduledFollowups: 0,
    replies: 0,
    leadEvents: 0,
    sendLogs: 0,
    emailOpens: 0,
    autopilotItems: 0,
    researchJobItems: 0,
  };

  // Each step is labelled so a failure names exactly what could not be
  // removed. The lead row goes last: while it exists, the prospect is still
  // visible and the delete can simply be retried.
  const step = async (label: string, run: () => Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (err) {
      if (err instanceof DeleteLeadError) throw err;
      throw new DeleteLeadError(
        `Could not delete this prospect: removing its ${label} failed ` +
          `(${err instanceof Error ? err.message : String(err)}). ` +
          "The prospect was kept; some of its history may already be removed. Please try again.",
      );
    }
  };

  let messageIds: string[] = [];
  await step("emails", async () => {
    messageIds = await deps.loadMessageIds(ownerId, leadId);
  });

  // Follow-ups first: a deleted prospect must never be emailed again, even
  // if a later step fails and the prospect row survives for a retry.
  await step("scheduled follow-ups", async () => {
    counts.scheduledFollowups = await deps.deleteRowsWhere(
      "scheduled_followups",
      "lead_id",
      ownerId,
      [leadId],
    );
  });
  await step("autopilot queue items", async () => {
    counts.autopilotItems =
      (await deps.deleteRowsWhere("autopilot_mission_items", "lead_id", ownerId, [leadId])) +
      (await deps.deleteRowsWhere("autopilot_mission_items", "message_id", ownerId, messageIds));
  });
  await step("research queue items", async () => {
    counts.researchJobItems = await deps.deleteRowsWhere(
      "research_job_items",
      "lead_id",
      ownerId,
      [leadId],
    );
  });
  await step("open-tracking history", async () => {
    counts.emailOpens =
      (await deps.deleteRowsWhere("email_opens", "lead_id", ownerId, [leadId])) +
      (await deps.deleteRowsWhere("email_opens", "message_id", ownerId, messageIds));
  });
  await step("send history", async () => {
    counts.sendLogs = await deps.deleteRowsWhere("send_logs", "lead_id", ownerId, [leadId]);
  });
  await step("replies", async () => {
    counts.replies = await deps.deleteRowsWhere("replies", "lead_id", ownerId, [leadId]);
  });
  await step("activity history", async () => {
    counts.leadEvents = await deps.deleteRowsWhere("lead_events", "lead_id", ownerId, [leadId]);
  });
  await step("emails", async () => {
    counts.messages = await deps.deleteRowsWhere("messages", "lead_id", ownerId, [leadId]);
  });

  await deps.pruneStudioItems(ownerId, messageIds);

  let leadRemoved = false;
  await step("prospect record", async () => {
    leadRemoved = await deps.deleteLeadRow(ownerId, leadId);
  });
  if (!leadRemoved) {
    throw new DeleteLeadError(
      "The prospect's history was removed but its record could not be deleted. Refresh the list and try again.",
    );
  }

  await deps.writeAudit(ownerId, leadId, counts);
  return { ok: true, leadId, deleted: counts };
}
