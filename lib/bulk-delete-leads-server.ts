import { DeleteLeadError, permanentlyDeleteLead } from "./delete-lead-server";
import {
  BULK_DELETE_MAX_PER_REQUEST,
  leadCleanupVerdict,
  type CleanupLead,
  type LeadCleanupCategory,
} from "./lead-cleanup";
import { supabaseServer } from "./supabase-server";

/**
 * Bulk delete proven-unfit prospects (disqualified / suppressed / invalid).
 *
 * The client only proposes ids. The server re-reads every lead scoped to
 * the verified owner and re-classifies it with the shared cleanup rules,
 * so a stale or tampered id list can never delete a qualified, unverifiable
 * or thin-research prospect, and never another owner's record. Each delete
 * uses the same cascade as single delete (follow-ups first, lead last).
 */

export interface BulkDeleteSkip {
  leadId: string;
  reason: string;
}

export interface BulkDeleteResult {
  ok: true;
  requested: number;
  deletedIds: string[];
  deleted: number;
  counts: Record<LeadCleanupCategory, number>;
  skipped: BulkDeleteSkip[];
  failures: BulkDeleteSkip[];
}

export interface BulkDeleteDeps {
  loadLeads: (ownerId: string, leadIds: string[]) => Promise<CleanupLead[]>;
  loadSuppressedEmails: (ownerId: string) => Promise<string[]>;
  deleteLead: (ownerId: string, leadId: string) => Promise<void>;
}

let testDeps: Partial<BulkDeleteDeps> | null = null;
export function __configureBulkDeleteDepsForTests(deps: Partial<BulkDeleteDeps> | null): void {
  testDeps = deps;
}

const LEAD_COLUMNS =
  "id, business, email, email_norm, email_verified, email_verified_at, do_not_contact, email_verification_state, email_verification_reason, email_verification_checked_at, email_verification_email, status, score, score_reason, research";

function defaultDeps(): BulkDeleteDeps {
  return {
    loadLeads: async (ownerId, leadIds) => {
      if (!supabaseServer) throw new DeleteLeadError("Supabase is not configured on this deployment.", 503);
      const { data, error } = await supabaseServer
        .from("leads")
        .select(LEAD_COLUMNS)
        .eq("owner_id", ownerId)
        .in("id", leadIds)
        .limit(BULK_DELETE_MAX_PER_REQUEST);
      if (error) {
        // Pre-migration databases lack the verdict columns; retry without
        // them (research JSON remains the fallback inside the classifier).
        if (/email_verification|schema cache|column/i.test(error.message)) {
          const retry = await supabaseServer
            .from("leads")
            .select("id, business, email, email_norm, email_verified, email_verified_at, do_not_contact, status, score, score_reason, research")
            .eq("owner_id", ownerId)
            .in("id", leadIds)
            .limit(BULK_DELETE_MAX_PER_REQUEST);
          if (retry.error) throw new Error(`Could not read prospects: ${retry.error.message}`);
          return (retry.data ?? []) as unknown as CleanupLead[];
        }
        throw new Error(`Could not read prospects: ${error.message}`);
      }
      return (data ?? []) as unknown as CleanupLead[];
    },
    loadSuppressedEmails: async (ownerId) => {
      if (!supabaseServer) return [];
      const { data, error } = await supabaseServer
        .from("suppressions")
        .select("email")
        .eq("owner_id", ownerId)
        .limit(5000);
      if (error) throw new Error(`Could not read suppressions: ${error.message}`);
      return ((data ?? []) as Array<{ email?: unknown }>)
        .map((row) => String(row.email ?? "").trim().toLowerCase())
        .filter(Boolean);
    },
    deleteLead: async (ownerId, leadId) => {
      await permanentlyDeleteLead({ ownerId, leadId });
    },
  };
}

export async function bulkDeleteCleanupLeads(input: {
  ownerId: string;
  leadIds: unknown;
}): Promise<BulkDeleteResult> {
  const ownerId = String(input.ownerId ?? "").trim();
  if (!ownerId) throw new DeleteLeadError("Sign in to delete prospects.", 401);
  const requestedIds = Array.from(
    new Set(
      (Array.isArray(input.leadIds) ? input.leadIds : [])
        .map((id) => String(id ?? "").trim())
        .filter(Boolean),
    ),
  );
  if (requestedIds.length === 0) {
    throw new DeleteLeadError("Select at least one prospect to delete.", 400);
  }
  if (requestedIds.length > BULK_DELETE_MAX_PER_REQUEST) {
    throw new DeleteLeadError(
      `Delete at most ${BULK_DELETE_MAX_PER_REQUEST} prospects per request; the list is processed in batches.`,
      400,
    );
  }

  const deps: BulkDeleteDeps = { ...defaultDeps(), ...(testDeps ?? {}) };
  const [leads, suppressedEmails] = await Promise.all([
    deps.loadLeads(ownerId, requestedIds),
    deps.loadSuppressedEmails(ownerId),
  ]);
  const byId = new Map(leads.map((lead) => [String(lead.id ?? ""), lead]));
  const suppressed = new Set(suppressedEmails);

  const deletedIds: string[] = [];
  const skipped: BulkDeleteSkip[] = [];
  const failures: BulkDeleteSkip[] = [];
  const counts: Record<LeadCleanupCategory, number> = {
    invalid: 0,
    suppressed: 0,
    disqualified: 0,
  };

  for (const leadId of requestedIds) {
    const lead = byId.get(leadId);
    if (!lead) {
      skipped.push({ leadId, reason: "Not found in your account; nothing was deleted." });
      continue;
    }
    const verdict = leadCleanupVerdict(lead, suppressed);
    if (!verdict.eligible || !verdict.category) {
      skipped.push({
        leadId,
        reason:
          "Not proven disqualified, suppressed or invalid, so it was kept. Thin-research and unverifiable prospects are never bulk-deleted.",
      });
      continue;
    }
    try {
      await deps.deleteLead(ownerId, leadId);
      deletedIds.push(leadId);
      counts[verdict.category] += 1;
    } catch (err) {
      failures.push({
        leadId,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    ok: true,
    requested: requestedIds.length,
    deletedIds,
    deleted: deletedIds.length,
    counts,
    skipped,
    failures,
  };
}
