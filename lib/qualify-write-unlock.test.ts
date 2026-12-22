import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { qualifyQueueDiagnostics, selectQualifyQueue } from "./qualify-batch";
import { composeQueueDiagnostics } from "./compose-batch";
import type { Lead } from "./types";

const lead = (patch: Partial<Lead>): Lead => ({
  id: "l1", campaign_id: "c1", business: "Church", contact_name: null, role: null,
  email: "info@church.org", email_norm: "info@church.org", website: null, phone: null,
  location: null, industry: null, notes: null, extra: null, email_verified: true,
  do_not_contact: false, source: null, source_ref: null, sheet_row: null,
  status: "researched", score: null, priority: null, score_reason: null,
  research: null, research_at: "2026-12-21T00:00:00Z", research_ok: true,
  manual_research: null, last_contacted_at: null,
  created_at: "2026-12-21T00:00:00Z", updated_at: "2026-12-21T00:00:00Z", ...patch,
} as Lead);
const scored = (score:number) => ({ score, category: score>=80?"high":score>=65?"medium":"low" } as never);

test("below-threshold scored leads do not starve newly verified queue", () => {
  const leads=[lead({id:"old",score:60,score_reason:scored(60)}),lead({id:"new"})];
  assert.deepEqual(selectQualifyQueue({leads,campaignId:"c1",minScoreForLead:()=>75,limit:3}).map(l=>l.id),["new"]);
  const d=qualifyQueueDiagnostics({leads,campaignId:"c1",minScoreForLead:()=>75});
  assert.equal(d.readyToScore,1); assert.equal(d.alreadyScoredBelowMinimum,1);
  assert.match(d.summary,/already scored below/);
});
test("diagnostics distinguish research/contact blockers",()=>{
  const leads=[lead({id:"a",status:"needs_research",research_ok:false}),lead({id:"b",email_verified:false}),lead({id:"c",status:"queued_research",research_ok:false,research_at:null})];
  const d=qualifyQueueDiagnostics({leads,campaignId:"c1",minScoreForLead:()=>75});
  assert.equal(d.verifiedNeedsResearch,1); assert.equal(d.unverifiedResearched,1); assert.equal(d.verifiedNotResearched,1);
});
test("qualify loads full research detail, not slim list row",()=>{
  const s=readFileSync("lib/pipeline-client.ts","utf8");
  assert.match(s,/getLeadDetail\(uid, queued\.id\)/);
  assert.match(s,/alreadyScored|strandedPasses/);
});
test("verify transitions stranded statuses by research completeness",()=>{
  const s=readFileSync("lib/verify-contacts-server.ts","utf8");
  assert.match(s,/needs_research.*new.*queued_research.*researched/);
  assert.match(s,/assessResearchCompleteness/);
});
test("write zero explains duplicate/already drafted qualified",()=>{
  const leads=[lead({status:"qualified",score:90,score_reason:scored(90)})];
  const d=composeQueueDiagnostics({leads,messages:[{lead_id:"l1",kind:"initial",status:"scheduled"}],campaignId:"c1",limit:2});
  assert.equal(d.queue,0); assert.match(d.summary,/already has a live first email/);
});
