import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  COMPOSE_BATCH_DEFAULT,
  COMPOSE_BATCH_MAX,
  normalizeComposeLimit,
} from "./compose-batch";
import { leadCleanupVerdict, summarizeLeadCleanup } from "./lead-cleanup";
import {
  __configureBulkDeleteDepsForTests,
  bulkDeleteCleanupLeads,
} from "./bulk-delete-leads-server";
import { isConfirmationRequired } from "./agent-meta";
import { isOperatorCreationTool, operatorCreationDecision } from "./operator-creation-guard";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("bulk write defaults to a safe large batch, never 2", () => {
  assert.equal(COMPOSE_BATCH_DEFAULT, 25);
  assert.equal(normalizeComposeLimit(undefined), 25);
  assert.equal(normalizeComposeLimit(2), 2);
  assert.equal(normalizeComposeLimit(121), 121);
  assert.equal(normalizeComposeLimit(10_000), COMPOSE_BATCH_MAX);
  const research = read("app/research/page.tsx");
  assert.doesNotMatch(research, /Write next 2/);
  assert.match(research, /Write all qualified emails/);
  assert.match(research, /composeProgress/);
  assert.match(research, /Stop after current emails/);
  assert.match(read("app/campaigns/page.tsx"), /Write next 25 emails" limit=\{25\}/);
  const pipeline = read("lib/pipeline-client.ts");
  assert.match(pipeline, /onProgress/);
  assert.match(pipeline, /shouldStop/);
});

function lead(patch: Record<string, unknown>) {
  return {
    id: "l1",
    business: "Grace Church",
    email: "office@grace.example",
    email_norm: "office@grace.example",
    email_verified: true,
    status: "qualified",
    score: 90,
    score_reason: null,
    ...patch,
  } as never;
}

test("cleanup scope is proven disqualified/suppressed/invalid only", () => {
  assert.equal(
    leadCleanupVerdict(lead({ status: "suppressed" })).category,
    "suppressed",
  );
  assert.equal(
    leadCleanupVerdict(lead({ status: "qualified" }), ["office@grace.example"]).category,
    "suppressed",
  );
  assert.equal(
    leadCleanupVerdict(
      lead({ email_verified: false, email_verification_state: "invalid", email_verification_email: "office@grace.example" }),
    ).category,
    "invalid",
  );
  // Competitor / exclusion disqualification with a concrete reason: proven.
  assert.equal(
    leadCleanupVerdict(
      lead({
        status: "disqualified",
        score: 0,
        score_reason: {
          category: "not_qualified",
          kill_switch_triggered: true,
          disqualification_reason: "Competitor church-website vendor, excluded from outreach",
        },
      }),
    ).category,
    "disqualified",
  );
  // Thin / infrastructure disqualification: kept for re-research.
  assert.equal(
    leadCleanupVerdict(
      lead({
        status: "disqualified",
        score: 0,
        score_reason: {
          category: "not_qualified",
          disqualification_reason: "Insufficient verifiable research — manual audit needed",
        },
      }),
    ).eligible,
    false,
  );
  assert.equal(
    leadCleanupVerdict(
      lead({
        status: "disqualified",
        score: 0,
        score_reason: { category: "not_qualified", disqualification_reason: "Provider quota timeout" },
      }),
    ).eligible,
    false,
  );
  // Unverifiable / qualified: never bulk-deleted.
  assert.equal(
    leadCleanupVerdict(
      lead({ status: "needs_contact", email_verified: false, email_verification_state: "unverifiable", email_verification_email: "office@grace.example" }),
    ).eligible,
    false,
  );
  assert.equal(leadCleanupVerdict(lead({})).eligible, false);
  const summary = summarizeLeadCleanup([
    lead({ id: "a", status: "suppressed" }),
    lead({ id: "b" }),
  ]);
  assert.equal(summary.total, 1);
  assert.equal(summary.counts.suppressed, 1);
});

test("bulk delete server re-classifies owner-scoped ids and skips unproven", async () => {
  const deleted: string[] = [];
  __configureBulkDeleteDepsForTests({
    loadLeads: async (ownerId, ids) => {
      assert.equal(ownerId, "owner-1");
      return [
        lead({ id: "gone", status: "suppressed" }),
        lead({ id: "kept", status: "qualified" }),
        lead({
          id: "thin",
          status: "disqualified",
          score: 0,
          score_reason: { category: "not_qualified", disqualification_reason: "Thin data, manual audit needed" },
        }),
      ].filter((row: { id: string }) => ids.includes(row.id)) as never;
    },
    loadSuppressedEmails: async () => [],
    deleteLead: async (_ownerId, leadId) => {
      deleted.push(leadId);
    },
  });
  try {
    const result = await bulkDeleteCleanupLeads({
      ownerId: "owner-1",
      leadIds: ["gone", "kept", "thin", "other-owner-id"],
    });
    assert.deepEqual(deleted, ["gone"]);
    assert.equal(result.deleted, 1);
    assert.equal(result.counts.suppressed, 1);
    assert.equal(result.skipped.length, 3);
  } finally {
    __configureBulkDeleteDepsForTests(null);
  }
  const route = read("app/api/leads/bulk-delete/route.ts");
  assert.match(route, /verifyRequest/);
  assert.match(route, /user\.ownerId/);
  const leadsPage = read("app/leads/page.tsx");
  assert.match(leadsPage, /Delete proven-unfit prospects/);
  assert.match(leadsPage, /bulkDeleteCleanupLeads/);
});

test("operator cannot create leads/campaigns without explicit user request", () => {
  const processing = "Research, qualify, write, Gatekeeper and schedule all prospects in that campaign. Delete any with issues.";
  assert.equal(operatorCreationDecision({ kind: "lead", userText: processing, args: { business: "Church Website Co" } }).allowed, false);
  assert.equal(operatorCreationDecision({ kind: "campaign", userText: processing }).allowed, false);
  assert.equal(operatorCreationDecision({ kind: "import", userText: processing }).allowed, false);
  assert.equal(operatorCreationDecision({ kind: "discovery_save", userText: processing }).allowed, false);
  assert.equal(operatorCreationDecision({ kind: "lead", userText: "Add Grace Church, office@grace.example, as a lead", args: { business: "Grace Church", email: "office@grace.example" } }).allowed, true);
  assert.equal(operatorCreationDecision({ kind: "campaign", userText: "Create a new campaign for churches in Ohio" }).allowed, true);
  assert.equal(operatorCreationDecision({ kind: "import", userText: "Import prospects from this sheet" }).allowed, true);
  assert.equal(operatorCreationDecision({ kind: "discovery_save", userText: "Find churches in Ohio and add them to leads" }).allowed, true);
  assert.equal(operatorCreationDecision({ kind: "lead", userText: "Do not add new leads, just schedule existing ones" }).allowed, false);
  assert.equal(isOperatorCreationTool("plan_and_create_campaign", { auto_create: false }), null);
  assert.equal(isOperatorCreationTool("discover_prospects", { save_to_leads: false }), null);
  // Creation tools also require confirmation when confirmations are on.
  assert.equal(isConfirmationRequired("add_lead", { business: "Acme" }), true);
  assert.equal(isConfirmationRequired("plan_and_create_campaign", {}), true);
  assert.equal(isConfirmationRequired("plan_and_create_campaign", { auto_create: false }), false);
  assert.equal(isConfirmationRequired("discover_prospects", { save_to_leads: true }), true);
  assert.equal(isConfirmationRequired("discover_prospects", {}), false);
  const executor = read("lib/agent-executor.ts");
  assert.match(executor, /operatorCreationDecision/);
  assert.match(executor, /blocked_creation/);
});
