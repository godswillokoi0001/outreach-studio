/**
 * Duplicate-draft prevention, keyed by recipient inbox — not lead row.
 *
 * Live bug (2026-12-21): the same church inbox had 3-5 held drafts because
 * research created one lead row per role (Senior Pastor, Church Office, …)
 * and every row was drafted separately. The old queue check only asked
 * "does THIS lead already have a draft?", so sibling rows for the same
 * email each produced their own draft.
 *
 * The dedupe key is owner + campaign + normalized recipient email + kind +
 * step. A live (non-cancelled, non-failed) draft for that key — on any lead
 * row — blocks creating another one.
 */

export interface DedupeLeadLike {
  id: string;
  campaign_id?: string | null;
  email?: string | null;
  email_norm?: string | null;
  contact_name?: string | null;
  contact_name_verified?: boolean | null;
  score?: number | null;
  status?: string | null;
}

export interface DedupeMessageLike {
  id?: string;
  lead_id: string;
  campaign_id?: string | null;
  kind: string;
  step?: number | null;
  status: string;
  to_email?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export function normalizeRecipientEmail(raw: string | null | undefined): string | null {
  const email = String(raw ?? "").trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) ? email : null;
}

export function leadRecipientEmail(lead: DedupeLeadLike): string | null {
  return normalizeRecipientEmail(lead.email_norm) ?? normalizeRecipientEmail(lead.email);
}

export function draftDedupeKey(input: {
  ownerId?: string | null;
  campaignId?: string | null;
  email: string | null | undefined;
  kind: string;
  step?: number | null;
}): string | null {
  const email = normalizeRecipientEmail(input.email);
  if (!email) return null;
  return [
    String(input.ownerId ?? ""),
    String(input.campaignId ?? ""),
    email,
    input.kind,
    String(input.step ?? 1),
  ].join("|");
}

export function isLiveDraftStatus(status: string): boolean {
  return status !== "cancelled" && status !== "failed";
}

/**
 * Keys that already have a live draft, resolving each message's recipient
 * through its lead row when `to_email` was never stamped (drafts are created
 * without one). Messages whose lead is unknown and carry no `to_email`
 * cannot be keyed and are ignored here; the per-lead check still covers them.
 */
export function liveDraftKeys(input: {
  leads: DedupeLeadLike[];
  messages: DedupeMessageLike[];
  ownerId?: string | null;
}): Map<string, DedupeMessageLike> {
  const leadById = new Map(input.leads.map((lead) => [lead.id, lead]));
  const keys = new Map<string, DedupeMessageLike>();
  for (const message of input.messages) {
    if (!isLiveDraftStatus(message.status)) continue;
    const lead = leadById.get(message.lead_id);
    const email =
      normalizeRecipientEmail(message.to_email) ?? (lead ? leadRecipientEmail(lead) : null);
    const key = draftDedupeKey({
      ownerId: input.ownerId,
      campaignId: message.campaign_id ?? lead?.campaign_id ?? null,
      email,
      kind: message.kind,
      step: message.step ?? 1,
    });
    if (key && !keys.has(key)) keys.set(key, message);
  }
  return keys;
}

export interface DuplicateDraftSkip {
  lead: DedupeLeadLike;
  email: string;
  reason: string;
}

/**
 * Which of `candidates` (in queue order) must be skipped because a live
 * draft already exists for their inbox, or an earlier candidate for the
 * same inbox is already queued. The first candidate per inbox wins; callers
 * should order candidates so the best record (verified name, higher score)
 * comes first — see `collapseSharedInboxCandidates`.
 */
export function duplicateDraftSkips(input: {
  candidates: DedupeLeadLike[];
  leads: DedupeLeadLike[];
  messages: DedupeMessageLike[];
  ownerId?: string | null;
  kind?: string;
  step?: number;
}): DuplicateDraftSkip[] {
  const kind = input.kind ?? "initial";
  const step = input.step ?? 1;
  const taken = liveDraftKeys({ leads: input.leads, messages: input.messages, ownerId: input.ownerId });
  const skips: DuplicateDraftSkip[] = [];
  for (const lead of input.candidates) {
    const email = leadRecipientEmail(lead);
    if (!email) continue;
    const key = draftDedupeKey({
      ownerId: input.ownerId,
      campaignId: lead.campaign_id ?? null,
      email,
      kind,
      step,
    });
    if (!key) continue;
    if (taken.has(key)) {
      skips.push({
        lead,
        email,
        reason: `Skipped duplicate draft: ${email} already has a live ${kind} draft in this campaign (another prospect record for the same inbox).`,
      });
    } else {
      // Reserve the key so a sibling row later in this same batch is skipped.
      taken.set(key, { lead_id: lead.id, kind, step, status: "pending_approval" });
    }
  }
  return skips;
}

/**
 * Collapse shared-inbox candidates to their best representative (verified
 * contact name beats unverified, then higher score), keeping the position
 * of the group's first occurrence so overall queue order is unchanged.
 * Candidates without a usable email are never collapsed.
 */
export function collapseSharedInboxCandidates<T extends DedupeLeadLike>(leads: T[]): T[] {
  const bestByKey = new Map<string, { lead: T; index: number }>();
  leads.forEach((lead, index) => {
    const key = draftDedupeKey({
      campaignId: lead.campaign_id ?? null,
      email: leadRecipientEmail(lead),
      kind: "initial",
      step: 1,
    });
    if (!key) return;
    const current = bestByKey.get(key);
    if (!current) {
      bestByKey.set(key, { lead, index });
      return;
    }
    const better =
      Number(lead.contact_name_verified === true) >
        Number(current.lead.contact_name_verified === true) ||
      (lead.contact_name_verified === true) ===
        (current.lead.contact_name_verified === true) &&
        (lead.score ?? -1) > (current.lead.score ?? -1);
    if (better) bestByKey.set(key, { lead, index: current.index });
  });
  const emitted = new Set<string>();
  const out: T[] = [];
  leads.forEach((lead, index) => {
    const key = draftDedupeKey({
      campaignId: lead.campaign_id ?? null,
      email: leadRecipientEmail(lead),
      kind: "initial",
      step: 1,
    });
    if (!key) {
      out.push(lead);
      return;
    }
    if (emitted.has(key)) return;
    const best = bestByKey.get(key);
    if (best && best.index === index) {
      emitted.add(key);
      out.push(best.lead);
    }
  });
  return out;
}

export interface DuplicateDraftGroup {
  key: string;
  email: string;
  campaignId: string | null;
  kind: string;
  step: number;
  messages: DedupeMessageLike[];
  /** Newest live draft — the one to keep when cleaning up existing dupes. */
  keep: DedupeMessageLike;
  remove: DedupeMessageLike[];
}

/** Group existing live drafts that collide on the dedupe key (for cleanup guidance). */
export function findDuplicateDraftGroups(input: {
  leads: DedupeLeadLike[];
  messages: DedupeMessageLike[];
  ownerId?: string | null;
}): DuplicateDraftGroup[] {
  const leadById = new Map(input.leads.map((lead) => [lead.id, lead]));
  const groups = new Map<string, DuplicateDraftGroup>();
  for (const message of input.messages) {
    if (!isLiveDraftStatus(message.status)) continue;
    const lead = leadById.get(message.lead_id);
    const email =
      normalizeRecipientEmail(message.to_email) ?? (lead ? leadRecipientEmail(lead) : null);
    if (!email) continue;
    const campaignId = message.campaign_id ?? lead?.campaign_id ?? null;
    const step = message.step ?? 1;
    const key = draftDedupeKey({
      ownerId: input.ownerId,
      campaignId,
      email,
      kind: message.kind,
      step,
    });
    if (!key) continue;
    const group = groups.get(key) ?? {
      key,
      email,
      campaignId,
      kind: message.kind,
      step,
      messages: [],
      keep: message,
      remove: [],
    };
    group.messages.push(message);
    groups.set(key, group);
  }
  const dupes: DuplicateDraftGroup[] = [];
  for (const group of groups.values()) {
    if (group.messages.length < 2) continue;
    const sorted = [...group.messages].sort((a, b) =>
      String(b.updated_at ?? b.created_at ?? "").localeCompare(
        String(a.updated_at ?? a.created_at ?? ""),
      ),
    );
    group.keep = sorted[0];
    group.remove = sorted.slice(1);
    dupes.push(group);
  }
  return dupes;
}
