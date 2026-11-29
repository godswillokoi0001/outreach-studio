import test from "node:test";
import assert from "node:assert/strict";
import {
  bestSendTimeInsight,
  classifyAudienceSchedule,
  evaluateSendTiming,
  nextOptimalSendTime,
  resolveLeadTimezone,
  resolveLeadTimezoneDetail,
  statusForMoment,
  zonedParts,
  AUDIENCE_PROFILES,
} from "./send-timing";

/** 2026-11-29T15:30:00Z — Sunday 9:30 AM in Houston (CST). */
const SUNDAY_0930_HOUSTON = new Date("2026-11-29T15:30:00.000Z");
/** 2026-12-01T16:00:00Z — Tuesday 10:00 AM in Houston (CST). */
const TUESDAY_1000_HOUSTON = new Date("2026-12-01T16:00:00.000Z");

test("timezone resolution follows location, phone, ccTLD then campaign", () => {
  assert.equal(resolveLeadTimezone({ location: "Houston, TX" }), "America/Chicago");
  assert.equal(resolveLeadTimezone({ location: "New York, NY" }), "America/New_York");
  assert.equal(resolveLeadTimezone({ location: "Austin TX" }), "America/Chicago");
  assert.equal(resolveLeadTimezone({ location: "Phoenix, Arizona" }), "America/Phoenix");
  assert.equal(resolveLeadTimezone({ location: "London" }), "Europe/London");
  assert.equal(resolveLeadTimezone({ location: "Manchester, United Kingdom" }), "Europe/London");
  assert.equal(resolveLeadTimezone({ location: "Lagos, Nigeria" }), "Africa/Lagos");
  assert.equal(resolveLeadTimezone({ location: "Sydney NSW" }), "Australia/Sydney");
  assert.equal(resolveLeadTimezone({ location: "Toronto, Ontario" }), "America/Toronto");

  // A name alone is not a place: no guessing.
  assert.equal(resolveLeadTimezone({ business: "Bright Smiles Dental" }), null);

  // Phone area code when the city is ambiguous.
  const byPhone = resolveLeadTimezoneDetail({ phone: "+1 (415) 555-0134" });
  assert.equal(byPhone?.timeZone, "America/Los_Angeles");
  assert.equal(byPhone?.source, "phone_area_code");
  assert.equal(resolveLeadTimezone({ phone: "+44 20 7946 0018" }), "Europe/London");

  // Website ccTLD.
  const byTld = resolveLeadTimezoneDetail({ website: "https://www.stitchstudio.co.uk" });
  assert.equal(byTld?.timeZone, "Europe/London");
  assert.equal(byTld?.source, "website_tld");

  // Campaign target location is the last resort, never a fabricated default.
  assert.equal(
    resolveLeadTimezone({ business: "Northside Church" }, { config: { target_location: "Atlanta, GA" } }),
    "America/New_York",
  );
  assert.equal(resolveLeadTimezone({ location: "Somewhere unclear" }), null);
});

test("audience rhythm classification is keyword based and overridable", () => {
  assert.equal(classifyAudienceSchedule({ business: "Grace Baptist Church" }).key, "church_ministry");
  assert.equal(classifyAudienceSchedule({ industry: "Dental clinic" }).key, "local_service_clinic");
  assert.equal(classifyAudienceSchedule({ industry: "Plumbing & HVAC" }).key, "local_service_clinic");
  assert.equal(classifyAudienceSchedule({ industry: "Coffee shop" }).key, "hospitality_retail");
  assert.equal(classifyAudienceSchedule({ industry: "SaaS software" }).key, "b2b_professional");
  assert.equal(classifyAudienceSchedule({ industry: "Charter school" }).key, "nonprofit_education");
  assert.equal(classifyAudienceSchedule({ industry: "Unknown vertical" }).key, "general");
  assert.equal(
    classifyAudienceSchedule(
      { industry: "Dental clinic" },
      { config: { audience_schedule: "church_ministry" } },
    ).key,
    "church_ministry",
  );
});

test("churches are avoided on Sunday and Monday morning, best Tue-Thu mornings", () => {
  const church = AUDIENCE_PROFILES.church_ministry;
  assert.equal(statusForMoment(church, 0, 9 * 60 + 30), "avoid"); // Sunday service
  assert.equal(statusForMoment(church, 1, 10 * 60), "avoid"); // staff day off
  assert.equal(statusForMoment(church, 2, 10 * 60), "optimal"); // Tuesday mid-morning
  assert.equal(statusForMoment(church, 3, 9 * 60 + 45), "optimal");
  assert.equal(statusForMoment(church, 5, 10 * 60), "optimal"); // Friday secondary
  assert.equal(statusForMoment(church, 4, 21 * 60), "avoid"); // evening
});

test("the next prime window is the prospect's local Tuesday morning", () => {
  const iso = nextOptimalSendTime(
    { location: "Houston, TX", industry: "Church" },
    null,
    SUNDAY_0930_HOUSTON.getTime(),
  );
  assert.equal(iso, "2026-12-01T15:00:00.000Z");
  const local = zonedParts(new Date(iso), "America/Chicago");
  assert.equal(local.weekday, 2);
  assert.equal(local.hour, 9);
  assert.equal(local.minute, 0);
});

test("inside a prime window the schedule means now", () => {
  const iso = nextOptimalSendTime(
    { location: "Houston, TX", industry: "Church" },
    null,
    TUESDAY_1000_HOUSTON.getTime(),
  );
  assert.equal(new Date(iso).getTime(), TUESDAY_1000_HOUSTON.getTime() + 60_000);
});

test("a Sunday batch reads as avoid with the next window in both clocks", () => {
  const evaluation = evaluateSendTiming(
    [
      { location: "Houston, TX", industry: "Baptist Church" },
      { location: "Dallas, TX", industry: "Church" },
    ],
    "America/New_York",
    SUNDAY_0930_HOUSTON,
  );

  assert.equal(evaluation.status, "avoid");
  assert.equal(evaluation.knownCount, 2);
  assert.match(evaluation.headline, /Heads up/);
  assert.match(evaluation.headline, /9:30 AM/);
  assert.match(evaluation.detail, /best window is/);
  assert.ok(evaluation.nextWindow);
  assert.equal(evaluation.nextWindow?.iso, "2026-12-01T15:00:00.000Z");
  // 10:00 AM New York, 9:00 AM Houston.
  assert.match(evaluation.nextWindow?.yourLabel ?? "", /10:00 AM/);
  assert.match(evaluation.nextWindow?.theirLabel ?? "", /9:00 AM/);
});

test("a Tuesday morning batch reads as optimal", () => {
  const evaluation = evaluateSendTiming(
    [{ location: "Houston, TX", industry: "Church" }],
    "America/Chicago",
    TUESDAY_1000_HOUSTON,
  );
  assert.equal(evaluation.status, "optimal");
  assert.match(evaluation.headline, /Nice timing/);
});

test("a mixed-timezone batch gets one optimal instant per prospect", () => {
  const leads = [
    { location: "New York, NY", industry: "Church" },
    { location: "Los Angeles, CA", industry: "Church" },
    { location: "London", industry: "Church" },
  ];
  const evaluation = evaluateSendTiming(leads, "America/New_York", SUNDAY_0930_HOUSTON);
  assert.equal(evaluation.knownCount, 3);
  assert.deepEqual(
    evaluation.perLead.map((item) => item.timeZone),
    ["America/New_York", "America/Los_Angeles", "Europe/London"],
  );
  const instants = new Set(
    leads.map((lead) => nextOptimalSendTime(lead, null, SUNDAY_0930_HOUSTON.getTime())),
  );
  assert.equal(instants.size, 3, "each prospect lands in their own local morning");
});

test("an unknown-timezone batch says so instead of inventing a clock", () => {
  const evaluation = evaluateSendTiming(
    [{ business: "Mystery Co", industry: "Consulting" }],
    "America/Chicago",
    TUESDAY_1000_HOUSTON,
  );
  assert.equal(evaluation.knownCount, 0);
  assert.equal(evaluation.unknownCount, 1);
  assert.match(evaluation.detail, /unknown|Add a city/i);
});

test("best-time insight stays silent until 15 tracked events", () => {
  const reply = { received_at: "2026-12-01T16:05:00.000Z" };
  assert.equal(bestSendTimeInsight({ replies: Array(14).fill(reply) }, "UTC"), null);

  const insight = bestSendTimeInsight({ replies: Array(16).fill(reply) }, "UTC");
  assert.ok(insight);
  assert.equal(insight?.sampleSize, 16);
  assert.equal(insight?.label, "Tue 4 PM");
  assert.match(insight?.sentence ?? "", /16 tracked|Best time so far/);
});
