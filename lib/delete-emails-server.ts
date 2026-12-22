import { randomId } from "./crypto";
import { getRewriteStore } from "./email-rewrite-server";
import { supabaseServer } from "./supabase-server";

export interface DeleteEmailsDeps {
  loadMessageLeadIds: (ownerId: string, messageIds: string[]) => Promise<Array<{ id: string; lead_id: string | null }>>;
  deleteAutopilotRefs: (ownerId: string, messageIds: string[]) => Promise<void>;
  deleteOpenEvents: (ownerId: string, messageIds: string[]) => Promise<void>;
  deleteMessagesRows: (ownerId: string, messageIds: string[]) => Promise<string[]>;
  pruneStudioItems: (ownerId: string, deletedIds: string[]) => Promise<void>;
  cleanupUncontactableLeads: (ownerId: string, leadIds: string[]) => Promise<number>;
  revertStrandedLeads: (ownerId: string, leadIds: string[]) => Promise<number>;
  writeAudit: (ownerId: string, deletedIds: string[]) => Promise<void>;
}

export interface PermanentlyDeleteResult {
  ok: boolean;
  deletedIds: string[];
  deletedCount: number;
  deletedLeadCount: number;
  revertedLeadCount: number;
}

let testDeps: Partial<DeleteEmailsDeps> | null = null;

export function __configureDeleteEmailsDepsForTests(deps: Partial<DeleteEmailsDeps> | null): void {
  testDeps = deps;
}

const OPTIONAL_TABLE_MISSING = /does not exist|schema cache|relation/i;

function defaultDeps(): DeleteEmailsDeps {
  return {
    loadMessageLeadIds: async (ownerId, messageIds) => {
      if (!supabaseServer || messageIds.length === 0) return [];
      const { data } = await supabaseServer
        .from("messages")
        .select("id, lead_id")
        .eq("owner_id", ownerId)
        .in("id", messageIds);
      return ((data ?? []) as Array<{ id?: unknown; lead_id?: unknown }>).map((row) => ({
        id: String(row.id ?? ""),
        lead_id: row.lead_id ? String(row.lead_id) : null,
      }));
    },
    deleteAutopilotRefs: async (ownerId, messageIds) => {
      if (!supabaseServer || messageIds.length === 0) return;
      const { error } = await supabaseServer
        .from("autopilot_mission_items" as never)
        .delete()
        .eq("owner_id", ownerId)
        .in("message_id", messageIds);
      if (error && !OPTIONAL_TABLE_MISSING.test(error.message)) {
        console.warn("[emails/delete] could not prune autopilot_mission_items:", error.message);
      }
    },
    deleteOpenEvents: async (ownerId, messageIds) => {
      if (!supabaseServer || messageIds.length === 0) return;
      const { error } = await supabaseServer
        .from("email_opens")
        .delete()
        .eq("owner_id", ownerId)
        .in("message_id", messageIds);
      if (error && !OPTIONAL_TABLE_MISSING.test(error.message)) {
        console.warn("[emails/delete] could not prune email_opens:", error.message);
      }
    },
    deleteMessagesRows: async (ownerId, messageIds) => {
      if (!supabaseServer || messageIds.length === 0) return [];
      const { data, error } = await supabaseServer
        .from("messages")
        .delete()
        .eq("owner_id", ownerId)
        .in("id", messageIds)
        .select("id");
      if (error) throw new Error(`Could not delete emails: ${error.message}`);
      return ((data ?? []) as Array<{ id?: unknown }>).map((row) => String(row.id ?? "")).filter(Boolean);
    },
    pruneStudioItems: async (ownerId, deletedIds) => {
      if (deletedIds.length === 0) return;
      try {
        const store = getRewriteStore();
        const workspace = await store.loadWorkspace(ownerId);
        if (!workspace?.itemsByMessageId) return;
        const nextItems = { ...workspace.itemsByMessageId };
        let changed = false;
        for (const id of deletedIds) {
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
        /* non-blocking */
      }
    },
    cleanupUncontactableLeads: async (ownerId, leadIds) => {
      if (!supabaseServer || leadIds.length === 0) return 0;
      let removedLeads = 0;
      for (const leadId of leadIds) {
        const [{ data: remainingMsgs }, { data: leadRow }] = await Promise.all([
          supabaseServer
            .from("messages")
            .select("id, status")
            .eq("owner_id", ownerId)
            .eq("lead_id", leadId)
            .limit(20),
          supabaseServer
            .from("leads")
            .select("id, status, email, do_not_contact")
            .eq("owner_id", ownerId)
            .eq("id", leadId)
            .maybeSingle(),
        ]);
        const activeOther = ((remainingMsgs ?? []) as Array<{ status?: unknown }>).some((row) =>
          ["sent", "scheduled", "sending", "approved", "pending_approval", "replied"].includes(
            String(row.status ?? ""),
          ),
        );
        const leadObj = leadRow as { status?: unknown; email?: unknown; do_not_contact?: unknown } | null;
        if (!leadObj || activeOther) continue;
        const status = String(leadObj.status ?? "");
        const hasEmail = Boolean(String(leadObj.email ?? "").trim());
        if (status === "bounced" || Boolean(leadObj.do_not_contact) || !hasEmail) {
          const { error } = await supabaseServer
            .from("leads")
            .delete()
            .eq("owner_id", ownerId)
            .eq("id", leadId);
          if (!error) removedLeads += 1;
        }
      }
      return removedLeads;
    },
    revertStrandedLeads: async (ownerId, leadIds) => {
      if (!supabaseServer || leadIds.length === 0) return 0;
      let reverted = 0;
      for (const leadId of leadIds) {
        const [{ data: remainingMsgs }, { data: leadRow }] = await Promise.all([
          supabaseServer
            .from("messages")
            .select("id, kind, status")
            .eq("owner_id", ownerId)
            .eq("lead_id", leadId)
            .eq("kind", "initial")
            .limit(50),
          supabaseServer
            .from("leads")
            .select("id, status")
            .eq("owner_id", ownerId)
            .eq("id", leadId)
            .maybeSingle(),
        ]);
        const hasLiveInitial = ((remainingMsgs ?? []) as Array<{ status?: unknown }>).some(
          (row) => !["cancelled", "failed"].includes(String(row.status ?? "")),
        );
        const status = String((leadRow as { status?: unknown } | null)?.status ?? "");
        // Deleting the only draft must not leave "Email drafted" behind:
        // the prospect is qualified and needs a (re)written email.
        if (hasLiveInitial || !["email_generated", "approved"].includes(status)) continue;
        const { error } = await supabaseServer
          .from("leads")
          .update({ status: "qualified" } as never)
          .eq("owner_id", ownerId)
          .eq("id", leadId)
          .in("status", ["email_generated", "approved"]);
        if (!error) reverted += 1;
      }
      return reverted;
    },
    writeAudit: async (ownerId, deletedIds) => {
      if (!supabaseServer || deletedIds.length === 0) return;
      try {
        await supabaseServer.from("audit_logs").insert({
          id: randomId("aud"),
          owner_id: ownerId,
          action: deletedIds.length === 1 ? "message_deleted" : "messages_deleted",
          entity: "message",
          entity_id: deletedIds[0],
          detail: { count: deletedIds.length },
        } as never);
      } catch {
        /* best-effort */
      }
    },
  };
}

function depsForRun(): DeleteEmailsDeps {
  return { ...defaultDeps(), ...(testDeps ?? {}) };
}

/**
 * Permanently delete one or more emails (and clean up referencing autopilot queue
 * rows, open-tracking rows, and Studio cards) scoped strictly to `ownerId`.
 */
export async function permanentlyDeleteMessages(input: {
  ownerId: string;
  messageIds: string[];
  deleteUncontactableLead?: boolean;
}): Promise<PermanentlyDeleteResult> {
  const uniqueIds = Array.from(
    new Set((input.messageIds ?? []).map((id) => String(id ?? "").trim()).filter(Boolean)),
  );
  if (uniqueIds.length === 0) {
    return { ok: true, deletedIds: [], deletedCount: 0, deletedLeadCount: 0, revertedLeadCount: 0 };
  }

  const deps = depsForRun();
  // Always resolve affected leads: deletion must reconcile lead status
  // even when the lead itself is kept.
  const leadIds = Array.from(
    new Set(
      (await deps.loadMessageLeadIds(input.ownerId, uniqueIds))
        .map((row) => row.lead_id)
        .filter((v): v is string => Boolean(v)),
    ),
  );

  // Delete child/queue references first so foreign keys never block row removal.
  for (let i = 0; i < uniqueIds.length; i += 100) {
    const chunk = uniqueIds.slice(i, i + 100);
    await deps.deleteAutopilotRefs(input.ownerId, chunk);
    await deps.deleteOpenEvents(input.ownerId, chunk);
  }

  const deletedIds: string[] = [];
  for (let i = 0; i < uniqueIds.length; i += 100) {
    const chunk = uniqueIds.slice(i, i + 100);
    const removed = await deps.deleteMessagesRows(input.ownerId, chunk);
    deletedIds.push(...removed);
  }

  await deps.pruneStudioItems(input.ownerId, deletedIds.length ? deletedIds : uniqueIds);
  const deletedLeadCount =
    input.deleteUncontactableLead && leadIds.length > 0
      ? await deps.cleanupUncontactableLeads(input.ownerId, leadIds)
      : 0;
  const revertedLeadCount =
    leadIds.length > 0 ? await deps.revertStrandedLeads(input.ownerId, leadIds) : 0;
  await deps.writeAudit(input.ownerId, deletedIds);

  return {
    ok: true,
    deletedIds,
    deletedCount: deletedIds.length,
    deletedLeadCount,
    revertedLeadCount,
  };
}
