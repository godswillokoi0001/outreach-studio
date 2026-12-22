import assert from "node:assert/strict";
import test from "node:test";
import { composeQueueDiagnostics, selectComposeQueue } from "./compose-batch";
import { qualifyQueueDiagnostics } from "./qualify-batch";
import type { Lead } from "./types";

function lead(partial: Partial<Lead>): Lead {
  return {
    id: "l1",
    campaign_id: "c1",
    email: "office@church.example",
    email_norm: "office@church.example",
    email_verified: true,
    status: "qualified",
    score: 90,
    ...partial,
  } as Lead;
}

test("150 Email-drafted leads with no draft are regenerable, not Write 0", () => {
  const leads: Lead[] = [];
  const messages: { lead_id: string; campaign_id: string; kind: "initial"; status: "sent" | "scheduled" | "pending_approval" | "failed"; to_email: string }[] = [];
  // 94 with live initial emails (sent/scheduled/pending).
  for (let i = 0; i < 94; i++) {
    leads.push(lead({ id: `has-${i}`, email: `has${i}@church.example`, email_norm: `has${i}@church.example`, status: "email_generated" }));
    messages.push({ lead_id: `has-${i}`, campaign_id: "c1", kind: "initial" as const, status: (i % 2 ? "sent" : "scheduled") as "sent" | "scheduled", to_email: `has${i}@church.example` });
  }
  // 150 marked Email drafted, draft deleted (held/failed cleanup).
  for (let i = 0; i < 150; i++) {
    leads.push(lead({ id: `missing-${i}`, email: `missing${i}@church.example`, email_norm: `missing${i}@church.example`, status: "email_generated" }));
  }
  const queue = selectComposeQueue({ leads, messages, campaignId: "c1", limit: 200 });
  assert.equal(queue.length, 150);
  assert.ok(queue.every((l) => l.id.startsWith("missing-")));
  const d = composeQueueDiagnostics({ leads, messages, campaignId: "c1", limit: 200 });
  assert.equal(d.queue, 150);
  assert.equal(d.missingDrafts, 150);
  assert.match(d.summary, /will be regenerated/);
});

test("shared inbox: sibling with live draft blocks regeneration, no duplicates", () => {
  const leads = [
    lead({ id: "a", status: "email_generated" }),
    lead({ id: "b", status: "email_generated" }), // same inbox
    lead({ id: "c", email: "other@church.example", email_norm: "other@church.example", status: "approved" }),
  ];
  const messages = [
    { lead_id: "a", campaign_id: "c1", kind: "initial" as const, status: "pending_approval" as const, to_email: "office@church.example" },
  ];
  const queue = selectComposeQueue({ leads, messages, campaignId: "c1", limit: 10 });
  assert.deepEqual(queue.map((l) => l.id), ["c"]); // approved-but-missing regenerates
});

test("failed/cancelled-only draft regenerates; sent never does", () => {
  const leads = [
    lead({ id: "failed", status: "email_generated" }),
    lead({ id: "sent", email: "s@church.example", email_norm: "s@church.example", status: "sent" as const }),
  ];
  const messages = [
    { lead_id: "failed", campaign_id: "c1", kind: "initial" as const, status: "failed" as const, to_email: "office@church.example" },
    { lead_id: "sent", campaign_id: "c1", kind: "initial" as const, status: "sent" as const, to_email: "s@church.example" },
  ];
  assert.deepEqual(
    selectComposeQueue({ leads, messages, campaignId: "c1", limit: 10 }).map((l) => l.id),
    ["failed"],
  );
});

test("qualify blocker diagnostics partition without overlap", () => {
  const scored = (score: number) => ({ category: "low", score }) as Lead["score_reason"];
  const leads = [
    lead({ id: "below", status: "researched", score: 50, score_reason: scored(50), research_at: "2026-12-22T00:00:00Z", research_ok: true }),
    lead({ id: "vincomplete", status: "needs_research", research_at: "2026-12-22T00:00:00Z", research_ok: false }),
    lead({ id: "uresearched", status: "researched", email_verified: false, research_at: "2026-12-22T00:00:00Z", research_ok: true }),
    lead({ id: "uincomplete", status: "needs_contact", email_verified: false, research_at: null, research_ok: false }),
    lead({ id: "progressed", status: "email_generated", research_ok: false }),
  ];
  const d = qualifyQueueDiagnostics({ leads, campaignId: "c1", minScoreForLead: () => 75 });
  const total =
    d.readyToScore + d.alreadyScoredBelowMinimum + d.alreadyScoredAtOrAboveMinimum +
    d.verifiedNeedsResearch + d.verifiedNotResearched + d.unverifiedResearched +
    d.unverifiedNeedsResearch;
  assert.equal(total, 4); // progressed excluded, nobody counted twice
  assert.equal(d.unverifiedNeedsResearch, 1);
});
