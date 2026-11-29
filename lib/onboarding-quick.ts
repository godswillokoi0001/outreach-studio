import {
  DEFAULT_ONBOARDING_ANSWERS,
  normalizeUrlInput,
  type KnowledgeSection,
  type OnboardingAnswers,
} from "./onboarding";

/**
 * Tap-first onboarding: every value below comes from a click or a single short
 * input. Nothing here asks for copywriting rules, voice essays, exclusions,
 * guarantees or samples — the Admin Global Brain (Priority #0) owns all of
 * that. Zero Sources / zero Additional Notes / zero Sample Emails must produce
 * exactly the same elite output.
 */

export type QuickIdentity = "solo" | "team";
export const QUICK_IDENTITIES: { id: QuickIdentity; title: string; sub: string }[] = [
  { id: "solo", title: "Solo Specialist / Freelancer", sub: 'Writes in a natural first-person "I"' },
  { id: "team", title: "Agency / Team / Company", sub: 'Writes in a clean "We" / team voice' },
];

export const QUICK_OFFER_CATEGORIES = [
  "Web Design & Frontend",
  "Marketing & Paid Ads",
  "SEO & Content",
  "Software / AI Automation",
  "Design & Creative / Video",
  "Consulting & Strategy",
  "Recruiting / B2B Services",
  "Other",
] as const;

export const QUICK_AUDIENCES = [
  "Churches & Nonprofits",
  "Local Service Businesses",
  "Clinics & Healthcare",
  "E-Commerce & DTC",
  "SaaS & Tech",
  "Agencies & Studios",
  "Real Estate & Contractors",
  "Coaches & Creators",
] as const;

export const QUICK_LOCATIONS = [
  "United States",
  "United Kingdom",
  "Canada",
  "Europe",
  "Worldwide",
  "My Country / Local",
] as const;

export const QUICK_PRICE_RANGES = [
  "Under $500",
  "$500 – $1,500",
  "$1,500 – $3,500",
  "$3,500 – $10k",
  "$10k+",
] as const;

export const QUICK_HOOKS = [
  {
    id: "free_look",
    title: 'Quick "Free Look" / Preview',
    sub: "Offer a quick concept or preview only after they say yes.",
    cta: "Want a quick free look at how that could work for {business}?",
    recommended: true,
  },
  {
    id: "mini_audit",
    title: "Mini Audit / Breakdown",
    sub: "Point out 1–2 real gaps and offer a quick walkthrough.",
    cta: "Want a two-minute breakdown of what I would fix first for {business}?",
    recommended: false,
  },
  {
    id: "conversation",
    title: "Simple Conversation Starter",
    sub: "One ultra-short question that opens a warm written chat.",
    cta: "How are you handling that today at {business}?",
    recommended: false,
  },
  {
    id: "intro_call",
    title: "Direct Intro Call / Demo",
    sub: "Invite qualified buyers to a brief 15-minute chat.",
    cta: "Open to a quick 15-minute chat about it this week?",
    recommended: false,
  },
] as const;

export const OUTCOME_PRESETS: Record<string, string[]> = {
  "Web Design & Frontend": [
    "Turn outdated sites into clean, mobile-ready websites",
    "Build a credible site for organizations with no website",
    "Redesign pages to bring more qualified inquiries",
  ],
  "Marketing & Paid Ads": [
    "Turn ad clicks into booked calls instead of bounces",
    "Lower cost per lead while keeping quality high",
    "Give every campaign a clear offer and landing page",
  ],
  "SEO & Content": [
    "Rank for the searches your buyers already make",
    "Turn existing content into steady organic inquiries",
    "Fix the technical issues holding rankings back",
  ],
  "Software / AI Automation": [
    "Replace manual busywork with reliable automation",
    "Ship a working internal tool without hiring a team",
    "Connect the tools your team already uses",
  ],
  "Design & Creative / Video": [
    "Make the brand look as good as the work behind it",
    "Turn raw footage into assets that win trust",
    "Create a visual identity people remember",
  ],
  "Consulting & Strategy": [
    "Find the fastest path to more qualified revenue",
    "Fix the bottleneck that is capping growth",
    "Turn a messy pipeline into a predictable system",
  ],
  "Recruiting / B2B Services": [
    "Fill roles with candidates who actually fit",
    "Shorten time-to-hire without lowering the bar",
    "Build a repeatable pipeline of qualified buyers",
  ],
  Other: [
    "Deliver a clear, measurable result for your clients",
    "Solve the one problem your buyers care about most",
    "Make the next step obvious for every prospect",
  ],
};

export interface QuickOnboardingInput {
  displayName: string;
  website?: string;
  identity: QuickIdentity | "";
  offerCategories: string[];
  otherOffer?: string;
  audiences: string[];
  locations: string[];
  outcome: string;
  priceRange: string;
  preferredHook: string;
  proof?: string;
}

export const EMPTY_QUICK_INPUT: QuickOnboardingInput = {
  displayName: "",
  website: "",
  identity: "",
  offerCategories: [],
  otherOffer: "",
  audiences: [],
  locations: [],
  outcome: "",
  priceRange: "",
  preferredHook: "free_look",
  proof: "",
};

export interface QuickProfileFields {
  sender_name: string;
  voice_mode: QuickIdentity | "";
  offer_category: string;
  core_outcome: string;
  icp_targets: string[];
  target_locations: string[];
  price_range: string;
  preferred_hook: string;
  proof_link_or_fact: string;
  website_url: string;
}

export interface QuickSampleEmail {
  subject: string;
  prospect: string;
  body: string;
  beats: string[];
  /** Filled by the server compile route after running the Priority #0 gate. */
  check?: { passed: boolean; issues: string[] };
}

export interface QuickCompileResult {
  masterKnowledge: string;
  sections: KnowledgeSection[];
  answers: OnboardingAnswers;
  profile: QuickProfileFields;
  sampleEmail: QuickSampleEmail;
  missingGaps: string[];
}

function clean(value: string | undefined | null): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function uniqueChips(values: string[]): string[] {
  return Array.from(new Set(values.map(clean).filter(Boolean)));
}

function offerLabel(input: QuickOnboardingInput): string {
  const parts = uniqueChips(input.offerCategories).filter((c) => c !== "Other");
  if (parts.length === 0 && clean(input.otherOffer)) parts.push(clean(input.otherOffer));
  else if (clean(input.otherOffer) && input.offerCategories.includes("Other")) parts.push(clean(input.otherOffer));
  return parts.join(", ");
}

function voiceLine(identity: QuickIdentity | ""): string {
  return identity === "team"
    ? 'Brand voice: a small team writing as "we" — plain, specific, no corporate filler.'
    : 'Brand voice: one specialist writing as "I" — plain, specific, no corporate filler.';
}

const SAMPLE_PROSPECTS: Record<
  string,
  { greeting: string; business: string; appreciation: string; issue: string; cost: string }
> = {
  "Churches & Nonprofits": {
    greeting: "Pastor Dana",
    business: "Areumdown Presbyterian",
    appreciation:
      "The way Areumdown Presbyterian describes its Saturday food pantry — neighbours served with dignity, week after week — says a lot about how this church treats people.",
    issue:
      "the homepage still carries a \"Sunday School (coming soon)\" banner and buries your real service times three taps deep",
    cost: "Families checking times on a phone see a placeholder and quietly try the church down the road.",
  },
  "Local Service Businesses": {
    greeting: "Marcus",
    business: "Harbor Plumbing",
    appreciation:
      "Harbor Plumbing's site makes one thing clear: your team answers fast and stands behind the work, and your reviews back that up.",
    issue: "the emergency-call button disappears below the fold on a phone",
    cost: "Homeowners with a burst pipe give up before they reach your number.",
  },
  "Clinics & Healthcare": {
    greeting: "Dr. Patel",
    business: "Bright Dental",
    appreciation:
      "Bright Dental's new-patient page explains the first visit better than most practices manage — calm, clear and genuinely reassuring.",
    issue: "your booking page needs six taps before a patient can pick a time",
    cost: "Most people stop at step two and book with the next clinic they find.",
  },
  "E-Commerce & DTC": {
    greeting: "Priya",
    business: "Northwind Supply",
    appreciation:
      "Northwind Supply's product pages show real care — the materials, the sizing, the small details buyers actually ask about.",
    issue: "the shipping cost only appears after checkout starts",
    cost: "Shoppers abandon the cart when the final number jumps.",
  },
  "SaaS & Tech": {
    greeting: "Alex",
    business: "Loop Analytics",
    appreciation:
      "Loop Analytics explains a genuinely technical product in a way a non-technical buyer can follow, which is rarer than it should be.",
    issue: "the free-trial button is missing from your pricing page on mobile",
    cost: "Interested evaluators leave without starting a trial.",
  },
  "Agencies & Studios": {
    greeting: "Jordan",
    business: "Fieldwork Studio",
    appreciation:
      "Fieldwork Studio's case studies show the work rather than just describing it, and the results are easy to trust.",
    issue: "the contact page only offers a form with no response expectation",
    cost: "Serious buyers cannot tell whether anyone will reply.",
  },
  "Real Estate & Contractors": {
    greeting: "Elena",
    business: "Cedar Ridge Homes",
    appreciation:
      "Cedar Ridge Homes' listings are photographed properly and the neighbourhood details are genuinely useful.",
    issue: "there is no clear way to book a viewing from a listing page",
    cost: "Buyers who are ready to view move on to an agent who makes it one click.",
  },
  "Coaches & Creators": {
    greeting: "Sam",
    business: "The Quiet Edge",
    appreciation:
      "The Quiet Edge's writing sounds like a real person, and the free guide is genuinely useful rather than a thin lead magnet.",
    issue: "the newsletter signup is the only next step, with no way to work with you directly",
    cost: "Readers who are ready to buy have nowhere to go.",
  },
};

const DEFAULT_SAMPLE = {
  greeting: "Jordan",
  business: "your business",
  appreciation:
    "The work you have already published shows real care — the details are specific, honest and easy to trust.",
  issue: "the clearest next step is buried below the fold on a phone",
  cost: "People who are ready to act leave before they find it.",
};

function hookById(id: string) {
  return QUICK_HOOKS.find((hook) => hook.id === id) ?? QUICK_HOOKS[0];
}

function buildSampleEmail(input: QuickOnboardingInput): QuickSampleEmail {
  const audience = input.audiences[0] ?? "";
  const sample = SAMPLE_PROSPECTS[audience] ?? DEFAULT_SAMPLE;
  const hook = hookById(input.preferredHook);
  const cta = hook.cta.replace("{business}", sample.business);
  const benefit = clean(input.outcome) || "A cleaner path from first look to a real conversation";

  const body =
    `Hi ${sample.greeting},\n\n` +
    `${sample.appreciation}\n\n` +
    `Which is why it stood out that ${sample.issue}. ${sample.cost}\n\n` +
    `${benefit.replace(/\.$/, "")}.\n\n` +
    `${cta}`;

  return {
    subject: `${sample.business} — one quick thought`,
    prospect: `${sample.business} (illustrative sample in your niche)`,
    body,
    beats: [
      "Beat 1 — verified appreciation of their real work",
      "Beat 2 — one verified issue + the real-world cost",
      "Beat 3 — results only, zero self-introduction",
      "Beat 4 — one low-friction hand-raiser question",
    ],
  };
}

function canonicalSections(input: QuickOnboardingInput, master: string): KnowledgeSection[] {
  const nowIso = new Date().toISOString();
  const offer = offerLabel(input);
  const audiences = uniqueChips(input.audiences).join(", ");
  const locations = uniqueChips(input.locations).join(", ");
  const proof = clean(input.proof);

  const content: Record<string, string> = {
    business_overview: clean(input.displayName)
      ? `${clean(input.displayName)} — ${input.identity === "team" ? "team" : "independent specialist"}.\n\n${voiceLine(input.identity)}`
      : "Not provided.",
    products_services: offer || "Not provided.",
    offer_pricing: [
      `Core outcome: ${clean(input.outcome) || "Not provided."}`,
      `Typical engagement: ${clean(input.priceRange) || "Not provided."}`,
      "Pitch rules, guarantees and exclusions are handled by the Admin Global Brain, not here.",
    ].join("\n"),
    ideal_customer: audiences || "Not provided.",
    markets_locations: locations || "Not provided.",
    goals_budget: "Primary goal: more qualified conversations from cold outreach.",
    brand_voice: voiceLine(input.identity),
    past_marketing: "Cold email outreach through this workspace.",
    proof_credibility: proof || "No proof provided yet — never invent results or client names.",
    online_presence: clean(input.website) || "Not provided.",
  };

  void master;
  return Object.entries(content).map(([key, value]) => ({
    id: `sec_${key}`,
    key,
    title: QUICK_SECTION_TITLES[key] ?? key,
    content: value,
    provenance: "ai_generated" as const,
    updatedAt: nowIso,
    missingGaps: /^not provided\.?$/i.test(value) ? ["Not provided"] : [],
  }));
}

const QUICK_SECTION_TITLES: Record<string, string> = {
  business_overview: "Business overview",
  products_services: "Products and services",
  offer_pricing: "Offer, pricing and differentiators",
  ideal_customer: "Ideal customer profile and exclusions",
  markets_locations: "Target markets and locations",
  goals_budget: "Goals and budget",
  brand_voice: "Brand voice and messaging guidelines",
  past_marketing: "Past marketing performance",
  proof_credibility: "Proof and credibility",
  online_presence: "Online presence",
};

export function buildQuickMasterKnowledge(input: QuickOnboardingInput): string {
  const name = clean(input.displayName) || "This workspace";
  const offer = offerLabel(input);
  const audiences = uniqueChips(input.audiences);
  const locations = uniqueChips(input.locations);
  const proof = clean(input.proof);
  const hook = hookById(input.preferredHook);

  const lines = [
    `# Master Knowledge — ${name}`,
    "",
    "## Who you are",
    input.identity === "team"
      ? `${name} is a small team. Write as "we" — plain, specific, human.`
      : `${name} is an independent specialist. Write as "I" — plain, specific, human.`,
    "",
    "## What you offer",
    offer ? `You deliver: ${offer}.` : "Offer not provided yet.",
    clean(input.outcome) ? `Result you deliver: ${clean(input.outcome)}.` : "",
    clean(input.priceRange) ? `Typical engagement: ${clean(input.priceRange)}.` : "",
    "",
    "## Who you help",
    audiences.length > 0 ? `You work with: ${audiences.join(", ")}.` : "Audience not provided yet.",
    locations.length > 0 ? `They are mainly in: ${locations.join(", ")}.` : "",
    "",
    "## How prospects should raise their hand",
    `${hook.title}: ${hook.sub}`,
    "",
    "## Proof",
    proof
      ? `Verified proof you provided: ${proof}`
      : "No proof provided yet — never invent results, client names or metrics.",
    "",
    clean(input.website) ? `Website: ${clean(input.website)}` : "",
    "",
    "## Rules",
    "- Admin Global Brain Priority #0 governs every email (4-beat results-only hand-raiser).",
    "- No self-introductions, no problem-first openers, no generic AI filler.",
    "- If a fact is not above or in live prospect research, do not invent it.",
  ];
  return lines.filter((line) => line !== "").join("\n").trim();
}

export function quickAnswersFromInput(input: QuickOnboardingInput): OnboardingAnswers {
  const offer = offerLabel(input);
  const audiences = uniqueChips(input.audiences);
  const locations = uniqueChips(input.locations);
  const proof = clean(input.proof);
  const website = clean(input.website) ? normalizeUrlInput(clean(input.website)) : "";

  return {
    ...DEFAULT_ONBOARDING_ANSWERS,
    fullName: clean(input.displayName),
    workMode: input.identity === "team" ? "team" : input.identity === "solo" ? "solo" : "",
    website,
    businessName: "",
    businessDescription: offer,
    mainServices: uniqueChips(input.offerCategories).filter((c) => c !== "Other"),
    customServiceInput: clean(input.otherOffer),
    mainProblemSolved: clean(input.outcome),
    differentiators: clean(input.outcome),
    priceRange: clean(input.priceRange),
    proof,
    idealCustomerSummary: audiences.join(", "),
    icpIndustries: audiences,
    icpLocation: locations.join(", "),
    currentMarkets: locations.join(", "),
    marketReach: locations.includes("Worldwide") ? ["international"] : locations.length ? ["local"] : [],
    bookingOrPortfolioUrl: /^https?:\/\//i.test(proof) ? normalizeUrlInput(proof) : "",
    primaryObjective: "leads",
  };
}

/** Rehydrate the quick flow from an existing (legacy or quick) answer record. */
export function quickInputFromAnswers(
  answers: OnboardingAnswers,
  hints?: { displayName?: string; website?: string },
): QuickOnboardingInput {
  const knownAudiences = QUICK_AUDIENCES as readonly string[];
  const knownLocations = QUICK_LOCATIONS as readonly string[];
  const knownOffers = QUICK_OFFER_CATEGORIES as readonly string[];
  return {
    displayName: clean(answers.fullName) || clean(hints?.displayName),
    website: clean(answers.website) || clean(hints?.website),
    identity: answers.workMode === "team" || answers.workMode === "agency" ? "team" : answers.workMode === "solo" ? "solo" : "",
    offerCategories: uniqueChips(answers.mainServices).filter((s) => knownOffers.includes(s)),
    otherOffer: uniqueChips(answers.mainServices).find((s) => !knownOffers.includes(s)) ?? "",
    audiences: uniqueChips([...(answers.icpIndustries ?? []), ...(answers.idealCustomerSummary ?? "").split(",")])
      .filter((a) => knownAudiences.includes(a)),
    locations: uniqueChips([...(answers.currentMarkets ?? "").split(","), answers.icpLocation ?? ""]).filter((l) =>
      knownLocations.includes(l),
    ),
    outcome: clean(answers.mainProblemSolved) || clean(answers.differentiators),
    priceRange: clean(answers.priceRange),
    preferredHook: "free_look",
    proof: clean(answers.proof) || clean(answers.bookingOrPortfolioUrl),
  };
}

/** Research record used to run the Priority #0 gate on the reveal sample. */
export function quickSampleResearch(input: QuickOnboardingInput) {
  const audience = input.audiences[0] ?? "";
  const sample = SAMPLE_PROSPECTS[audience] ?? DEFAULT_SAMPLE;
  const benefit = clean(input.outcome) || "A cleaner path from first look to a real conversation";
  return {
    business_name_confirmed: true,
    industry: audience,
    summary: `${sample.business} sample prospect`,
    website_status: "reachable" as const,
    website_facts: [sample.appreciation],
    verified_facts: [],
    findings: [],
    inferences: [],
    opportunities: [],
    recommended_angle: benefit,
    confidence: 80,
    insufficient_data: false,
    notes: "",
    research_status: "verified" as const,
    appreciation_hooks: [sample.appreciation],
    verified_site_issues: [
      {
        category: "layout_visual" as const,
        issue: sample.issue,
        fix: benefit,
        evidence_type: "dom_verified" as const,
        proof: `Sample prospect observation: ${sample.issue}.`,
      },
    ],
  };
}

export function compileQuickOnboarding(input: QuickOnboardingInput): QuickCompileResult {
  const masterKnowledge = buildQuickMasterKnowledge(input);
  const sections = canonicalSections(input, masterKnowledge);
  const answers = quickAnswersFromInput(input);
  const offer = offerLabel(input);
  const audiences = uniqueChips(input.audiences);
  const locations = uniqueChips(input.locations);
  const hook = hookById(input.preferredHook);
  const proof = clean(input.proof);

  const missingGaps = [
    clean(input.displayName) ? "" : "Display name",
    offer ? "" : "Offer / service category",
    clean(input.outcome) ? "" : "Core outcome",
    audiences.length > 0 ? "" : "Target audience",
    locations.length > 0 ? "" : "Target location",
    clean(input.priceRange) ? "" : "Typical price range",
    proof ? "" : "Proof (optional)",
  ].filter(Boolean);

  return {
    masterKnowledge,
    sections,
    answers,
    profile: {
      sender_name: clean(input.displayName),
      voice_mode: input.identity,
      offer_category: offer,
      core_outcome: clean(input.outcome),
      icp_targets: audiences,
      target_locations: locations,
      price_range: clean(input.priceRange),
      preferred_hook: hook.id,
      proof_link_or_fact: proof,
      website_url: clean(input.website) ? normalizeUrlInput(clean(input.website)) : "",
    },
    sampleEmail: buildSampleEmail(input),
    missingGaps,
  };
}

export function isQuickOnboardingComplete(input: QuickOnboardingInput): boolean {
  return Boolean(
    clean(input.displayName) &&
      input.identity &&
      uniqueChips(input.offerCategories).length + (clean(input.otherOffer) ? 1 : 0) > 0 &&
      uniqueChips(input.audiences).length > 0 &&
      uniqueChips(input.locations).length > 0 &&
      clean(input.outcome) &&
      clean(input.priceRange) &&
      input.preferredHook,
  );
}
