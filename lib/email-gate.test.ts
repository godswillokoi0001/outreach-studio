import { test } from "node:test";
import assert from "node:assert/strict";
import { assessEmailGate, countEmailGate, hasVerifiedEmail } from "./email-gate";
import { needsContactQualification, statusAfterQualification } from "./qualification";
import { countLeadBuckets, leadQualificationBucket } from "./lead-counts";
import { selectComposeQueue } from "./compose-batch";
import type { Lead } from "./types";

const lead = (over: Partial<Lead>): Lead => ({
  id: "l1", campaign_id: "c1", business: "Grace Church", contact_name: null,
  role: null, email: "office@gracechurch.org", email_norm: "office@gracechurch.org",
  website: null, phone: null, location: null, industry: null, notes: null,
  extra: null, source: null, source_ref: null, sheet_row: null,
  status: "researched", score: 80, priority: "high", score_reason: null,
  research: null, research_at: "2026-12-21T00:00:00Z", research_ok: true,
  manual_research: null, last_contacted_at: null,
  created_at: "2026-12-21T00:00:00Z", updated_at: "2026-12-21T00:00:00Z", ...over,
});

test("email gate: only evidence-verified addresses proceed; role inbox ok when verified", () => {
  assert.equal(hasVerifiedEmail(lead({ email_verified: true })), true);
  assert.equal(hasVerifiedEmail(lead({ email_verified: false })), false);
  assert.equal(hasVerifiedEmail(lead({ email_verified: null })), false);
  assert.equal(hasVerifiedEmail(lead({ email: null, email_norm: null, email_verified: true })), false);
  assert.equal(hasVerifiedEmail(lead({ email: "x@mailinator.com", email_norm: "x@mailinator.com", email_verified: true })), false);
  assert.match(assessEmailGate(lead({ email_verified: false })).reason, /has not been verified yet/);
});

test("gate ordering: unverified -> needs_contact qualification, never disqualified/scored", () => {
  const q = needsContactQualification({ reason: "no verified email", previousScore: 80 });
  assert.equal(q.category, "needs_contact");
  assert.equal(q.kill_switch_triggered, false);
  assert.equal(q.score, 80);
  assert.equal(statusAfterQualification(q, 65), "needs_contact");
});

test("draft queue excludes unverified qualified leads", () => {
  const queue = selectComposeQueue({
    leads: [lead({ id: "a", status: "qualified", email_verified: false }),
            lead({ id: "b", status: "qualified", email_verified: true, email: "hi@b.org", email_norm: "hi@b.org" })],
    messages: [], campaignId: "c1", limit: 10,
  });
  assert.deepEqual(queue.map((l) => l.id), ["b"]);
});

test("counts: qualified only counts verified; verified/needs-contact honest", () => {
  const leads = [
    lead({ id: "a", status: "qualified", email_verified: true }),
    lead({ id: "b", status: "qualified", email_verified: false }),
    lead({ id: "c", status: "needs_contact", email_verified: false }),
    lead({ id: "d", status: "sent", email_verified: false }),
  ];
  assert.equal(leadQualificationBucket(leads[1]), "needs_review");
  const counts = countLeadBuckets(leads);
  assert.equal(counts.qualified, 2); // verified qualified + already sent
  assert.equal(counts.verifiedEmail, 1);
  assert.equal(counts.needsContact, 2);
  assert.deepEqual(countEmailGate(leads), { verifiedEmail: 1, needsContact: 2 });
});
