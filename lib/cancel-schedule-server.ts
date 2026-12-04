/**
 * Cancel scheduled sends cleanly and recover any legacy `cancelled` rows back
 * to `approved` (with `scheduled_for` and locks cleared, preserving verified
 * `subject`, `body`, and `to_email`).
 */

import { supabaseServer } from "./supabase-server";
import type { Message } from "./types";

export interface CancelledMessageRow {
  id: string;
  lead_id: string;
  status: Message["status"];
  subject: string | null;
  body: string | null;
  to_email: string | null;
  approved_at: string | null;
  scheduled_for: string | null;
}

export interface CancelScheduleDeps {
  loadMessages: (ownerId: string, ids?: string[]) => Promise<CancelledMessageRow[]>;
  updateMessageToApproved: (
    ownerId: string,
    id: string,
    patch: Record<string, unknown>,
  ) => Promise<CancelledMessageRow | null>;
  updateLeadToApproved: (ownerId: string, leadId: string, nowIso: string) => Promise<void>;
  now?: () => Date;
}

let testDeps: Partial<CancelScheduleDeps> | null = null;

export function __configureCancelScheduleDepsForTests(deps: Partial<CancelScheduleDeps> | null): void {
  testDeps = deps;
}

function defaultDeps(): CancelScheduleDeps {
  return {
    loadMessages: async (ownerId, ids) => {
      if (!supabaseServer) {
        throw new Error("Supabase is not configured on this deployment.");
      }
      let query = supabaseServer
        .from("messages")
        .select("id, lead_id, status, subject, body, to_email, approved_at, scheduled_for")
        .eq("owner_id", ownerId)
        .neq("kind", "followup")
        .lte("step", 1)
        .in("status", ["scheduled", "cancelled"]);
      if (ids && ids.length > 0) {
        query = query.in("id", ids);
      }
      const { data, error } = await query;
      if (error) throw new Error(`Could not load messages: ${error.message}`);
      return ((data ?? []) as Record<string, unknown>[]).map((row) => ({
        id: String(row.id ?? ""),
        lead_id: String(row.lead_id ?? ""),
        status: String(row.status ?? "") as Message["status"],
        subject: row.subject === null || row.subject === undefined ? null : String(row.subject),
        body: row.body === null || row.body === undefined ? null : String(row.body),
        to_email: row.to_email === null || row.to_email === undefined ? null : String(row.to_email),
        approved_at: row.approved_at ? String(row.approved_at) : null,
        scheduled_for: row.scheduled_for ? String(row.scheduled_for) : null,
      }));
    },
    updateMessageToApproved: async (ownerId, id, patch) => {
      if (!supabaseServer) return null;
      const candidate = { ...patch };
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const { data, error } = await supabaseServer
          .from("messages")
          .update(candidate as never)
          .eq("owner_id", ownerId)
          .eq("id", id)
          .in("status", ["scheduled", "cancelled"])
          .select("id, lead_id, status, subject, body, to_email, approved_at, scheduled_for")
          .maybeSingle();
        if (!error) {
          if (!data) return null;
          const row = data as Record<string, unknown>;
          return {
            id: String(row.id ?? ""),
            lead_id: String(row.lead_id ?? ""),
            status: String(row.status ?? "approved") as Message["status"],
            subject: row.subject === null || row.subject === undefined ? null : String(row.subject),
            body: row.body === null || row.body === undefined ? null : String(row.body),
            to_email: row.to_email === null || row.to_email === undefined ? null : String(row.to_email),
            approved_at: row.approved_at ? String(row.approved_at) : null,
            scheduled_for: row.scheduled_for ? String(row.scheduled_for) : null,
          };
        }
        const match = /column\s+"?([a-zA-Z0-9_]+)"?\s+does not exist/i.exec(error.message ?? "");
        const missing = match?.[1];
        if (missing && missing in candidate) {
          delete candidate[missing];
          continue;
        }
        throw new Error(`Could not cancel schedule: ${error.message}`);
      }
      return null;
    },
    updateLeadToApproved: async (ownerId, leadId, nowIso) => {
      if (!supabaseServer || !leadId) return;
      await supabaseServer
        .from("leads")
        .update({ status: "approved", updated_at: nowIso } as never)
        .eq("owner_id", ownerId)
        .eq("id", leadId)
        .in("status", ["scheduled", "cancelled", "email_generated"]);
    },
    now: () => new Date(),
  };
}

export interface CancelScheduleOutcome {
  ok: true;
  updatedIds: string[];
  updatedMessages: CancelledMessageRow[];
  info: string;
}

export async function cancelScheduledOrCancelledMessages(input: {
  ownerId: string;
  messageIds?: string[];
  recoverAllCancelled?: boolean;
}): Promise<CancelScheduleOutcome> {
  const deps: CancelScheduleDeps = { ...defaultDeps(), ...(testDeps ?? {}) };
  const nowIso = (deps.now ? deps.now() : new Date()).toISOString();
  const explicitIds = Array.isArray(input.messageIds)
    ? Array.from(new Set(input.messageIds.map((id) => String(id ?? "").trim()).filter(Boolean)))
    : undefined;

  if (!explicitIds?.length && !input.recoverAllCancelled) {
    return { ok: true, updatedIds: [], updatedMessages: [], info: "No scheduled or canceled emails selected." };
  }

  const rows = await deps.loadMessages(input.ownerId, explicitIds);
  const targets = rows.filter(
    (row) =>
      (row.status === "scheduled" || row.status === "cancelled") &&
      (!explicitIds || explicitIds.includes(row.id)),
  );

  const updatedMessages: CancelledMessageRow[] = [];
  const leadIds = new Set<string>();

  for (const row of targets) {
    const updated = await deps.updateMessageToApproved(input.ownerId, row.id, {
      status: "approved",
      scheduled_for: null,
      schedule_timezone: null,
      schedule_reason: null,
      processing_started_at: null,
      approved_at: row.approved_at || nowIso,
      updated_at: nowIso,
    });
    if (updated) {
      updatedMessages.push(updated);
      if (updated.lead_id) leadIds.add(updated.lead_id);
    }
  }

  for (const leadId of leadIds) {
    await deps.updateLeadToApproved(input.ownerId, leadId, nowIso).catch(() => undefined);
  }

  const count = updatedMessages.length;
  return {
    ok: true,
    updatedIds: updatedMessages.map((m) => m.id),
    updatedMessages,
    info:
      count === 0
        ? "No scheduled or canceled emails needed moving."
        : count === 1
          ? "Schedule canceled — moved back to Approved."
          : `${count} schedules canceled — moved back to Approved.`,
  };
}
