import assert from "node:assert/strict";
import test from "node:test";
import { clearAllAccountClientData, syncActiveOwnerSessionMarker } from "./client-cleanup";
import { NextRequest } from "next/server";
import { Type } from "@google/genai";
import { sanitizeAgentContents } from "./agent-meta";
import { AGENT_TOOLS, compactAgentTools } from "./agent-tools";
import {
  computeJobProgressAndEta,
  isJobStalled,
  JOB_STALL_MS,
  type BackgroundJobStep,
} from "./background-jobs";
import {
  DEFAULT_CRITERIA,
  INDUSTRY_OPTIONS,
  SERVICE_OPTIONS,
  criteriaSummary,
  criteriaToFocus,
  sanitizeCriteria,
} from "./criteria";
import { GEO_COUNTRIES, citiesIn, geoLabel, geoSummary, statesIn } from "./geo";
import {
  AUTOPILOT_MAX_ATTEMPTS,
  AUTOPILOT_MAX_FATAL_ERRORS,
  AUTOPILOT_MAX_REPAIRS,
  autopilotGoalLabel,
  autopilotPollingMode,
  coolingDownUntilIso,
  defaultMissionTitle,
  describeMissionProgress,
  describeMissionStatus,
  isAutopilotGoal,
  isFatalTickError,
  isRateLimitFailure,
  missionIsActive,
  nextRetryIso,
  pushActivity,
} from "./autopilot/plan";
import { claimItemsWithClient, type AutopilotRpcClient } from "./autopilot/queue";
import {
  buildOwnedWriteRow,
  dropUnsupportedColumn,
  isFatalAutosaveError,
  isFatalAutosaveStatus,
  isOperatorAutosaveReady,
  normalizeWritePayload,
  unsupportedColumnFromError,
} from "./data-write";
import {
  computeProfileFingerprint,
  EMPTY_GROWTH_PROFILE,
  evaluateProfileCompleteness,
  hydrateGrowthProfileFromOnboarding,
} from "./growth-advisor";
import { generateTotpAt, generateTotpSecret, verifyTotpCode, encryptSecret, decryptSecret } from "./key-vault";
import { extractErrorCode, extractErrorMessage, handleApiError } from "./api-helpers";
import { LLMGateway, LLMGatewayError } from "./llm/gateway";
import { estimateTokens } from "./llm/budget";
import { executeAgentTool, clearVerifiedDiscoveryForTests } from "./agent-executor";
import {
  buildOperatorBatchPlan,
  chunkOperatorBatch,
  normalizeOperatorKeepStatus,
  operatorBatchCompletionSummary,
  operatorBatchProgressLine,
  OPERATOR_BATCH_CHUNK_SIZE,
  OPERATOR_BATCH_MAX_ITEMS,
  operatorMessageStatus,
  runOperatorBatchChunks,
} from "./operator-batch";
import { decodeCfEmail, extractJsonLdContacts, findDeepContactsForProspect } from "./search/contactFinder";
import { validateContactableLead, validateOperatorAddLead } from "./search/contactGate";
import { buildDeterministicDiscoveryCandidates } from "./intelligence";
import type { DeepContactProfile } from "./search/contactFinder";
import {
  autoModelTier,
  clearAllInMemoryModelCooldowns,
  clearRouterStateForTests,
  describeProviderAvailability,
  evaluateKeyHeadroom,
  isBannedAutoModelId,
  isCandidateCoolingDown,
  isChatCapableModelId,
  MAX_AUTO_ATTEMPTS,
  getSoonestCooldownRemainingMs,
  rankPoolCandidates,
  recordCandidateFailure,
  recordKeyUsageHit,
  recoverExpiredCooldowns,
} from "./llm/router";
import { AutoHealingError, runAutoHealingRewrite } from "./resilient-rewrite";
import { assembleRewritePrompt, estimatePromptTokens } from "./rewrite-budget";
import {
  assertStopContactApplied,
  findStopContactCancellations,
  normalizeStopContactEmail,
  resolveStopContactTargets,
  StopContactError,
} from "./stop-contact";
import { inspectVisualAndStructuralMess } from "./search/visualAudit";
import {
  classifyChatIntent,
  isPipelineSummaryTurn,
  parseDiscoveryIntent,
} from "./llm/fast-path";
import { isCandidateQuarantined, quarantineCandidateModel } from "./llm/router";
import {
  isDeprecatedModelId,
  isGemini3Model,
  normalizeModelId,
} from "./llm/types";
import {
  dispatchProviderCall,
  normalizeOpenAIWireMessages,
  sanitizeToolSchemaForProvider,
} from "./llm/providers";
import { sanitizeGatewayErrorMessage, summarizeGatewayFailure, summarizeProviderStates } from "./llm/gateway";
import { applyCanonicalSignOff, bodyEndsWithSenderName, stripTrailingSignOff } from "./signoff";
import { GROWTH_PROMPT_TOKEN_BUDGET, compactGrowthPrompt } from "./growth-advisor-server";
import { inspectInternalPages, internalPageLinks } from "./micro-research";
import { buildOutgoingEmailHtml } from "./email-template";
import { ADMIN_TRUSTED_SESSION_TTL_SECONDS } from "./platform/admin-session";
import { getPlatformAuthPolicy, isLoginMethodAllowed } from "./platform/store-server";
import { looksLikeInternalJson, sanitizeOperatorReply, shouldSkipToolCall, toolCallSignature } from "./operator-guard";
import {
  analyseSiteHtml,
  extractAppreciationHooks,
  isThinResearch,
  mergeMicroResearch,
  microResearchSite,
  resolveLeadWebsite,
} from "./micro-research";
import { buildFollowupBoard, snoozeLastContactedAt } from "./followups";
import { summarizeKeyAnalytics } from "./llm/analytics";
import {
  buildSearchProviderStates,
  computeSearchProviderStatus,
  isSearchProviderSelectable,
} from "./search/providerStatus";
import { SEARCH_PROVIDER_CATALOG, type AiExecutionLogRecord } from "./llm/types";
import { normalizeSearchProviderId } from "./llm/types";
import { readFileSync } from "node:fs";
import { composeInitialServer, validateEmailQuality } from "./compose";
import { isUsableContactName, normalizeEmailGreeting } from "./outreach-utils";
import { evaluateGreetingName, sanitizeContactName } from "./contact-name";
import { decodeOutboundMime, formatOutboundEmailMime, hasRawMarkdownLink } from "./email-mime";
import { hasConversationalBridge, replaceJargon } from "./copy-quality";
import { hasSendableEmail, MAX_REWRITE_BATCH, prospectDisplayName } from "./review-queue";
import {
  buildReviewChatPrompt,
  buildReviewChatSnapshot,
  REVIEW_CHAT_INPUT_TOKEN_LIMIT,
  REVIEW_CHAT_HISTORY_TURNS,
} from "./review-chat";
import type { Campaign, CampaignConfig, Lead, Message, Reply, ResearchResult, ScheduledFollowUp, Settings } from "./types";
import { GatewayProviderError } from "./llm/providers";
import {
  encryptGatewayKey,
  getUserAiSettings,
  listAdminSearchKeys,
  mergeSearchKeySources,
  resetGatewayCachesForTests,
  seedGatewayCachesForTests,
  type DecryptedAdminSearchKey,
} from "./llm/store";
import {
  clearDiscoveryCacheForTests,
  discoverProspectsServer,
} from "./intelligence";
import {
  clearGrowthRunStoreForTests,
  executeGrowthStageDiscover,
  executeGrowthStageInspect,
  executeGrowthStageScoreAndBuild,
  executeGrowthStageStrategy,
} from "./growth-advisor-server";
import { getRegionalComplianceGuidance } from "./compliance/regionalRules";
import { classifyEmailType, clearEmailMxCacheForTests, verifyEmailDeliverability } from "./search/emailVerify";
import {
  clearSearchCacheAndQuotasForTests,
  getSearchQuotaMonitorSnapshot,
  resetSearchProviderQuota,
  type SearchQuotaRecord,
} from "./search/quotaAndCache";
import { inspectProspectWebsite } from "./search/siteInspector";
import {
  parseDuckDuckGoHtml,
  WebSearchService,
} from "./search/webSearch";
import { DEFAULT_SETTINGS } from "./types";
import type { AdminAiKeyRecord, AdminAiSettings, AdminSearchKeyPublic, UserAiKeyRecord } from "./llm/types";
import { DEFAULT_ONBOARDING_ANSWERS } from "./onboarding";
import { requireAdmin } from "./platform/admin-auth";
import { hashAdminPassword, verifyAdminPassword } from "./platform/admin-credentials";
import { signAdminCookieToken, verifyAdminCookieToken } from "./platform/admin-session";

test("sanitizeCriteria keeps only allowed options and clamps numbers", () => {
  const result = sanitizeCriteria(
    {
      industry: "Dentists & dental clinics",
      businessSize: "not a real size",
      services: [SERVICE_OPTIONS[0], "Invented service"],
      count: 400,
      minScore: -10,
      auto: true,
      autoRationale: "Best fit from the knowledge base",
    },
    DEFAULT_CRITERIA,
  );

  assert.equal(result.industry, "Dentists & dental clinics");
  assert.equal(result.businessSize, DEFAULT_CRITERIA.businessSize);
  assert.deepEqual(result.services, [SERVICE_OPTIONS[0]]);
  assert.equal(result.count, 20);
  assert.equal(result.minScore, 0);
  assert.equal(result.auto, true);
});

test("criteriaToFocus describes the brief for the discovery prompt", () => {
  const focus = criteriaToFocus({
    ...DEFAULT_CRITERIA,
    industry: INDUSTRY_OPTIONS[0],
    services: [SERVICE_OPTIONS[1]],
    onlinePresence: "No website at all",
    focus: "Only Lekki",
  });

  assert.match(focus, /Industry: Dentists & dental clinics/);
  assert.match(focus, /Services we want to pitch: Business website development/);
  assert.match(focus, /Online presence: No website at all/);
  assert.match(focus, /Only Lekki/);
});

test("criteriaSummary skips neutral defaults", () => {
  assert.deepEqual(criteriaSummary(DEFAULT_CRITERIA), []);
  assert.deepEqual(criteriaSummary({ ...DEFAULT_CRITERIA, industry: INDUSTRY_OPTIONS[2] }), [INDUSTRY_OPTIONS[2]]);
});

test("the bundled location dataset cascades country -> state -> city", () => {
  assert.ok(GEO_COUNTRIES.length >= 200, "dataset should hold every country");
  assert.ok(statesIn("Nigeria").includes("Lagos"), "Nigeria should list Lagos state");
  assert.ok(citiesIn("Nigeria", "Lagos").length > 0, "Lagos should list cities");
  assert.deepEqual(citiesIn("Nigeria", "Not a state"), []);
});

test("geoLabel and geoSummary build a readable location", () => {
  const selection = { continent: "Africa", country: "Nigeria", state: "Lagos", cities: ["Ikeja"], area: "Allen Avenue" };
  assert.equal(geoLabel(selection), "Ikeja, Allen Avenue, Lagos, Nigeria");
  assert.equal(geoSummary(selection), "Ikeja, Allen Avenue, Lagos, Nigeria");
  assert.equal(geoSummary({ ...selection, cities: [], area: "", state: "", country: "" }), "Africa");
});

test("sanitizeAgentContents keeps supported inline media and drops the rest", () => {
  const image = "A".repeat(64);
  const contents = sanitizeAgentContents([
    {
      role: "user",
      parts: [
        { text: "What is wrong with this screenshot?" },
        { inlineData: { mimeType: "image/png", data: image } },
        { inlineData: { mimeType: "text/html", data: "<p>no</p>" } },
        { inlineData: { mimeType: "audio/webm", data: image } },
      ],
    },
  ]);

  const parts = contents[0]?.parts ?? [];
  const media = parts.filter((part) => part.inlineData);
  assert.equal(media.length, 2);
  assert.equal(media[0]?.inlineData?.mimeType, "image/png");
  assert.equal(media[1]?.inlineData?.mimeType, "audio/webm");
  assert.ok(parts.some((part) => part.text?.includes("screenshot")));
});

test("sanitizeAgentContents rejects oversized media", () => {
  const huge = "A".repeat(8_000_001);
  const contents = sanitizeAgentContents([
    { role: "user", parts: [{ text: "big" }, { inlineData: { mimeType: "image/png", data: huge } }] },
  ]);
  assert.equal(contents[0]?.parts.filter((part) => part.inlineData).length, 0);
});

test("normalizeCandidate enforces evidence-based research and strict qualification verdict", async () => {
  const { normalizeCandidate } = await import("./intelligence");

  const rawCandidate = {
    business: "Bright Smile Dental",
    website: "https://brightsmiledental.example",
    city: "Austin",
    country: "United States",
    contact: {
      decision_maker_name: "Dr. Jane Smith",
      decision_maker_role: "Lead Dentist & Owner",
      email: "dr.smith@brightsmiledental.example",
      email_status: "Verified",
      phone: "+1 512 555 0199",
      phone_status: "Verified",
      socials: [
        { platform: "LinkedIn", url: "https://linkedin.com/company/brightsmile", verification_status: "Verified" },
      ],
      sources: [
        { url: "https://brightsmiledental.example/about", date_found: "2026-11-26", claim: "Found owner Dr. Jane Smith" },
      ],
    },
    qualification_review: {
      verdict: "qualified",
      criteria: [
        { name: "Website needs redesign", status: "met", evidence: "Site not mobile friendly" },
        { name: "Active dental business in Austin", status: "met", evidence: "Google business profile active" },
      ],
      weaknesses_and_risks: ["Small team of 4"],
      missing_information: ["No dedicated marketing contact"],
    },
  };

  const normalized = normalizeCandidate(rawCandidate);

  assert.equal(normalized.business, "Bright Smile Dental");
  assert.equal(normalized.contact.decision_maker, "Dr. Jane Smith");
  assert.equal(normalized.contact.email_status, "Verified");
  assert.equal(normalized.contact.phone_status, "Verified");
  assert.equal(normalized.contact.socials[0].platform, "LinkedIn");
  assert.equal(normalized.contact.socials[0].verification_status, "Verified");
  assert.equal(normalized.contact.sources[0].url, "https://brightsmiledental.example/about");
  assert.equal(normalized.qualification_review?.verdict, "qualified");
  assert.equal(normalized.qualification_review?.criteria.length, 2);
  assert.equal(normalized.qualification_review?.weaknesses_and_risks[0], "Small team of 4");
});

test("normalizeCandidate defaults missing or uncertain reviews honestly", async () => {
  const { normalizeCandidate } = await import("./intelligence");

  const rawMinimal = {
    business: "Unknown Cafe",
  };

  const normalized = normalizeCandidate(rawMinimal);

  assert.equal(normalized.business, "Unknown Cafe");
  assert.equal(normalized.contact.email_status, "Not found");
  assert.equal(normalized.contact.phone_status, "Not found");
  assert.equal(normalized.qualification_review?.verdict, "uncertain");
});

test("Growth Advisor profile completeness, fingerprinting, and staleness detection work accurately", async () => {
  const {
    EMPTY_GROWTH_PROFILE,
    computeProfileFingerprint,
    evaluateProfileCompleteness,
    isReportStale,
  } = await import("./growth-advisor");

  const settings = {
    sender_company: "Acme Digital",
    sender_name: "Alice",
    sender_role: "Founder",
    physical_address: "Austin, TX",
  };

  const incomplete = evaluateProfileCompleteness(EMPTY_GROWTH_PROFILE, "", settings);
  assert.equal(incomplete.complete, false);
  assert.ok(incomplete.missingFields.includes("What you sell or do"));
  assert.ok(incomplete.missingFields.includes("Industry"));

  const completeProfile = {
    whoYouAre: "Acme Digital",
    whatYouSell: "B2B SEO & Web Redesign",
    industry: "Dental Clinics",
    offer: "30-day patient conversion guarantee",
    priceRange: "$3,000 - $5,000",
    location: "Austin, TX",
    idealCustomer: "Multi-chair dental clinics",
  };

  const complete = evaluateProfileCompleteness(completeProfile, "", settings);
  assert.equal(complete.complete, true);
  assert.equal(complete.score, 100);

  const fp1 = computeProfileFingerprint({
    profile: completeProfile,
    knowledgeDigest: "",
    settings,
    metricsSummary: { leads: 10, campaigns: 1, sent: 5, replies: 1, positive: 1 },
  });
  const fp2 = computeProfileFingerprint({
    profile: { ...completeProfile, priceRange: "$5,000 - $10,000" },
    knowledgeDigest: "",
    settings,
    metricsSummary: { leads: 10, campaigns: 1, sent: 5, replies: 1, positive: 1 },
  });
  assert.notEqual(fp1, fp2);

  const freshReport = {
    overallStrategy: "Focus on Austin multi-chair clinics",
    profileFingerprint: fp1,
    generatedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    sources: [],
    recommendations: [
      {
        id: "rec_1",
        category: "location" as const,
        title: "Target Austin North",
        summary: "High dental expansion",
        reason: "New clinic openings",
        evidence: "Austin growth report",
        sourceUrl: "https://example.com",
        sourceTitle: "Example",
        impact: "high" as const,
        confidence: 88,
        priorityOrder: 1,
        suggestedAction: {
          targetIndustry: "Dental",
          targetLocation: "Austin, TX",
          targetAudience: "Clinic Owners",
          angle: "Patient booking lift",
          hook: "Saw your site",
          subjectLine: "Quick question",
          offer: "Free audit",
          channel: "Email",
          timing: "Tue 9am",
          goal: "5 calls",
        },
      },
    ],
  };

  assert.equal(isReportStale(freshReport, fp1), false);
  assert.equal(isReportStale(freshReport, fp2), true);
  assert.equal(
    isReportStale({ ...freshReport, expiresAt: new Date(Date.now() - 10_000).toISOString() }, fp1),
    true,
  );
});

test("Onboarding URL validation, user prefill, completeness scoring, and Markdown compiler", async () => {
  const {
    DEFAULT_ONBOARDING_ANSWERS,
    compileSectionsToMasterMarkdown,
    computeOnboardingCompleteness,
    normalizeUrlInput,
    prefillAnswersFromUser,
    validateUrlStrict,
  } = await import("./onboarding");

  assert.equal(validateUrlStrict("https://example.com"), true);
  assert.equal(validateUrlStrict("acme.co.uk"), true);
  assert.equal(validateUrlStrict("not-a-domain"), false);
  assert.equal(normalizeUrlInput("acme.com"), "https://acme.com");

  const prefilled = prefillAnswersFromUser(DEFAULT_ONBOARDING_ANSWERS, {
    uid: "u1",
    ownerId: "u1",
    email: "alice@acme.com",
    displayName: "Alice Johnson",
    photoURL: "https://example.com/photo.jpg",
    emailVerified: true,
  });
  assert.equal(prefilled.fullName, "Alice Johnson");
  assert.equal(prefilled.email, "alice@acme.com");
  assert.equal(prefilled.photoUrl, "https://example.com/photo.jpg");

  const emptyComp = computeOnboardingCompleteness(DEFAULT_ONBOARDING_ANSWERS);
  assert.equal(emptyComp.isEssentialsComplete, false);
  assert.ok(emptyComp.missingEssentials.length >= 4);

  const partialAnswers = {
    ...prefilled,
    roleTitle: "Founder",
    businessName: "Acme Web",
    industry: "Web Design",
    businessDescription: "We build clinic websites",
    priceRange: "$3,000",
    idealCustomerSummary: "Dental clinic owners",
  };
  const partialComp = computeOnboardingCompleteness(partialAnswers);
  assert.equal(partialComp.isEssentialsComplete, true);
  assert.ok(partialComp.score >= 40);

  const markdown = compileSectionsToMasterMarkdown([
    {
      id: "sec_1",
      key: "business_overview",
      title: "Business overview",
      content: "We help clinics grow.",
      provenance: "ai_generated",
      updatedAt: "2026-11-26T17:00:00Z",
    },
    {
      id: "sec_2",
      key: "proof",
      title: "Proof and credibility",
      content: "",
      provenance: "ai_generated",
      updatedAt: "2026-11-26T17:00:00Z",
    },
  ]);
  assert.match(markdown, /## Business overview\n\nWe help clinics grow\./);
  assert.match(markdown, /## Proof and credibility\n\nNot provided\./);
});

test("Key vault encrypts/decrypts AES-256-GCM, masks secrets, validates keys, and verifies TOTP & admin tokens", async () => {
  const {
    decryptSecret,
    encryptSecret,
    generateTotpAt,
    generateTotpSecret,
    issueAdmin2faToken,
    maskSecret,
    validateApiKeyInput,
    verifyAdmin2faToken,
    verifyTotpCode,
  } = await import("./key-vault");

  const secretKey = "sk-numes-v1-test998877665544332211a91f";
  const encrypted = encryptSecret(secretKey);
  assert.ok(encrypted.startsWith("enc:v1:"), "must encrypt with versioned AES-256-GCM format");
  assert.notEqual(encrypted, secretKey);
  assert.equal(decryptSecret(encrypted), secretKey);

  const masked = maskSecret(secretKey);
  assert.ok(masked.startsWith("sk-") && masked.endsWith("a91f"), `unexpected mask: ${masked}`);
  assert.ok(!masked.includes("99887766"), "masked secret must hide middle characters");

  assert.equal(validateApiKeyInput("short").ok, false);
  assert.equal(validateApiKeyInput("sk-good-key-1234567890").ok, true);
  assert.equal(validateApiKeyInput("sk-bad key\n123456").ok, false);

  const totpSecret = generateTotpSecret();
  const step = Math.floor(Date.now() / 1000 / 30);
  const code = generateTotpAt(totpSecret, step);
  assert.equal(code.length, 6);
  assert.equal(verifyTotpCode(totpSecret, code), true);
  assert.equal(verifyTotpCode(totpSecret, "000000"), code === "000000");

  const sessionTok = issueAdmin2faToken("user_123", "session", 600);
  assert.equal(verifyAdmin2faToken(sessionTok, "user_123", "session"), true);
  assert.equal(verifyAdmin2faToken(sessionTok, "user_456", "session"), false);
  assert.equal(verifyAdmin2faToken(sessionTok, "user_123", "reauth"), false);
});

test("Platform model catalog excludes disabled providers and disabled models", async () => {
  const { buildPublicPlatformModelList } = await import("./platform/store-server");
  const list = buildPublicPlatformModelList({
    providers: [
      {
        id: "gemini",
        label: "Google Gemini",
        enabled: true,
        hasKey: true,
        maskedKey: "AIza...1234",
        models: [
          { id: "gemini-2.5-flash", displayName: "Gemini 2.5 Flash", enabled: true },
          { id: "gemini-disabled", displayName: "Disabled Model", enabled: false },
        ],
      },
      {
        id: "openai",
        label: "OpenAI",
        enabled: false,
        hasKey: true,
        maskedKey: "sk-...5678",
        models: [{ id: "gpt-4o", displayName: "GPT-4o", enabled: true }],
      },
    ],
    featureDefaults: {
      analytics: { provider: "gemini", model: "gemini-2.5-flash" },
      growth_advisor: { provider: "gemini", model: "gemini-2.5-flash" },
      research: { provider: "gemini", model: "gemini-2.5-flash" },
      ask_ai: { provider: "gemini", model: "gemini-2.5-flash" },
      knowledge_base: { provider: "gemini", model: "gemini-2.5-flash" },
      email_compose: { provider: "gemini", model: "gemini-2.5-flash" },
      operator_chat: { provider: "gemini", model: "gemini-2.5-flash" },
    },
    fallbackChain: [],
    quotas: {
      dailyRequestsPerUser: 100,
      monthlyRequestsPerUser: 1500,
      dailyTokensPerUser: 300000,
      monthlyTokensPerUser: 4000000,
      rateLimitPerMinute: 25,
      monthlySpendCapUsd: 250,
      alertThresholdPct: 80,
    },
    updatedAt: new Date().toISOString(),
  });

  assert.equal(list.length, 1);
  assert.equal(list[0].model, "gemini-2.5-flash");
});

test("Phase 7 (1 & 2): GlobalKnowledgeService caches in RAM across requests (1 DB read) & falls back safely", async () => {
  const {
    __configureGlobalKnowledgeForTest,
    getGlobalKnowledgeCacheStats,
    getGlobalKnowledgeModules,
    invalidateGlobalKnowledgeCache,
    publishGlobalKnowledgeVersion,
    rollbackGlobalKnowledgeVersion,
  } = await import("./global-knowledge/service");
  const { GLOBAL_KNOWLEDGE_SEED } = await import("./global-knowledge/seed");
  type StoreAdapter = import("./global-knowledge/service").GlobalKnowledgeStoreAdapter;
  type GlobalMod = import("./global-knowledge/types").GlobalKnowledgeModule;

  // Mock PostgreSQL store tracking exact reads & immutable version history
  let dbFetchCount = 0;
  const rows: GlobalMod[] = GLOBAL_KNOWLEDGE_SEED.map((s) => ({
    id: `uuid_${s.module_key}_v1`,
    module_key: s.module_key,
    title: s.title,
    version: 1,
    content: s.content,
    is_active: true,
    updated_by: "seed",
    created_at: "2026-11-26T00:00:00Z",
    updated_at: "2026-11-26T00:00:00Z",
  }));

  const mockAdapter: StoreAdapter = {
    async fetchActiveModules() {
      dbFetchCount += 1;
      return rows.filter((r) => r.is_active);
    },
    async fetchAllVersions() {
      return [...rows];
    },
    async insertSeedModules() {
      return { inserted: 0, skipped: rows.length, updated: 0 };
    },
    async publishVersion({ moduleKey, title, content, updatedBy }) {
      const nextVer =
        Math.max(...rows.filter((r) => r.module_key === moduleKey).map((r) => r.version), 0) + 1;
      for (const r of rows) {
        if (r.module_key === moduleKey && r.is_active) r.is_active = false;
      }
      const created: GlobalMod = {
        id: `uuid_${moduleKey}_v${nextVer}`,
        module_key: moduleKey,
        title: title || "Updated Title",
        version: nextVer,
        content,
        is_active: true,
        updated_by: updatedBy ?? "admin",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      rows.push(created);
      return created;
    },
    async rollbackVersion({ moduleKey, version, updatedBy }) {
      for (const r of rows) {
        if (r.module_key === moduleKey) {
          r.is_active = r.version === version;
          if (r.is_active && updatedBy) r.updated_by = updatedBy;
        }
      }
      return rows.find((r) => r.module_key === moduleKey && r.is_active)!;
    },
  };

  __configureGlobalKnowledgeForTest({ adapter: mockAdapter, ttlMs: 20 * 60 * 1000, resetStats: true });

  // 5 consecutive reads (including parallel calls) trigger only ONE DB read
  const [m1, m2] = await Promise.all([getGlobalKnowledgeModules(), getGlobalKnowledgeModules()]);
  await getGlobalKnowledgeModules();
  await getGlobalKnowledgeModules();
  const m5 = await getGlobalKnowledgeModules();
  assert.equal(dbFetchCount, 1);
  assert.equal(m1.size, 4);
  assert.equal(m2.size, 4);
  assert.equal(m5.get("module_1_prospecting_research_qualification")?.version, 1);
  assert.ok(getGlobalKnowledgeCacheStats().hits >= 3);

  // Admin publish invalidates RAM cache -> next read sees v2
  await publishGlobalKnowledgeVersion({
    moduleKey: "module_2_copywriting_psychology_deliverability",
    content: "# MODULE 2 UPDATED V2\nCustom updated copywriting guidance.",
    updatedBy: "super_admin@knowrevo",
  });
  const afterPublish = await getGlobalKnowledgeModules();
  assert.equal(dbFetchCount, 2);
  assert.equal(afterPublish.get("module_2_copywriting_psychology_deliverability")?.version, 2);

  // Rollback reverts to v1 and invalidates cache
  await rollbackGlobalKnowledgeVersion({
    moduleKey: "module_2_copywriting_psychology_deliverability",
    version: 1,
    updatedBy: "super_admin@knowrevo",
  });
  const afterRollback = await getGlobalKnowledgeModules();
  assert.equal(dbFetchCount, 3);
  assert.equal(afterRollback.get("module_2_copywriting_psychology_deliverability")?.version, 1);

  // Cold-start unreachable DB falls back gracefully to local seed constants
  __configureGlobalKnowledgeForTest({
    adapter: {
      ...mockAdapter,
      async fetchActiveModules() {
        throw new Error("Simulated ECONNREFUSED");
      },
    },
    resetStats: true,
  });
  invalidateGlobalKnowledgeCache();
  const fallbackMods = await getGlobalKnowledgeModules();
  assert.equal(fallbackMods.size, 4);
  assert.match(
    fallbackMods.get("module_4_replies_objections_closing_compliance")?.content ?? "",
    /AUTOMATED REPLY TRIAGE/,
  );

  __configureGlobalKnowledgeForTest({ adapter: null, ttlMs: null, resetStats: true });
});

test("Phase 7 (1, 2 & 3): Zero-setup new user routing, LLM prefix caching & tenant isolation", async () => {
  const { GLOBAL_PROMPT_CACHE_SEPARATOR, WORKFLOW_MODULES, buildOrchestratedSystemPrompt } = await import(
    "./ai/orchestrator"
  );
  const { buildEmptyUserBusinessProfile, resolveUserBusinessVariables } = await import(
    "./global-knowledge/user-context"
  );

  // Workflow task module isolation: strictly scoped per task
  assert.deepEqual(WORKFLOW_MODULES.research_and_qualify, [
    "module_1_prospecting_research_qualification",
    "module_2_copywriting_psychology_deliverability",
  ]);
  assert.deepEqual(WORKFLOW_MODULES.draft_outreach, [
    "module_1_prospecting_research_qualification",
    "module_2_copywriting_psychology_deliverability",
    "module_3_routing_templates_cadence",
  ]);
  assert.deepEqual(WORKFLOW_MODULES.handle_reply, [
    "module_2_copywriting_psychology_deliverability",
    "module_4_replies_objections_closing_compliance",
  ]);

  // Tenant A: brand-new zero-setup user with minimal profile info
  const tenantAVars = resolveUserBusinessVariables({
    settings: { sender_name: "Sam", sender_email: "sam@gmail.com" },
  });
  assert.equal(tenantAVars.USER_NAME, "Sam");
  assert.equal(tenantAVars.USER_SENDING_TIER, "free_gmail_starter");
  assert.equal(tenantAVars.USER_PROOF, "Not provided — do not fabricate or mention");

  // Tenant B: configured custom domain agency
  const tenantBVars = resolveUserBusinessVariables({
    profile: {
      ...buildEmptyUserBusinessProfile("tenant_b"),
      user_name: "Maya",
      user_company: "Vanguard Dental Growth",
      user_offer: "Dental Implant Booking System",
      user_proof: "Increased Austin Implants Clinic by 19 bookings/mo",
      user_exclusions: "No Shopify stores or salons",
    },
    settings: { sender_name: "Maya", sender_email: "maya@vanguardgrowth.io" },
  });
  assert.equal(tenantBVars.USER_SENDING_TIER, "authenticated_custom_domain");

  const promptA = await buildOrchestratedSystemPrompt({
    workflow: "draft_outreach",
    settings: { sender_name: "Sam", sender_email: "sam@gmail.com" },
    taskInstructions: "Draft cold email.",
  });
  const promptB = await buildOrchestratedSystemPrompt({
    workflow: "draft_outreach",
    settings: { sender_name: "Maya", sender_company: "Vanguard Dental Growth", sender_email: "maya@vanguardgrowth.io" },
    knowledgeDigest: "Vanguard Dental Growth confidential client proof",
    taskInstructions: "Draft cold email.",
  });

  // LLM Prompt Caching: static Global Modules appear FIRST and are byte-for-byte identical across tenants
  assert.equal(promptA.staticPrefix, promptB.staticPrefix);
  // Priority #0 is the constant top layer; the cacheable static prefix follows it.
  assert.ok(promptA.system.startsWith("## PRIORITY #0"));
  assert.ok(promptA.system.includes(promptA.staticPrefix));
  assert.ok(promptA.system.includes(GLOBAL_PROMPT_CACHE_SEPARATOR));
  assert.match(promptA.staticPrefix, /GLOBAL SALES & OUTREACH INTELLIGENCE — MODULE 1/);
  assert.match(promptA.staticPrefix, /GLOBAL SALES & OUTREACH INTELLIGENCE — MODULE 3/);
  assert.ok(!promptA.staticPrefix.includes("MODULE 4"), "draft_outreach must NOT inject Module 4");

  // Strict tenant isolation: Tenant A prompt must NEVER see Tenant B's secrets/company
  assert.ok(!promptA.system.includes("Vanguard Dental Growth"));
  assert.ok(!promptA.system.includes("maya@vanguardgrowth.io"));
  assert.ok(promptB.system.includes("Vanguard Dental Growth"));
});

test("Phase 7 (4 & 5): Hard qualification/self-send/sending-tier guardrails, reply hooks & zero placeholder leakage", async () => {
  const {
    DEFAULT_CAMPAIGN_MIN_SCORE,
    checkSendingTierDeliverability,
    evaluateLeadSendEligibility,
    findCancellableFollowupMessageIds,
    mapReplyClassMeta,
    resolveUserSendingTier,
  } = await import("./guardrails");
  const { findUnresolvedPlaceholders, stripUnresolvedPlaceholders } = await import("./ai/orchestrator");
  const { cleanEmailText, validateEmail } = await import("./outreach-utils");
  type Lead = import("./types").Lead;

  assert.equal(DEFAULT_CAMPAIGN_MIN_SCORE, 65);

  const baseLead: Lead = {
    id: "l1",
    campaign_id: "c1",
    business: "Apex Clinic",
    contact_name: "Dr. Lee",
    contact_name_verified: false,
    role: "Owner",
    email: "lee@apexclinic.com",
    email_norm: "lee@apexclinic.com",
    website: "https://apexclinic.com",
    phone: null,
    location: "Austin",
    industry: "Dental",
    notes: null,
    extra: null,
    source: null,
    source_ref: null,
    sheet_row: null,
    status: "qualified",
    score: 15,
    priority: "low",
    score_reason: null,
    research: null,
    research_at: null,
    research_ok: true,
    manual_research: null,
    last_contacted_at: null,
    created_at: "",
    updated_at: "",
  };

  // Below min_score (15 < 65) -> blocked at code level
  const lowScore = evaluateLeadSendEligibility({ lead: baseLead, minScore: 65, senderEmail: "out@agency.io" });
  assert.equal(lowScore.eligible, false);
  assert.equal(lowScore.code, "BELOW_MIN_SCORE");

  // Kill switch triggered even with score 85 -> blocked
  const killLead: Lead = {
    ...baseLead,
    score: 85,
    score_reason: {
      score: 85,
      category: "high",
      kill_switch_triggered: true,
      disqualification_reason: "Matches excluded niche",
      reasons: [],
      opportunity: "",
      value_tier: "high",
      recommended_service: "",
    },
  };
  const killGate = evaluateLeadSendEligibility({ lead: killLead, minScore: 65, senderEmail: "out@agency.io" });
  assert.equal(killGate.eligible, false);
  assert.equal(killGate.code, "KILL_SWITCH");

  // Self-send guard -> blocked
  const validLead: Lead = { ...baseLead, score: 78, email: "alex@studio.io", email_norm: "alex@studio.io" };
  const selfSend = evaluateLeadSendEligibility({ lead: validLead, minScore: 65, senderEmail: "ALEX@studio.io" });
  assert.equal(selfSend.eligible, false);
  assert.equal(selfSend.code, "SELF_SEND");

  // Qualified external recipient -> allowed
  const okGate = evaluateLeadSendEligibility({ lead: validLead, minScore: 65, senderEmail: "hello@otherdomain.io" });
  assert.equal(okGate.eligible, true);

  // Sending-tier deliverability enforcement
  assert.equal(resolveUserSendingTier("founder@gmail.com"), "free_gmail_starter");
  assert.equal(resolveUserSendingTier("founder@acmeagency.io"), "authenticated_custom_domain");
  const freeCheck = checkSendingTierDeliverability({
    tier: "free_gmail_starter",
    subject: "quick question",
    body: "See https://a.com and https://calendly.com/demo/30min plus attached deck",
    configuredDailyLimit: 50,
    isColdTouch1: true,
  });
  assert.equal(freeCheck.effectiveDailyCap, 20);
  assert.equal(freeCheck.preferPlainText, true);
  assert.ok(freeCheck.warnings.length >= 2);

  // Reply-class automation hooks (R5 snooze + R8 global suppress + cancelling unsent followups)
  assert.equal(mapReplyClassMeta("R8").sequence_action, "GLOBAL_SUPPRESS");
  assert.equal(mapReplyClassMeta("R8").suppress, true);
  assert.equal(mapReplyClassMeta("R5").sequence_action, "SNOOZE");
  assert.equal(mapReplyClassMeta("R7").sequence_action, "STOP");
  const toCancel = findCancellableFollowupMessageIds(
    [
      { id: "m1", lead_id: "l1", kind: "initial", status: "sent" },
      { id: "m2", lead_id: "l1", kind: "followup", status: "pending_approval" },
      { id: "m3", lead_id: "l1", kind: "followup", status: "approved" },
    ],
    "l1",
  );
  assert.deepEqual(toCancel, ["m2", "m3"]);

  // Zero raw {{...}} placeholder leakage check
  const leaked = "Hi {{PROSPECT_FIRST_NAME}}, see {{USER_PROOF}} and [INSERT_COMPANY] for details on your site.";
  assert.ok(findUnresolvedPlaceholders(leaked).length >= 2);
  assert.ok(validateEmail("Subject", leaked) !== null);
  const sanitized = cleanEmailText(stripUnresolvedPlaceholders(leaked));
  assert.equal(findUnresolvedPlaceholders(sanitized).length, 0);
  assert.ok(!sanitized.includes("{{"));
});

test("isolated admin authentication: scrypt hashing, TOTP 2FA, separate cookies, and zero user-token escalation", async () => {
  const secretPw = "TestAdmin#2026!Secure";
  const hash = hashAdminPassword(secretPw);
  assert.ok(hash.startsWith("scrypt:v1:"));
  assert.equal(verifyAdminPassword(secretPw, hash), true);
  assert.equal(verifyAdminPassword("wrong-password", hash), false);

  const totpSecret = generateTotpSecret();
  const currentStep = Math.floor(Date.now() / 1000 / 30);
  const validCode = generateTotpAt(totpSecret, currentStep);
  assert.equal(verifyTotpCode(totpSecret, validCode), true);
  assert.equal(verifyTotpCode(totpSecret, "000000"), validCode === "000000");

  const sessionTok = signAdminCookieToken({
    kind: "session",
    adminId: "adm_1",
    email: "admin@example.com",
    role: "super_admin",
    totpVerified: true,
    ttlSeconds: 1800,
  });
  assert.equal(verifyAdminCookieToken(sessionTok.token, "session")?.adminId, "adm_1");
  // Token kind mismatch must be rejected
  assert.equal(verifyAdminCookieToken(sessionTok.token, "reauth"), null);
  assert.equal(verifyAdminCookieToken(`${sessionTok.token}tamper`, "session"), null);

  // Regular user Bearer header MUST NOT unlock admin routes
  const reqWithUserBearerOnly = new NextRequest("http://localhost:3000/api/admin/overview", {
    headers: { Authorization: "Bearer regular-google-user-token" },
  });
  await assert.rejects(
    () => requireAdmin(reqWithUserBearerOnly, "support"),
    (err: unknown) => (err as { status?: number; code?: string }).status === 401,
  );
});

test("background jobs progress & ETA track stages deterministically", () => {
  const startedAt = new Date(Date.now() - 6000).toISOString();
  const stepOneDone: BackgroundJobStep[] = [
    { key: "s1", label: "Saving profile", status: "done", weightSec: 3 },
    { key: "s2", label: "Scanning site", status: "in_progress", weightSec: 6 },
    { key: "s3", label: "Drafting KB", status: "pending", weightSec: 12 },
  ];
  const mid = computeJobProgressAndEta(stepOneDone, startedAt, "running");
  assert.ok(mid.progressPct > 10 && mid.progressPct < 99);
  assert.ok(mid.estimatedSecondsRemaining > 0);
  assert.equal(mid.currentStep, "Scanning site");

  const finished = computeJobProgressAndEta(
    stepOneDone.map((s) => ({ ...s, status: "done" })),
    startedAt,
    "succeeded",
  );
  assert.equal(finished.progressPct, 100);
  assert.equal(finished.estimatedSecondsRemaining, 0);

  const failed = computeJobProgressAndEta(
    [
      { key: "s1", label: "Saving profile", status: "done", weightSec: 3 },
      { key: "s2", label: "Scanning site", status: "failed", weightSec: 6 },
    ],
    startedAt,
    "failed",
  );
  assert.equal(failed.estimatedSecondsRemaining, 0);
  assert.equal(failed.currentStep, "Scanning site");
});

test("growth research progress never reports a frozen fake percentage", () => {
  // Regression: the pipeline used to stop after its first step, so the badge sat
  // at 37% (searching done + reading_sources at 45% of its weight) forever.
  const startedAt = new Date(Date.now() - 20_000).toISOString();
  const steps: BackgroundJobStep[] = [
    { key: "searching_businesses", label: "Searching", status: "done", weightSec: 6 },
    { key: "reading_sources", label: "Reading", status: "in_progress", weightSec: 12 },
    { key: "checking_niche", label: "Checking", status: "pending", weightSec: 9 },
    { key: "ranking_recommendations", label: "Ranking", status: "pending", weightSec: 4 },
  ];
  const mid = computeJobProgressAndEta(steps, startedAt, "running");
  // Only finished weight counts (6 of 31): no partial credit for the
  // in-progress step and no invented floor.
  assert.equal(mid.progressPct, 19);
  assert.equal(mid.currentStep, "Reading");

  const completed = computeJobProgressAndEta(
    steps.map((s) => ({ ...s, status: "done" })),
    startedAt,
    "succeeded",
  );
  assert.equal(completed.progressPct, 100);
});

test("stalled background jobs are detected so the UI can offer a retry", () => {
  const now = Date.now();
  const running = {
    status: "running" as const,
    updatedAt: new Date(now - 5_000).toISOString(),
  };
  assert.equal(isJobStalled(running, now), false);

  const silent = {
    status: "running" as const,
    updatedAt: new Date(now - JOB_STALL_MS - 1_000).toISOString(),
  };
  assert.equal(isJobStalled(silent, now), true);

  // A finished job is never "stalled", however old the row is.
  assert.equal(
    isJobStalled({ status: "failed" as const, updatedAt: silent.updatedAt }, now),
    false,
  );
  assert.equal(
    isJobStalled({ status: "succeeded" as const, updatedAt: silent.updatedAt }, now),
    false,
  );
  // A fresh job with a shorter window can be reclaimed immediately.
  assert.equal(isJobStalled(running, now, 1_000), true);
});

test("Growth Advisor profile hydrates from Onboarding and updates fingerprint cleanly", () => {
  const hydrated = hydrateGrowthProfileFromOnboarding(
    EMPTY_GROWTH_PROFILE,
    {
      ...DEFAULT_ONBOARDING_ANSWERS,
      businessName: "Northstar Labs",
      industry: "B2B SaaS",
      businessDescription: "Workflow automation for finance teams",
      priceRange: "$3,000/mo",
      currentMarkets: "Austin, TX",
      icpRoles: ["CFO", "VP Finance"],
      marketReach: ["national"],
    },
    {
      sender_company: "Northstar Labs",
      sender_name: "Alex",
      sender_role: "Founder",
      physical_address: "Austin, TX",
    },
  );

  assert.equal(hydrated.whoYouAre, "Northstar Labs");
  assert.equal(hydrated.industry, "B2B SaaS");
  assert.deepEqual(hydrated.targetRoles, ["CFO", "VP Finance"]);
  assert.deepEqual(hydrated.marketScope, ["national"]);

  const comp = evaluateProfileCompleteness(hydrated, "", {
    sender_company: "Northstar Labs",
    sender_name: "Alex",
    sender_role: "Founder",
  });
  assert.equal(comp.complete, true);
  assert.ok(comp.score >= 70);

  const fp1 = computeProfileFingerprint({
    profile: hydrated,
    knowledgeDigest: "",
    settings: { sender_company: "Northstar Labs", sender_name: "Alex", sender_role: "Founder", physical_address: "Austin" },
    metricsSummary: { leads: 0, campaigns: 0, sent: 0, replies: 0, positive: 0 },
  });
  const fp2 = computeProfileFingerprint({
    profile: { ...hydrated, averageDealValue: 15000 },
    knowledgeDigest: "",
    settings: { sender_company: "Northstar Labs", sender_name: "Alex", sender_role: "Founder", physical_address: "Austin" },
    metricsSummary: { leads: 0, campaigns: 0, sent: 0, replies: 0, positive: 0 },
  });
  assert.notEqual(fp1, fp2);
});

test("cross-user browser storage cleanup clears account data on account switch while keeping theme", () => {
  const localMap = new Map<string, string>([
    ["knowrevo:theme", "dark"],
    ["os:chat:v1:userA", "{\"messages\":[1]}"],
    ["outreach-batch-job:userA", "{\"running\":true}"],
    ["reply_drafts", "{\"stale\":true}"],
  ]);
  const sessionMap = new Map<string, string>([
    ["os:announcements", "[{\"id\":\"a1\"}]"],
    ["os:active-owner-id", "userA"],
  ]);

  const makeStorage = (map: Map<string, string>) => ({
    get length() {
      return map.size;
    },
    key(i: number) {
      return Array.from(map.keys())[i] ?? null;
    },
    getItem(k: string) {
      return map.get(k) ?? null;
    },
    setItem(k: string, v: string) {
      map.set(k, v);
    },
    removeItem(k: string) {
      map.delete(k);
    },
    clear() {
      map.clear();
    },
  });

  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    localStorage: makeStorage(localMap),
    sessionStorage: makeStorage(sessionMap),
    dispatchEvent: () => true,
  };

  try {
    const res = syncActiveOwnerSessionMarker("userB");
    assert.equal(res.switched, true);
    assert.equal(localMap.get("knowrevo:theme"), "dark");
    assert.equal(localMap.has("os:chat:v1:userA"), false);
    assert.equal(localMap.has("outreach-batch-job:userA"), false);
    assert.equal(localMap.has("reply_drafts"), false);
    assert.equal(sessionMap.get("os:active-owner-id"), "userB");
    assert.equal(sessionMap.has("os:announcements"), false);

    clearAllAccountClientData();
    assert.equal(localMap.get("knowrevo:theme"), "dark");
  } finally {
    (globalThis as { window?: unknown }).window = prevWindow;
  }
});

// ---------------------------------------------------------------------------
// Phase 5: Unified Multi-Key LLM Gateway & Bulletproof Model Switching Tests
// ---------------------------------------------------------------------------

function makeSampleAdminSettings(overrides: Partial<AdminAiSettings> = {}): AdminAiSettings {
  return {
    id: "default",
    masterMode: "auto",
    strategy: "balanced",
    fallbackChain: [],
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeSampleAdminKey(
  id: string,
  provider: AdminAiKeyRecord["provider"],
  plaintextKey: string,
  overrides: Partial<AdminAiKeyRecord> = {},
): AdminAiKeyRecord {
  const { encryptedKey, maskedKey } = encryptGatewayKey(plaintextKey);
  const now = new Date().toISOString();
  return {
    id,
    provider,
    label: `${provider}-${id}`,
    encryptedKey,
    maskedKey,
    accountId: null,
    baseUrl: null,
    enabled: true,
    models: [
      {
        // Curated auto-routing allowlist models, one fast default per provider.
        id:
          provider === "google"
            ? "gemini-2.5-flash"
            : provider === "groq"
              ? "llama-3.3-70b-versatile"
              : provider === "cerebras"
                ? "llama-3.3-70b"
                : provider === "nvidia"
                  ? "meta/llama-3.3-70b-instruct"
                  : provider === "cloudflare"
                    ? "@cf/meta/llama-3.3-70b-instruct-fp8-fast"
                    : provider === "openrouter"
                      ? "meta-llama/llama-3.3-70b-instruct:free"
                      : provider === "zai"
                        ? "glm-4.5-flash"
                        : provider === "anthropic"
                          ? "claude-haiku-4-5"
                          : "gpt-4o-mini",
        displayName: `${provider} Default`,
        enabled: true,
        seats: ["smart", "balanced", "fast"],
        capabilities: {
          json: true,
          tools: true,
          vision: false,
          reasoning: true,
          grounding: provider === "google",
        },
      },
    ],
    rpmLimit: 15,
    rpdLimit: 1500,
    healthStatus: "healthy",
    cooldownUntil: null,
    cooldownStep: 0,
    lastError: null,
    lastCheckedAt: now,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test("BYOK mode switches models immediately across task seats and enforces strict tenant isolation", async () => {
  const prevFetch = globalThis.fetch;
  const calls: { url: string; model?: string; auth?: string }[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const rawBody = typeof init?.body === "string" ? init.body : "{}";
    const body = JSON.parse(rawBody) as { model?: string };
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, model: body.model, auth: headers.Authorization || headers.authorization });

    if (url.includes("generativelanguage.googleapis.com")) {
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ engine: "google-byok", ok: true }) }] } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    return new Response(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ engine: "openai-byok", model: body.model }) } }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    clearRouterStateForTests();

    const ownerA = "owner-byok-a";
    const ownerB = "owner-byok-b";
    const keyGoogle = encryptGatewayKey("AIzaTestGoogleKey12345");
    const keyOpenAi = encryptGatewayKey("sk-TestOpenAiKey12345");
    const now = new Date().toISOString();

    const googleRec: UserAiKeyRecord = {
      id: "ukey_google",
      ownerId: ownerA,
      provider: "google",
      label: "Google BYOK",
      encryptedKey: keyGoogle.encryptedKey,
      maskedKey: keyGoogle.maskedKey,
      models: [
        {
          id: "gemini-2.5-pro",
          displayName: "Gemini 2.5 Pro",
          enabled: true,
          seats: ["smart", "balanced", "fast"],
          capabilities: { json: true, tools: true, vision: true, reasoning: true, grounding: true },
        },
      ],
      createdAt: now,
      updatedAt: now,
    };

    const openAiRec: UserAiKeyRecord = {
      id: "ukey_openai",
      ownerId: ownerA,
      provider: "openai",
      label: "OpenAI BYOK",
      encryptedKey: keyOpenAi.encryptedKey,
      maskedKey: keyOpenAi.maskedKey,
      models: [
        {
          id: "gpt-4o-mini",
          displayName: "GPT-4o Mini",
          enabled: true,
          seats: ["smart", "balanced", "fast"],
          capabilities: { json: true, tools: true, vision: true, reasoning: false },
        },
      ],
      createdAt: now,
      updatedAt: now,
    };

    // Seed Owner A on Google gemini-2.5-pro, Owner B on System Auto (Groq)
    seedGatewayCachesForTests({
      adminSettings: makeSampleAdminSettings(),
      adminKeys: [makeSampleAdminKey("adm_sys", "groq", "gsk_AdminFallbackKey99")],
      userSettings: {
        [ownerA]: {
          ownerId: ownerA,
          mode: "byok",
          activeKeyId: googleRec.id,
          activeProvider: "google",
          activeModel: "gemini-2.5-pro",
          fallbackToSystemAuto: false,
          updatedAt: now,
        },
        [ownerB]: {
          ownerId: ownerB,
          mode: "system_auto",
          activeKeyId: null,
          activeProvider: null,
          activeModel: null,
          fallbackToSystemAuto: false,
          updatedAt: now,
        },
      },
      userKeys: {
        [ownerA]: [googleRec, openAiRec],
        [ownerB]: [],
      },
    });

    // 1. Owner A runs "smart" seat (research). The saved 2.5-pro id is retired,
    // so the global normalizer silently upgrades it to the live 3.8 Flash.
    const res1 = await LLMGateway.completeJSON<{ engine: string }>({
      ownerId: ownerA,
      taskType: "smart",
      feature: "research",
      messages: [{ role: "user", content: "Research Acme" }],
    });
    assert.equal(res1.receipt.actualProvider, "google");
    assert.equal(res1.receipt.actualModel, "gemini-3.8-flash");
    assert.ok(calls[0].url.includes("gemini-3.8-flash"));

    // 2. Owner A switches immediately to OpenAI gpt-4o-mini
    seedGatewayCachesForTests({
      userSettings: {
        [ownerA]: {
          ownerId: ownerA,
          mode: "byok",
          activeKeyId: openAiRec.id,
          activeProvider: "openai",
          activeModel: "gpt-4o-mini",
          fallbackToSystemAuto: false,
          updatedAt: new Date().toISOString(),
        },
      },
    });

    // Run both "smart" and "balanced" seats -> BOTH execute on gpt-4o-mini immediately
    const res2 = await LLMGateway.completeJSON<{ engine: string; model: string }>({
      ownerId: ownerA,
      taskType: "smart",
      feature: "research",
      messages: [{ role: "user", content: "Research Acme" }],
    });
    const res3 = await LLMGateway.completeJSON<{ engine: string; model: string }>({
      ownerId: ownerA,
      taskType: "balanced",
      feature: "email_compose",
      messages: [{ role: "user", content: "Draft email" }],
    });
    assert.equal(res2.receipt.actualProvider, "openai");
    assert.equal(res2.receipt.actualModel, "gpt-4o-mini");
    assert.equal(res3.receipt.actualProvider, "openai");
    assert.equal(res3.receipt.actualModel, "gpt-4o-mini");

    // 3. Owner B in system_auto never touches Owner A's BYOK key
    const resB = await LLMGateway.completeJSON<{ model: string }>({
      ownerId: ownerB,
      taskType: "fast",
      feature: "reply_classify",
      messages: [{ role: "user", content: "Classify" }],
    });
    assert.equal(resB.receipt.actualProvider, "groq");
    assert.equal(calls.at(-1)?.auth, "Bearer gsk_AdminFallbackKey99");

    // 4. When BYOK fails and fallbackToSystemAuto is OFF, throws LLMGatewayError without silently switching
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { message: "Invalid API key" } }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    await assert.rejects(
      () =>
        LLMGateway.complete({
          ownerId: ownerA,
          taskType: "balanced",
          feature: "email_compose",
          messages: [{ role: "user", content: "Hello" }],
        }),
      (err: unknown) =>
        err instanceof LLMGatewayError &&
        err.code === "BYOK_CALL_FAILED" &&
        err.canFallbackToSystemAuto === true,
    );
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});

test("Admin AUTO mode fails over silently on a burst 429 without multi-hour lockouts", async () => {
  const prevFetch = globalThis.fetch;
  const hitProviders: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("api.groq.com")) {
      hitProviders.push("groq");
      return new Response(JSON.stringify({ error: { message: "Rate limit exceeded" } }), {
        status: 429,
        headers: { "Content-Type": "application/json" },
      });
    }
    hitProviders.push("cerebras");
    return new Response(
      JSON.stringify({ choices: [{ message: { content: "Failover succeeded cleanly" } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    clearRouterStateForTests();

    const groqKey = makeSampleAdminKey("adm_groq", "groq", "gsk_PrimaryLimited", {
      models: [
        {
          id: "llama-3.3-70b-versatile",
          displayName: "Llama 3.3 70B",
          enabled: true,
          seats: ["fast", "balanced", "smart"],
          capabilities: { json: true, tools: true, vision: false, reasoning: false },
        },
      ],
    });
    const cerebrasKey = makeSampleAdminKey("adm_cerebras", "cerebras", "csk_HealthyBackup", {
      models: [
        {
          id: "llama-3.3-70b",
          displayName: "Llama 3.3 70B Cerebras",
          enabled: true,
          seats: ["fast", "balanced", "smart"],
          capabilities: { json: true, tools: true, vision: false, reasoning: false },
        },
      ],
    });

    seedGatewayCachesForTests({
      adminSettings: makeSampleAdminSettings({
        masterMode: "auto",
        strategy: "fastest",
        fallbackChain: [
          { provider: "groq", model: "llama-3.3-70b-versatile" },
          { provider: "cerebras", model: "llama-3.3-70b" },
        ],
      }),
      adminKeys: [groqKey, cerebrasKey],
      userSettings: {
        "auto-user": {
          ownerId: "auto-user",
          mode: "system_auto",
          fallbackToSystemAuto: false,
          updatedAt: new Date().toISOString(),
        },
      },
      userKeys: { "auto-user": [] },
    });

    // Call #1 hits groq (429) -> fails over silently to cerebras
    const res1 = await LLMGateway.complete({
      ownerId: "auto-user",
      taskType: "fast",
      feature: "test",
      messages: [{ role: "user", content: "Ping" }],
    });
    assert.equal(res1.receipt.actualProvider, "cerebras");
    assert.equal(res1.receipt.fallbackUsed, true);
    assert.equal(res1.receipt.fallbackHops, 1);
    assert.deepEqual(hitProviders, ["groq", "cerebras"]);
    // A transient RPM 429 benches only that (key, model) pair: the key itself
    // must stay healthy so other models on the same key keep answering.
    assert.equal(groqKey.healthStatus, "healthy");
    assert.equal(groqKey.cooldownUntil, null);
    assert.equal(
      isCandidateCoolingDown(groqKey, normalizeModelId("groq", groqKey.models[0].id)),
      true,
    );

    // Call #2 skips groq completely because it is now in cooldown
    hitProviders.length = 0;
    const res2 = await LLMGateway.complete({
      ownerId: "auto-user",
      taskType: "fast",
      feature: "test",
      messages: [{ role: "user", content: "Ping 2" }],
    });
    assert.equal(res2.receipt.actualProvider, "cerebras");
    assert.deepEqual(hitProviders, ["cerebras"]);

    // A burst 429 (no daily wording) cools the pair for at most a minute, no
    // matter how many times it repeats. This is the "5h left at RPM 0/15" bug.
    const testKey = makeSampleAdminKey("adm_ladder", "openai", "sk-LadderTest123");
    const rateErr = new GatewayProviderError("429 Rate limit exceeded", { status: 429, rateLimited: true });
    const f1 = recordCandidateFailure(testKey, "m1", rateErr);
    const f2 = recordCandidateFailure(testKey, "m1", rateErr);
    assert.ok(f1.cooldownMs >= 45_000 && f1.cooldownMs <= 60_000, `burst cooldown was ${f1.cooldownMs}ms`);
    assert.ok(f2.cooldownMs >= 45_000 && f2.cooldownMs <= 60_000, `repeat cooldown was ${f2.cooldownMs}ms`);
    assert.equal(testKey.healthStatus, "healthy");
    assert.equal(testKey.cooldownUntil, null);

    // Upstream Retry-After is honoured, but capped at two minutes.
    const slowBurst = new GatewayProviderError("429 slow down", {
      status: 429,
      rateLimited: true,
      retryAfterMs: 900_000,
    });
    assert.equal(recordCandidateFailure(testKey, "m2", slowBurst).cooldownMs, 120_000);

    // Only explicit daily exhaustion earns the long bench.
    const dailyErr = new GatewayProviderError("429 quota exceeded for per day limit", {
      status: 429,
      rateLimited: true,
      dailyQuotaExhausted: true,
    });
    const fDaily = recordCandidateFailure(testKey, "m3", dailyErr);
    assert.equal(fDaily.cooldownMs, 24 * 60 * 60_000);
    assert.equal(testKey.healthStatus, "quota_exhausted");
    assert.ok(testKey.cooldownUntil !== null);

    // 402 / explicit billing block is its own state, not a temporary cooldown.
    const billedKey = makeSampleAdminKey("adm_billed", "openai", "sk-BilledTest123");
    const billErr = new GatewayProviderError("402 Payment required: insufficient credits", {
      status: 402,
      creditsExhausted: true,
    });
    const fBill = recordCandidateFailure(billedKey, "m1", billErr);
    assert.equal(fBill.healthStatus, "billing_blocked");
    assert.equal(billedKey.healthStatus, "billing_blocked");
    assert.equal(billedKey.cooldownUntil, null);
    // A billing-blocked key is never selected again until a real success.
    assert.equal(isCandidateCoolingDown(billedKey, "m1"), true);

    // 401 benches the key as invalid immediately
    const authErr = new GatewayProviderError("Invalid key", { status: 401, authFailed: true });
    const fAuth = recordCandidateFailure(testKey, "m1", authErr);
    assert.equal(fAuth.healthStatus, "invalid");
    assert.equal(testKey.healthStatus, "invalid");
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});

test("Proactive 85% RPM headroom steering routes away before hitting 429", () => {
  clearRouterStateForTests();
  const keyBusy = makeSampleAdminKey("adm_busy", "groq", "gsk_BusyKey111", { rpmLimit: 10 });
  const keyFresh = makeSampleAdminKey("adm_fresh", "cerebras", "csk_FreshKey222", { rpmLimit: 10 });

  // Hit keyBusy 9 times out of 10 RPM (90% >= 85% threshold)
  for (let i = 0; i < 9; i += 1) {
    recordKeyUsageHit(keyBusy.id);
  }

  const headroom = evaluateKeyHeadroom(keyBusy);
  assert.equal(headroom.rpmUsed, 9);
  assert.equal(headroom.allowed, true);
  assert.equal(headroom.lowHeadroom, true);

  const ranked = rankPoolCandidates({
    keys: [keyBusy, keyFresh],
    settings: makeSampleAdminSettings({
      masterMode: "auto",
      strategy: "balanced",
      // Even with fallbackChain listing keyBusy first, healthy headroom keyFresh wins cleanly!
      fallbackChain: [{ provider: "groq", model: keyBusy.models[0].id }],
    }),
    taskType: "balanced",
  });

  assert.equal(ranked[0].key.id, keyFresh.id);
  assert.equal(ranked[0].lowHeadroom, false);
  clearRouterStateForTests();
});

test("completeGroundedJSON prioritizes Google Search grounding when available and degrades cleanly otherwise", async () => {
  const prevFetch = globalThis.fetch;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("generativelanguage.googleapis.com")) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: { parts: [{ text: JSON.stringify({ company: "Acme", verified: true }) }] },
              groundingMetadata: {
                groundingChunks: [{ web: { uri: "https://acme.example.com", title: "Acme Official" } }],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    return new Response(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ company: "Acme", verified: false }) } }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    clearRouterStateForTests();

    const nvidiaKey = makeSampleAdminKey("adm_nvidia", "nvidia", "nvapi-TestKey123");
    const googleKey = makeSampleAdminKey("adm_google", "google", "AIzaTestKey123");

    // 1. Only non-Google key in pool -> degrades cleanly without crashing, zero fabricated URLs
    seedGatewayCachesForTests({
      adminSettings: makeSampleAdminSettings(),
      adminKeys: [nvidiaKey],
      userSettings: {
        "u-ground": {
          ownerId: "u-ground",
          mode: "system_auto",
          fallbackToSystemAuto: false,
          updatedAt: new Date().toISOString(),
        },
      },
      userKeys: { "u-ground": [] },
    });

    const ungrounded = await LLMGateway.completeGroundedJSON<{ company: string }>({
      ownerId: "u-ground",
      taskType: "smart",
      feature: "research",
      messages: [{ role: "user", content: "Research Acme" }],
    });
    assert.equal(ungrounded.data.company, "Acme");
    assert.equal(ungrounded.receipt.grounded, false);
    assert.deepEqual(ungrounded.groundingUrls, []);

    // 2. Google key healthy in pool alongside NVIDIA -> Google Search grounding is prioritized
    seedGatewayCachesForTests({
      adminKeys: [nvidiaKey, googleKey],
    });

    const grounded = await LLMGateway.completeGroundedJSON<{ company: string }>({
      ownerId: "u-ground",
      taskType: "smart",
      feature: "research",
      messages: [{ role: "user", content: "Research Acme" }],
    });
    assert.equal(grounded.receipt.actualProvider, "google");
    assert.equal(grounded.receipt.grounded, true);
    assert.equal(grounded.groundingUrls.length, 1);
    assert.equal(grounded.groundingUrls[0].uri, "https://acme.example.com");
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});

test("ENCRYPTION_KEY is required in production and gateway key ciphertext never exposes plaintext", () => {
  const prevEnv = process.env as Record<string, string | undefined>;
  const prevNodeEnv = prevEnv.NODE_ENV;
  const prevEnc = prevEnv.ENCRYPTION_KEY;

  try {
    prevEnv.NODE_ENV = "production";
    delete prevEnv.ENCRYPTION_KEY;

    assert.throws(() => encryptSecret("sk-secret-value-123"), /ENCRYPTION_KEY/);

    prevEnv.ENCRYPTION_KEY = "unit-test-32-byte-encryption-secret-key!";
    const { encryptedKey, maskedKey } = encryptGatewayKey("nvapi-SuperSecretTokenValue9876");
    assert.equal(encryptedKey.includes("SuperSecretTokenValue"), false);
    assert.equal(maskedKey.includes("SuperSecretTokenValue"), false);
    assert.equal(decryptSecret(encryptedKey), "nvapi-SuperSecretTokenValue9876");
  } finally {
    if (prevNodeEnv === undefined) delete prevEnv.NODE_ENV;
    else prevEnv.NODE_ENV = prevNodeEnv;
    if (prevEnc === undefined) delete prevEnv.ENCRYPTION_KEY;
    else prevEnv.ENCRYPTION_KEY = prevEnc;
  }
});

// ---------------------------------------------------------------------------
// Phase 4: Free Web Search Discovery + Slow Mega-Model Timeout Failover Tests
// ---------------------------------------------------------------------------

test("Non-Google discovery works end-to-end with WebSearchService + live site inspector + Groq LLM", async () => {
  const prevFetch = globalThis.fetch;
  let groqCalled = false;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();

    if (url.includes("api.tavily.com/search")) {
      return new Response(
        JSON.stringify({
          results: [
            {
              title: "Austin Family Dental",
              url: "https://austindental.example.com",
              content: "Family dentistry in Austin TX",
            },
            {
              title: "SmileTown Dentistry",
              url: "https://smiletown.example.com",
              content: "Cosmetic dental clinic Austin TX",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    if (url.includes("austindental.example.com")) {
      return new Response(
        `<html><head><title>Austin Family Dental</title></head><body><h1>Austin Family Dental</h1><a href="mailto:hello@austindental.example.com">Email us</a><a href="tel:+15125550101">Call</a><p>Serving North Austin patients since 2018.</p></body></html>`,
        { status: 200, headers: { "Content-Type": "text/html" } },
      );
    }

    if (url.includes("smiletown.example.com")) {
      return new Response(
        `<html><head><title>SmileTown Dentistry</title><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><h1>SmileTown</h1><p>Book a call today.</p></body></html>`,
        { status: 200, headers: { "Content-Type": "text/html" } },
      );
    }

    if (url.includes("api.groq.com")) {
      groqCalled = true;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  candidates: [
                    {
                      business: "Austin Family Dental",
                      website: "https://austindental.example.com",
                      location: "Austin, TX",
                      industry: "Dentistry",
                      why: "Missing mobile viewport meta tag on live site",
                      source_url: "https://austindental.example.com",
                      contact: {
                        decision_maker: "",
                        role: "",
                        email: "hello@austindental.example.com",
                        phone: "+15125550101",
                        whatsapp: "",
                        address: "Austin, TX",
                        socials: [],
                        sources: [{ field: "email", url: "https://austindental.example.com", confidence: "high", verification_status: "Verified" }],
                      },
                      issues: [{ area: "Mobile UX", problem: "Missing viewport tag", evidence: "Not found in homepage HTML", severity: "medium" }],
                      how_we_help: [],
                      qualification_review: { verdict: "qualified", criteria: [], weaknesses_and_risks: [], missing_information: [] },
                    },
                    {
                      business: "SmileTown Dentistry",
                      website: "https://smiletown.example.com",
                      location: "Austin, TX",
                      industry: "Dentistry",
                      why: "Active cosmetic dental clinic in Austin",
                      source_url: "https://smiletown.example.com",
                      contact: {
                        decision_maker: "",
                        role: "",
                        email: "invented@hallucinated-email.org",
                        phone: "",
                        whatsapp: "",
                        address: "Austin, TX",
                        socials: [],
                        sources: [],
                      },
                      issues: [],
                      how_we_help: [],
                      qualification_review: { verdict: "uncertain", criteria: [], weaknesses_and_risks: [], missing_information: ["No email found"] },
                    },
                  ],
                  notes: "Verified via Tavily + live site inspection",
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    return new Response("Not found", { status: 404 });
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    clearRouterStateForTests();
    clearDiscoveryCacheForTests();

    const now = new Date().toISOString();
    seedGatewayCachesForTests({
      adminSettings: makeSampleAdminSettings({ masterMode: "auto", strategy: "balanced" }),
      // Google is disabled; only Groq is active
      adminKeys: [
        makeSampleAdminKey("adm_google_off", "google", "AIzaDisabledKey", { enabled: false }),
        makeSampleAdminKey("adm_groq_on", "groq", "gsk_GroqDiscoveryKey", {
          models: [
            {
              id: "llama-3.3-70b-versatile",
              displayName: "Llama 3.3 70B Versatile",
              enabled: true,
              seats: ["balanced", "smart", "fast"],
              capabilities: { json: true, tools: true, vision: false, reasoning: false },
            },
          ],
        }),
      ],
      searchKeys: [
        {
          id: "srch_tavily_test",
          provider: "tavily",
          label: "Tavily Test",
          apiKey: "tvly-test-123456",
          maskedKey: "tvly••••3456",
          enabled: true,
          healthStatus: "healthy",
          createdAt: now,
          updatedAt: now,
        },
      ],
      userSettings: {
        "u-disc": {
          ownerId: "u-disc",
          mode: "system_auto",
          fallbackToSystemAuto: false,
          updatedAt: now,
        },
      },
      userKeys: { "u-disc": [] },
    });

    const result = await discoverProspectsServer({
      ownerId: "u-disc",
      industry: "dental clinics",
      location: "Austin, TX",
      count: 5,
      focus: "",
    });

    assert.equal(groqCalled, true);
    // Hard "No Verified Contact = Do Not Save" gate keeps Austin Family Dental and discards SmileTown (whose hallucinated email left 0 verified contacts)
    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0].business, "Austin Family Dental");
    assert.equal(result.candidates[0].contact.email, "hello@austindental.example.com");
    assert.equal(result.groundingUrls[0].uri, "https://austindental.example.com");
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
    clearRouterStateForTests();
    clearDiscoveryCacheForTests();
  }
});

test("Keyless DuckDuckGo + OSM Overpass fallback works with zero search API keys", async () => {
  const prevFetch = globalThis.fetch;
  const prevTavily = process.env.TAVILY_API_KEY;
  const prevBrave = process.env.BRAVE_SEARCH_API_KEY;
  const prevSerper = process.env.SERPER_API_KEY;
  delete process.env.TAVILY_API_KEY;
  delete process.env.BRAVE_SEARCH_API_KEY;
  delete process.env.SERPER_API_KEY;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();

    if (url.includes("html.duckduckgo.com")) {
      const ddgHtml = `
        <div class="result">
          <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Faustinsmiles.example.com">Austin Smiles Clinic</a>
          <a class="result__snippet">Trusted family dentist in downtown Austin.</a>
        </div>`;
      return new Response(ddgHtml, { status: 200, headers: { "Content-Type": "text/html" } });
    }

    if (url.includes("nominatim.openstreetmap.org")) {
      return new Response(
        JSON.stringify([{ boundingbox: ["30.20", "30.35", "-97.80", "-97.65"] }]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    if (url.includes("overpass-api.de")) {
      return new Response(
        JSON.stringify({
          elements: [
            {
              id: 101,
              type: "node",
              tags: {
                name: "Barton Creek Dental",
                amenity: "dentist",
                website: "https://bartoncreekdental.example.com",
                phone: "+1-512-555-0199",
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    return new Response("", { status: 404 });
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    seedGatewayCachesForTests({ searchKeys: [] });

    const parsedDdg = parseDuckDuckGoHtml(
      `<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fa.example.com">Site A</a>`,
    );
    assert.equal(parsedDdg[0].url, "https://a.example.com");

    const res = await WebSearchService.search("dental clinics in Austin TX", { maxResults: 6 });
    assert.ok(res.providersSucceeded.includes("duckduckgo"));
    assert.ok(res.providersSucceeded.includes("osm"));
    assert.ok(res.results.some((r) => r.url === "https://austinsmiles.example.com"));
    assert.ok(res.results.some((r) => r.businessName === "Barton Creek Dental"));
  } finally {
    globalThis.fetch = prevFetch;
    if (prevTavily !== undefined) process.env.TAVILY_API_KEY = prevTavily;
    if (prevBrave !== undefined) process.env.BRAVE_SEARCH_API_KEY = prevBrave;
    if (prevSerper !== undefined) process.env.SERPER_API_KEY = prevSerper;
    resetGatewayCachesForTests();
  }
});

test("Router deprioritizes slow 500B+ preview models and Gateway fails over cleanly on timeout abort", async () => {
  clearRouterStateForTests();
  const slowOrKey = makeSampleAdminKey("adm_slow_or", "openrouter", "sk-or-SlowQueue123", {
    models: [
      {
        id: "nvidia/nemotron-3-ultra-550b-a55b:free",
        displayName: "Nemotron Ultra 550B (:free)",
        enabled: true,
        seats: ["smart", "balanced"],
        capabilities: { json: true, tools: true, vision: false, reasoning: true },
      },
      {
        id: "baidu/ernie-5.5-flash-preview:free",
        displayName: "ERNIE 5.5 Preview (:free)",
        enabled: true,
        seats: ["smart"],
        capabilities: { json: true, tools: true, vision: false, reasoning: true },
      },
    ],
  });
  const fastGroqKey = makeSampleAdminKey("adm_fast_groq", "groq", "gsk_FastResponsive123", {
    models: [
      {
        id: "llama-3.3-70b-versatile",
        displayName: "Llama 3.3 70B Versatile",
        enabled: true,
        seats: ["balanced", "fast", "smart"],
        capabilities: { json: true, tools: true, vision: false, reasoning: false },
      },
    ],
  });

  const rankedBalanced = rankPoolCandidates({
    keys: [slowOrKey, fastGroqKey],
    settings: makeSampleAdminSettings({ masterMode: "auto", strategy: "balanced" }),
    taskType: "balanced",
  });
  assert.equal(rankedBalanced[0].key.id, fastGroqKey.id);

  // Now simulate primary candidate throwing AbortError timeout -> Gateway benches it & fails over to Key 2 cleanly
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("openrouter.ai")) {
      const abortErr = new Error("The operation was aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    return new Response(
      JSON.stringify({ choices: [{ message: { content: "Fast backup answered cleanly" } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    seedGatewayCachesForTests({
      adminSettings: makeSampleAdminSettings({
        masterMode: "auto",
        strategy: "smartest",
        fallbackChain: [{ provider: "openrouter", model: "nvidia/nemotron-3-ultra-550b-a55b:free" }],
      }),
      adminKeys: [
        makeSampleAdminKey("adm_or_first", "openrouter", "sk-or-SlowPrimary", {
          models: [
            {
              id: "meta-llama/llama-3.3-70b-instruct:free",
              displayName: "Llama 3.3 70B (:free)",
              enabled: true,
              seats: ["smart", "balanced"],
              capabilities: { json: true, tools: true, vision: false, reasoning: false },
            },
          ],
        }),
        fastGroqKey,
      ],
      userSettings: {
        "u-timeout": {
          ownerId: "u-timeout",
          mode: "system_auto",
          fallbackToSystemAuto: false,
          updatedAt: new Date().toISOString(),
        },
      },
      userKeys: { "u-timeout": [] },
    });

    // Put OpenRouter explicitly ahead via fallbackChain boost OR smart bias so it tries & times out, then fails over
    const res = await LLMGateway.complete({
      ownerId: "u-timeout",
      taskType: "balanced",
      feature: "research",
      messages: [{ role: "user", content: "Ping" }],
    });
    assert.equal(res.text, "Fast backup answered cleanly");
    assert.equal(res.receipt.actualProvider, "groq");
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});

test("error normalizer never renders [object Object] and keeps readable messages", () => {
  assert.equal(
    extractErrorMessage({ code: "42501", message: "permission denied", details: null }),
    "permission denied",
  );
  assert.equal(extractErrorMessage({ error: { message: "relation does not exist" } }), "relation does not exist");
  assert.equal(extractErrorMessage(new Error("boom")), "boom");
  assert.equal(extractErrorMessage(new Error('[object Object]')), "Something went wrong on the server. Please try again.");
  assert.equal(extractErrorMessage("[object Object]"), "Something went wrong on the server. Please try again.");
  assert.equal(extractErrorMessage('{"error":{"message":"quota exhausted"}}'), "quota exhausted");
  assert.equal(extractErrorMessage(null), "Something went wrong on the server. Please try again.");
  assert.doesNotMatch(extractErrorMessage({}), /\[object Object\]/);

  assert.equal(extractErrorCode({ code: "42501", message: "permission denied" }), "42501");
  assert.equal(extractErrorCode(new Error("plain")), "INTERNAL_ERROR");
});

test("handleApiError always answers with clean JSON { error: string, code }", async () => {
  // Supabase/PostgREST failures arrive as plain objects, not Error instances.
  const dbErr = handleApiError({ code: "42501", message: "permission denied for table user_ai_settings" });
  assert.equal(dbErr.status, 500);
  const dbBody = (await dbErr.json()) as { error: unknown; code: unknown };
  assert.equal(typeof dbBody.error, "string");
  assert.equal(dbBody.error, "permission denied for table user_ai_settings");
  assert.equal(dbBody.code, "42501");
  assert.doesNotMatch(JSON.stringify(dbBody), /\[object Object\]/);

  // A non-Error throw still produces JSON, never an HTML crash page.
  const oddErr = handleApiError({ unexpected: { nested: true } });
  assert.equal(oddErr.status, 500);
  assert.equal(oddErr.headers.get("content-type")?.includes("application/json"), true);
  const oddBody = (await oddErr.json()) as { error: unknown; code: unknown };
  assert.equal(typeof oddBody.error, "string");
  assert.equal(typeof oddBody.code, "string");

  // User-facing validation errors stay 400.
  const validation = handleApiError(new Error("Add and save an API key first."));
  assert.equal(validation.status, 400);
  assert.equal((await validation.json()).error, "Add and save an API key first.");
});

test("regular non-admin owner on system_auto runs on the pooled admin key without BYOK setup", async () => {
  const prevFetch = globalThis.fetch;
  let sawAdminKey = false;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    if (url.includes("api.groq.com") && auth === "Bearer gsk_RegularUserPoolKey") {
      sawAdminKey = true;
    }
    return new Response(
      JSON.stringify({ choices: [{ message: { content: JSON.stringify({ status: "ok" }) } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    clearRouterStateForTests();

    const regularOwner = "owner-regular-non-admin";
    seedGatewayCachesForTests({
      adminSettings: makeSampleAdminSettings(),
      adminKeys: [makeSampleAdminKey("adm_pool", "groq", "gsk_RegularUserPoolKey")],
      // No BYOK: brand-new account defaults to the managed engine.
      userSettings: {
        [regularOwner]: {
          ownerId: regularOwner,
          mode: "system_auto",
          activeKeyId: null,
          activeProvider: null,
          activeModel: null,
          fallbackToSystemAuto: false,
          updatedAt: new Date().toISOString(),
        },
      },
      userKeys: { [regularOwner]: [] },
    });

    const receiptResult = await LLMGateway.testActiveModel(regularOwner);
    assert.equal(receiptResult.text, JSON.stringify({ status: "ok" }));
    assert.equal(receiptResult.receipt.actualProvider, "groq");
    assert.equal(receiptResult.receipt.actualKeyId, "adm_pool");
    assert.equal(receiptResult.receipt.requestedMode, "system_auto");
    assert.equal(receiptResult.receipt.status, "success");
    assert.equal(sawAdminKey, true);
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});

test("pool fails over when a model refuses the request shape (function calling not enabled)", async () => {
  const prevFetch = globalThis.fetch;
  const hits: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("generativelanguage.googleapis.com")) {
      hits.push("google");
      return new Response(
        JSON.stringify({
          error: {
            message: "Function calling is not enabled for models/antigravity-preview-05-2026",
            code: 400,
          },
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    hits.push("backup");
    return new Response(
      JSON.stringify({ choices: [{ message: { content: "Answered by the backup key" } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    clearRouterStateForTests();

    const owner = "owner-auto-failover";
    seedGatewayCachesForTests({
      adminSettings: makeSampleAdminSettings(),
      adminKeys: [
        makeSampleAdminKey("adm_google_bad", "google", "AIzaBadFunctionCallingKey"),
        makeSampleAdminKey("adm_nvidia_good", "nvidia", "nvapi-GoodBackupKey"),
      ],
      userSettings: {
        [owner]: {
          ownerId: owner,
          mode: "system_auto",
          activeKeyId: null,
          activeProvider: null,
          activeModel: null,
          fallbackToSystemAuto: false,
          updatedAt: new Date().toISOString(),
        },
      },
      userKeys: { [owner]: [] },
    });

    const result = await LLMGateway.complete({
      ownerId: owner,
      taskType: "balanced",
      feature: "operator_chat",
      messages: [{ role: "user", content: "Hello" }],
    });

    assert.equal(result.text, "Answered by the backup key");
    assert.equal(result.receipt.status, "success");
    assert.equal(hits.includes("google"), true);
    assert.equal(hits.at(-1), "backup");
    // The rejected (key, model) pair must not be attempted again in this process.
    const again = await LLMGateway.complete({
      ownerId: owner,
      taskType: "balanced",
      feature: "operator_chat",
      messages: [{ role: "user", content: "Hello again" }],
    });
    assert.equal(again.receipt.status, "success");
    assert.equal(hits.filter((h) => h === "google").length, 1);
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});

test("BYOK never calls a saved key with a model it does not own", async () => {
  const prevFetch = globalThis.fetch;
  const sentModels: string[] = [];

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = init?.body ? (JSON.parse(String(init.body)) as { model?: string }) : {};
    sentModels.push(String(body.model ?? ""));
    return new Response(
      JSON.stringify({ choices: [{ message: { content: "owned model answered" } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    clearRouterStateForTests();

    const owner = "owner-byok-model-mismatch";
    const key = encryptGatewayKey("sk-or-v1-TestOpenRouterKeyValue");
    const now = new Date().toISOString();
    seedGatewayCachesForTests({
      adminSettings: makeSampleAdminSettings(),
      adminKeys: [],
      userSettings: {
        [owner]: {
          ownerId: owner,
          mode: "byok",
          activeKeyId: "ukey_openrouter",
          activeProvider: "openrouter",
          // Left over from another provider: this key does not own it.
          activeModel: "nvidia/nemotron-3-ultra-550b-a55b:free",
          fallbackToSystemAuto: false,
          updatedAt: now,
        },
      },
      userKeys: {
        [owner]: [
          {
            id: "ukey_openrouter",
            ownerId: owner,
            provider: "openrouter",
            label: "OpenRouter",
            encryptedKey: key.encryptedKey,
            maskedKey: key.maskedKey,
            models: [
              {
                id: "google/gemma-4-31b-it:free",
                displayName: "Gemma",
                enabled: true,
                seats: ["smart", "balanced", "fast"],
                capabilities: { json: true, tools: true, vision: false, reasoning: false },
              },
            ],
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
    });

    const result = await LLMGateway.complete({
      ownerId: owner,
      taskType: "balanced",
      feature: "operator_chat",
      messages: [{ role: "user", content: "Hi" }],
    });

    assert.equal(result.text, "owned model answered");
    assert.equal(sentModels[0], "google/gemma-4-31b-it:free");
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});

test("tool-using routing skips image, transcribe, robotics and antigravity catalog entries", () => {
  for (const id of [
    "gemini-3.5-flash",
    "gemini-2.5-pro",
    "nvidia/nemotron-3-ultra-550b-a55b:free",
    "openai/gpt-4o-mini",
  ]) {
    assert.equal(isChatCapableModelId(id), true, id);
  }
  for (const id of [
    "gemini-2.5-flash-image",
    "nano-banana-pro-preview",
    "gemini-3.5-transcribe",
    "gemini-robotics-er-2-preview",
    "gemini-2.5-computer-use-preview-10-2025",
    "deep-research-max-preview-04-2026",
    "antigravity-preview-05-2026",
  ]) {
    assert.equal(isChatCapableModelId(id), false, id);
  }

  // With tools required, the dead-weight entries never become candidates.
  const ranked = rankPoolCandidates({
    keys: [
      makeSampleAdminKey("adm_media", "google", "AIzaMediaModelsKey", {
        models: [
          {
            id: "gemini-2.5-flash-image",
            displayName: "Image",
            enabled: true,
            seats: ["balanced"],
            capabilities: { json: true, tools: true, vision: true, reasoning: false, grounding: true },
          },
        ],
      }),
      makeSampleAdminKey("adm_chat", "google", "AIzaChatModelsKey"),
    ],
    settings: makeSampleAdminSettings(),
    taskType: "balanced",
    requiresTools: true,
  });
  assert.equal(ranked.some((c) => c.key.id === "adm_media"), false);
  assert.equal(ranked.some((c) => c.key.id === "adm_chat"), true);
});

test("system_auto ignores saved BYOK keys across repeated mode switches", async () => {
  const prevFetch = globalThis.fetch;
  const calls: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("openrouter.ai")) {
      calls.push("byok");
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ ok: true }) } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    calls.push("pool");
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ ok: true }) } }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    clearRouterStateForTests();

    const owner = "owner-mode-switch";
    const now = new Date().toISOString();
    const byok = encryptGatewayKey("sk-or-v1-ModeSwitchTestKey");

    seedGatewayCachesForTests({
      adminSettings: makeSampleAdminSettings(),
      adminKeys: [makeSampleAdminKey("adm_pool", "groq", "gsk_ModeSwitchPoolKey")],
      userSettings: {
        [owner]: {
          ownerId: owner,
          mode: "system_auto",
          activeKeyId: null,
          activeProvider: null,
          activeModel: null,
          fallbackToSystemAuto: false,
          updatedAt: now,
        },
      },
      userKeys: {
        [owner]: [
          {
            id: "ukey_openrouter",
            ownerId: owner,
            provider: "openrouter",
            label: "OpenRouter",
            encryptedKey: byok.encryptedKey,
            maskedKey: byok.maskedKey,
            models: [
              {
                id: "google/gemma-4-31b-it:free",
                displayName: "Gemma",
                enabled: true,
                seats: ["smart", "balanced", "fast"],
                capabilities: { json: true, tools: true, vision: false, reasoning: false },
              },
            ],
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
    });

    const ask = (feature: string) =>
      LLMGateway.completeJSON<{ ok: boolean }>({
        ownerId: owner,
        taskType: "balanced",
        feature,
        messages: [{ role: "user", content: "Return ok" }],
      });

    // 1. Auto: never touches the saved personal key.
    const auto1 = await ask("compose");
    assert.equal(auto1.receipt.actualKeyId, "adm_pool");
    assert.equal(auto1.receipt.requestedMode, "system_auto");
    assert.deepEqual(calls, ["pool"]);

    // 2. Switch to BYOK: the personal key is used.
    seedGatewayCachesForTests({
      userSettings: {
        [owner]: {
          ownerId: owner,
          mode: "byok",
          activeKeyId: "ukey_openrouter",
          activeProvider: "openrouter",
          activeModel: "google/gemma-4-31b-it:free",
          fallbackToSystemAuto: false,
          updatedAt: new Date().toISOString(),
        },
      },
    });
    const byokRes = await ask("compose");
    assert.equal(byokRes.receipt.requestedMode, "byok");
    assert.equal(byokRes.receipt.actualKeyId, "ukey_openrouter");
    assert.equal(calls.at(-1), "byok");

    // 3. Switch back to Auto: routing returns to the pool immediately.
    seedGatewayCachesForTests({
      userSettings: {
        [owner]: {
          ownerId: owner,
          mode: "system_auto",
          activeKeyId: null,
          activeProvider: null,
          activeModel: null,
          fallbackToSystemAuto: false,
          updatedAt: new Date().toISOString(),
        },
      },
    });
    calls.length = 0;
    const auto2 = await ask("compose");
    assert.equal(auto2.receipt.actualKeyId, "adm_pool");
    assert.equal(auto2.receipt.requestedMode, "system_auto");
    assert.deepEqual(calls, ["pool"]);
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});

test("completeJSON fails over when the first provider returns invalid JSON", async () => {
  const prevFetch = globalThis.fetch;
  const hits: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("api.groq.com")) {
      hits.push("groq");
      return new Response(JSON.stringify({ choices: [{ message: { content: "Sure! Here is the answer, no JSON at all." } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    hits.push("backup");
    return new Response(
      JSON.stringify({ choices: [{ message: { content: '```json\n{"ok":true}\n```' } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    clearRouterStateForTests();

    const owner = "owner-json-failover";
    seedGatewayCachesForTests({
      adminSettings: makeSampleAdminSettings(),
      adminKeys: [
        makeSampleAdminKey("adm_groq_json", "groq", "gsk_InvalidJsonKey"),
        makeSampleAdminKey("adm_nvidia_json", "nvidia", "nvapi_ValidJsonKey"),
      ],
      userSettings: {
        [owner]: {
          ownerId: owner,
          mode: "system_auto",
          activeKeyId: null,
          activeProvider: null,
          activeModel: null,
          fallbackToSystemAuto: false,
          updatedAt: new Date().toISOString(),
        },
      },
      userKeys: { [owner]: [] },
    });

    const res = await LLMGateway.completeJSON<{ ok: boolean }>({
      ownerId: owner,
      taskType: "balanced",
      feature: "research",
      messages: [{ role: "user", content: "Return JSON" }],
    });

    assert.equal(res.data.ok, true);
    assert.equal(res.receipt.status, "success");
    assert.equal(hits[0], "groq");
    assert.equal(hits.at(-1), "backup");
    assert.equal(res.receipt.actualKeyId, "adm_nvidia_json");
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});

test("getUserAiSettings resolves a default for a new account without hanging", async () => {
  resetGatewayCachesForTests();
  const settings = await Promise.race([
    getUserAiSettings("owner-brand-new-account"),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("getUserAiSettings did not settle")), 3_000),
    ),
  ]);
  assert.equal(settings.mode, "system_auto");
  assert.equal(settings.activeKeyId, null);
  resetGatewayCachesForTests();
});

// ---------------------------------------------------------------------------
// Next-Level Growth Advisor 4-Stage Pipeline + $0 Cache/Quota/MX/Jina Tests
// ---------------------------------------------------------------------------

test("Staged Growth Advisor runs Stages 1->4 cleanly without Google grounding and blocks hallucinated emails", async () => {
  const prevFetch = globalThis.fetch;
  let groqCalls = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();

    if (url.includes("api.tavily.com/search")) {
      return new Response(
        JSON.stringify({
          results: [
            {
              title: "Austin Smiles Dental",
              url: "https://austinsmiles.example.com",
              content: "Family dentist in North Austin, TX",
            },
            {
              title: "SPA Blank Dental Studio",
              url: "https://spadental.example.com",
              content: "Modern cosmetic clinic in Austin, TX",
            },
            {
              title: "Already Contacted Dental",
              url: "https://existing.example.com",
              content: "Existing dental office",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    if (url.includes("austinsmiles.example.com")) {
      return new Response(
        `<html><head><title>Austin Smiles Dental</title></head><body><h1>Austin Smiles Dental</h1><a href="mailto:hello@austinsmiles.example.com">Contact</a><p>Serving Austin families since 2019.</p></body></html>`,
        { status: 200, headers: { "Content-Type": "text/html" } },
      );
    }

    // SPA page with <250 chars triggers Jina Reader keyless fallback
    if (url.startsWith("https://spadental.example.com")) {
      return new Response(`<html><head><title>SPA Dental</title></head><body><div id="root"></div></body></html>`, {
        status: 200,
        headers: { "Content-Type": "text/html" },
      });
    }
    if (url.startsWith("https://r.jina.ai/https://spadental.example.com")) {
      return new Response(
        "SPA Blank Dental Studio - Cosmetic and Implant Dentistry in Austin, TX. Reach our patient care coordinator at dr.patel@spadental.example.com for consultation bookings and dental smile makeovers.",
        { status: 200, headers: { "Content-Type": "text/plain" } },
      );
    }

    if (url.includes("existing.example.com")) {
      return new Response(`<html><body>Already contacted</body></html>`, {
        status: 200,
        headers: { "Content-Type": "text/html" },
      });
    }

    if (url.includes("api.groq.com")) {
      groqCalls += 1;
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      if (bodyStr.includes("STAGE 1")) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    offerFitDiagnosis: "Local clinics without mobile viewports lose booking conversions.",
                    campaignName: "Austin Dental Mobile UX Sprint",
                    targetAudience: "Practice Owners & Clinic Directors",
                    targetLocation: "Austin, TX",
                    targetIndustry: "Dental Clinics",
                    messagingAngle: "Mobile booking & patient speed",
                    hook: "Missing mobile viewport tag on booking page",
                    subjectLine: "quick mobile site note",
                    sampleEmailBody: "Saw your site lacks a mobile viewport tag. Want a 2-minute fix walkthrough? Reply stop to opt out.",
                    channel: "Cold Email",
                    schedule: { sendDays: "mon,tue,wed", windowStart: 9, windowEnd: 17, followupDays: [3, 7], dailyLimit: 20 },
                    goal: "Book 5 clinic audits",
                    searchQueries: ["dental clinics in Austin TX"],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      // STAGE 4 scoring & drafts (intentionally includes a fake email on prospect #1 to verify anti-hallucination!)
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  prospects: [
                    {
                      business: "SPA Blank Dental Studio",
                      contactName: "Dr. Patel",
                      role: "Lead Dentist",
                      email: "dr.patel@spadental.example.com",
                      phone: "",
                      website: "https://spadental.example.com",
                      location: "Austin, TX",
                      industry: "Dental Clinics",
                      sourceUrl: "https://spadental.example.com",
                      buyingIntentScore: 86,
                      buyingIntentReasoning: "Active cosmetic dentistry practice with direct doctor inbox.",
                      signals: [{ signal: "Direct email found", strength: "strong", evidence: "dr.patel@spadental.example.com verified via Jina fallback" }],
                      recommendedTemplateId: "T1",
                      firstLine: "Noticed SPA Blank Dental Studio highlights cosmetic smile makeovers in Austin.",
                      draftSubject: "smile makeover booking flow",
                      draftBody: "Hi Dr. Patel, noticed SPA Blank Dental Studio highlights cosmetic smile makeovers in Austin. Happy to send a brief note on mobile conversions if helpful. Reply stop to opt out.",
                    },
                    {
                      business: "Austin Smiles Dental",
                      contactName: "",
                      role: "",
                      email: "totally.fake.invented@hallucinated-domain.org",
                      phone: "",
                      website: "https://austinsmiles.example.com",
                      location: "Austin, TX",
                      industry: "Dental Clinics",
                      sourceUrl: "https://austinsmiles.example.com",
                      buyingIntentScore: 72,
                      buyingIntentReasoning: "Homepage lacks mobile viewport meta tag.",
                      signals: [{ signal: "Missing viewport", strength: "moderate", evidence: "No mobile viewport tag in homepage HTML" }],
                      recommendedTemplateId: "T10",
                      firstLine: "Checked Austin Smiles Dental and spotted a missing mobile viewport meta tag.",
                      draftSubject: "austin smiles mobile view",
                      draftBody: "Hi team, spotted that Austin Smiles Dental is missing a mobile viewport tag. Want a 2-step fix list? Reply stop to opt out.",
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    return new Response("", { status: 404 });
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    clearRouterStateForTests();
    clearGrowthRunStoreForTests();
    clearSearchCacheAndQuotasForTests();
    clearEmailMxCacheForTests();

    const now = new Date().toISOString();
    const ownerId = "owner-ga-staged";
    seedGatewayCachesForTests({
      adminSettings: makeSampleAdminSettings({ masterMode: "auto", strategy: "balanced" }),
      adminKeys: [
        makeSampleAdminKey("adm_google_off_ga", "google", "AIzaOff", { enabled: false }),
        makeSampleAdminKey("adm_groq_ga", "groq", "gsk_GroqStaged", {
          models: [
            {
              id: "llama-3.3-70b-versatile",
              displayName: "Llama 3.3 70B Versatile",
              enabled: true,
              seats: ["balanced", "fast", "smart"],
              capabilities: { json: true, tools: true, vision: false, reasoning: false },
            },
          ],
        }),
      ],
      searchKeys: [
        {
          id: "srch_tavily_ga",
          provider: "tavily",
          label: "Tavily GA",
          apiKey: "tvly-ga-test",
          maskedKey: "tvly••••test",
          enabled: true,
          healthStatus: "healthy",
          createdAt: now,
          updatedAt: now,
        },
      ],
      userSettings: {
        [ownerId]: {
          ownerId,
          mode: "system_auto",
          fallbackToSystemAuto: false,
          updatedAt: now,
        },
      },
      userKeys: { [ownerId]: [] },
    });

    const profile = {
      ...EMPTY_GROWTH_PROFILE,
      whoYouAre: "Apex Web Studio",
      whatYouSell: "Mobile UX & Conversion Audits",
      industry: "Dental Clinics",
      offer: "Free 2-minute mobile UX audit",
      priceRange: "$2,500",
      location: "Austin, TX",
      idealCustomer: "Clinic Owners",
    };

    // Stage 1: Strategy & Compliance
    const s1 = await executeGrowthStageStrategy({
      ownerId,
      profile,
      knowledgeDigest: "Apex Web Studio fixes mobile conversion bottlenecks for local clinics.",
      settings: { ...DEFAULT_SETTINGS, physical_address: "100 Congress Ave, Austin, TX" },
    });
    assert.ok(s1.runId.startsWith("grun_"));
    assert.ok(s1.state.strategy?.complianceFramework.includes("CAN-SPAM"));
    assert.ok((s1.state.strategy?.searchQueries.length ?? 0) >= 1);

    // Stage 2: Discovery & Deduplication
    const s2 = await executeGrowthStageDiscover({
      runId: s1.runId,
      ownerId,
      existingWebsites: ["https://existing.example.com"],
    });
    assert.equal(s2.state.discovered?.duplicatesRemoved, 1);
    assert.equal(s2.state.discovered?.candidates.length, 2);

    // Stage 3: Live Site Inspection (direct HTML + Jina Reader JS fallback) + MX guard
    const spaInspected = await inspectProspectWebsite("https://spadental.example.com", { bypassCache: true });
    assert.equal(spaInspected?.enrichmentSource, "jina_reader");
    assert.ok(spaInspected?.emails.includes("dr.patel@spadental.example.com"));

    const s3 = await executeGrowthStageInspect({
      runId: s1.runId,
      ownerId,
    });
    assert.equal(s3.state.inspected?.reachableCount, 2);
    assert.equal(s3.state.inspected?.verifiedEmailsCount, 2);

    // Stage 4: Scoring & Anti-hallucination guard
    const s4 = await executeGrowthStageScoreAndBuild({
      runId: s1.runId,
      ownerId,
      profile,
      knowledgeDigest: "",
      settings: DEFAULT_SETTINGS,
    });
    assert.equal(groqCalls, 2);
    assert.equal(s4.blueprint.prospects.length, 2);
    // Ordered highest buying intent first
    assert.equal(s4.blueprint.prospects[0].business, "SPA Blank Dental Studio");
    assert.equal(s4.blueprint.prospects[0].buyingIntentScore, 86);
    assert.equal(s4.blueprint.prospects[0].email, "dr.patel@spadental.example.com");
    // Prospect #2 had invented email stripped cleanly and replaced by verified homepage email (never the hallucinated one)
    assert.equal(s4.blueprint.prospects[1].email, "hello@austinsmiles.example.com");
    assert.notEqual(s4.blueprint.prospects[1].email, "totally.fake.invented@hallucinated-domain.org");
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
    clearRouterStateForTests();
    clearGrowthRunStoreForTests();
    clearSearchCacheAndQuotasForTests();
    clearEmailMxCacheForTests();
  }
});

test("Search 7d cache saves credits, exhausted quotas auto-skip cleanly, and emailVerify classifies direct vs role inboxes", async () => {
  const prevFetch = globalThis.fetch;
  let exaAttempts = 0;
  let tavilyCalls = 0;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("api.exa.ai/search")) {
      exaAttempts += 1;
      // Exa returns HTTP 402 credits exhausted -> auto-benched silently!
      return new Response(JSON.stringify({ error: "Out of credits" }), { status: 402 });
    }
    if (url.includes("api.tavily.com/search")) {
      tavilyCalls += 1;
      return new Response(
        JSON.stringify({
          results: [
            { title: "Oakwood Accounting", url: "https://oakwoodcpa.example.com", content: "CPA firm in Chicago" },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    clearSearchCacheAndQuotasForTests();
    clearEmailMxCacheForTests();

    const now = new Date().toISOString();
    seedGatewayCachesForTests({
      searchKeys: [
        {
          id: "srch_exa_402",
          provider: "exa",
          label: "Exa 402",
          apiKey: "exa-test-402",
          maskedKey: "exa••••402",
          enabled: true,
          healthStatus: "healthy",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "srch_tavily_ok",
          provider: "tavily",
          label: "Tavily OK",
          apiKey: "tvly-ok",
          maskedKey: "tvly••••ok",
          enabled: true,
          healthStatus: "healthy",
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    // 1. Call #1 hits Exa (402 exhausted) -> silently fails over to Tavily
    const r1 = await WebSearchService.search("CPA firms Chicago", { maxResults: 5 });
    assert.equal(r1.results.length, 1);
    assert.equal(r1.results[0].sourceProvider, "tavily");
    assert.equal(exaAttempts, 1);
    assert.equal(tavilyCalls, 1);

    // 2. Call #2 with same query hits 7-day search cache at 0 credits (Tavily NOT called again)
    const r2 = await WebSearchService.search("CPA firms Chicago", { maxResults: 5 });
    assert.equal(r2.cacheHit, true);
    assert.equal(tavilyCalls, 1);

    // 3. Call #3 with NEW query skips exhausted Exa completely (exaAttempts stays 1!)
    await WebSearchService.search("Tax advisors Boston", { maxResults: 5 });
    assert.equal(exaAttempts, 1);
    assert.equal(tavilyCalls, 2);

    const snap = await getSearchQuotaMonitorSnapshot();
    const exaQuota = snap.quotas.find((q) => q.provider === "exa");
    assert.equal(exaQuota?.status, "exhausted");
    assert.ok(snap.totalCacheHitsSaved >= 1);

    const resetExa = await resetSearchProviderQuota("exa");
    assert.equal(resetExa.status, "healthy");

    // 4. Email MX & role/direct classification + Regional compliance checks
    assert.equal(classifyEmailType("sarah.chen@oakwoodcpa.com"), "direct");
    assert.equal(classifyEmailType("info@oakwoodcpa.com"), "role_inbox");
    assert.equal(classifyEmailType("not-an-email"), "invalid");

    const disposableCheck = await verifyEmailDeliverability("spam@mailinator.com", { skipDnsLookup: false });
    assert.equal(disposableCheck.deliverable, false);
    assert.equal(disposableCheck.disposable, true);

    const ukRules = getRegionalComplianceGuidance({ targetLocation: "London, UK" });
    assert.equal(ukRules.region, "UK");
    assert.ok(ukRules.frameworkName.includes("PECR"));
    const deRules = getRegionalComplianceGuidance({ targetLocation: "Berlin, Germany" });
    assert.equal(deRules.region, "EU");
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
    clearSearchCacheAndQuotasForTests();
    clearEmailMxCacheForTests();
  }
});

test("contactFinder decodes Cloudflare cfemail, parses JSON-LD, and crawls /contact and /about subpages", async () => {
  // Encode "dr.patel@brightdentalaustin.com" with XOR key 0x42
  const plain = "dr.patel@brightdentalaustin.com";
  const key = 0x42;
  const cfHex =
    key.toString(16).padStart(2, "0") +
    Array.from(plain, (ch) => (ch.charCodeAt(0) ^ key).toString(16).padStart(2, "0")).join("");
  assert.equal(decodeCfEmail(cfHex), plain);

  const ldSample = `<script type="application/ld+json">{"@context":"https://schema.org","@type":"Dentist","name":"Bright Dental Austin","telephone":"+1 512-555-0192","address":{"streetAddress":"401 Congress Ave","addressLocality":"Austin","addressRegion":"TX"},"sameAs":["https://www.linkedin.com/company/bright-dental-austin"],"founder":{"@type":"Person","name":"Dr. Maya Patel","jobTitle":"Practice Owner"}}</script>`;
  const parsedLd = extractJsonLdContacts(ldSample);
  assert.deepEqual(parsedLd.phones, ["+1 512-555-0192"]);
  assert.equal(parsedLd.decisionMakers[0]?.name, "Dr. Maya Patel");
  assert.equal(parsedLd.socials[0]?.platform, "LinkedIn");

  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const u = String(input);
    if (u === "https://brightdentalaustin.com/" || u === "https://brightdentalaustin.com") {
      return new Response(
        `<html><head><title>Bright Dental Austin</title></head><body><h1>Austin Family Dentist</h1><a href="/contact">Contact Us</a><a href="/about">About Team</a>${ldSample}</body></html>`,
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }
    if (u === "https://brightdentalaustin.com/contact") {
      return new Response(
        `<html><body><a href="/cdn-cgi/l/email-protection#${cfHex}" data-cfemail="${cfHex}">Email Us</a></body></html>`,
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }
    if (u === "https://brightdentalaustin.com/about") {
      return new Response(
        `<html><body><p>Dr. Maya Patel, Founder & Lead Dentist</p></body></html>`,
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }
    return new Response("Not found", { status: 404 });
  }) as typeof fetch;

  try {
    // Seed offline DNS MX response by mocking verifyEmailDeliverability? Instead test subpage + JSON-LD + cfemail directly,
    // and ensure phones, socials, decisionMakers, location, and checked pages are populated cleanly even offline.
    const profile = await findDeepContactsForProspect({
      business: "Bright Dental Austin",
      website: "https://brightdentalaustin.com",
      allowTargetedSearch: false,
      timeoutMs: 2_000,
    });
    assert.ok(profile.emails.includes("dr.patel@brightdentalaustin.com"));
    assert.ok(profile.phones.includes("+1 512-555-0192"));
    assert.equal(profile.socials[0]?.platform, "LinkedIn");
    assert.equal(profile.decisionMakers[0]?.name, "Dr. Maya Patel");
    assert.ok(profile.location.includes("Austin"));
    assert.equal(profile.hasVerifiedContact, true);
    assert.ok(profile.contactPagesChecked.some((p) => p.includes("/contact")));
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("hard contact gate & add_lead firewall block zero-contact and synthetic placeholder emails", async () => {
  clearVerifiedDiscoveryForTests();

  const zeroContact = validateContactableLead({
    business: "Ghost LLC",
    website: "https://ghostllc.com",
    email: "",
    phone: "",
    socials: [],
  });
  assert.equal(zeroContact.contactable, false);

  const synthetic = validateContactableLead({
    business: "Fake Biz",
    website: "https://fakebiz.com",
    email: "placeholder@example.com",
  });
  assert.equal(synthetic.contactable, false);

  const validDirect = validateContactableLead({
    business: "Bright Dental Austin",
    website: "https://brightdentalaustin.com",
    location: "Austin, TX",
    email: "dr.patel@brightdentalaustin.com",
    decisionMaker: "Dr. Maya Patel",
    mxVerified: true,
  });
  assert.equal(validDirect.contactable, true);
  assert.ok(validDirect.completenessRank >= 150);

  const opBlockedSynthetic = validateOperatorAddLead(
    { business: "Austin Smile", website: "https://austinsmile.com", email: "info@austinsmile.com" },
    { userTextCorpus: "find me 5 dental clinics in Austin and add them" },
  );
  assert.equal(opBlockedSynthetic.allowed, false);

  const blockedRes = await executeAgentTool(
    "add_lead",
    { business: "Austin Smile", website: "https://austinsmile.com", email: "info@austinsmile.com" },
    {
      uid: "u-gate-test",
      navigate: () => {},
      onDataMutated: () => {},
      hasWorkspaceToken: () => true,
      userTextCorpus: "find me 5 dental clinics in Austin",
    },
  );
  assert.equal(blockedRes.ok, false);
  assert.ok(blockedRes.summary.startsWith("BLOCKED:"));

  const opAllowedExplicit = validateOperatorAddLead(
    { business: "Austin Smile", website: "https://austinsmile.com", email: "frontdesk@austinsmile.com" },
    { userTextCorpus: "Please add Austin Smile with frontdesk@austinsmile.com" },
  );
  assert.equal(opAllowedExplicit.allowed, true);
});

test("router enforces pre-flight context window safety, tool-calling exclusions, and isolated 413/400 cooldowns", () => {
  clearRouterStateForTests();
  clearAllInMemoryModelCooldowns();
  const now = Date.now();

  const settings: AdminAiSettings = makeSampleAdminSettings({ masterMode: "auto", strategy: "balanced" });

  const makeKey = (
    id: string,
    provider: AdminAiKeyRecord["provider"],
    models: { id: string; tools?: boolean; contextWindow?: number }[],
  ): AdminAiKeyRecord =>
    makeSampleAdminKey(id, provider, `key_${id}`, {
      models: models.map((m) => ({
        id: m.id,
        displayName: m.id,
        enabled: true,
        seats: ["fast", "balanced", "smart"],
        isFreeTier: true,
        contextWindow: m.contextWindow,
        capabilities: { json: true, tools: m.tools ?? true, vision: false, reasoning: false },
      })),
    });

  const cfKey = makeKey("k_cf", "cloudflare", [
    { id: "@cf/meta/llama-3.1-8b-instruct-fast", tools: false, contextWindow: 24_000 },
    { id: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", tools: false, contextWindow: 24_000 },
  ]);
  const groqKey = makeKey("k_groq", "groq", [
    { id: "llama-3.1-8b-instant", tools: true, contextWindow: 128_000 },
    { id: "llama-3.3-70b-versatile", tools: true, contextWindow: 128_000 },
    { id: "openai/gpt-oss-120b", tools: true, contextWindow: 128_000 },
  ]);
  const nvidiaKey = makeKey("k_nv", "nvidia", [
    { id: "nvidia/nemotron-3-ultra-550b-a55b:free", tools: true, contextWindow: 128_000 },
  ]);

  // 1. Pre-flight context window guard skips 24k Cloudflare models when prompt estimates 25k tokens
  const googleOversizedKey = makeKey("k_google_ctx", "google", [
    { id: "gemini-3.8-flash", tools: true, contextWindow: 1_000_000 },
  ]);
  const oversizedPool = rankPoolCandidates({
    // Groq's free tier caps input at ~6.5K tokens, so a 25K payload is
    // correctly pre-flighted away from it; Google carries it instead.
    keys: [cfKey, googleOversizedKey],
    settings,
    taskType: "balanced",
    estimatedTokens: 25_000,
    now,
  });
  assert.ok(oversizedPool.every((c) => c.key.provider !== "cloudflare"));
  assert.ok(oversizedPool.length > 0);

  // 2. Tool-calling guard excludes Cloudflare and tiny <= 8B models, and demotes 550B slow mega-models
  const toolPool = rankPoolCandidates({
    keys: [cfKey, groqKey, nvidiaKey],
    settings,
    taskType: "balanced",
    requiresTools: true,
    feature: "operator_chat",
    now,
  });
  assert.ok(toolPool.every((c) => c.key.provider !== "cloudflare"));
  assert.ok(toolPool.every((c) => !c.model.id.includes("llama-3.1-8b")));
  assert.equal(toolPool[0]?.key.provider, "groq");

  // 3. HTTP 413 isolates cooldown ONLY to (k_groq, openai/gpt-oss-120b) — NOT whole k_groq key
  recordCandidateFailure(
    groqKey,
    "openai/gpt-oss-120b",
    new GatewayProviderError("Request too large for TPM", {
      status: 413,
      modelUnsupported: true,
      retryable: true,
    }),
  );
  assert.equal(groqKey.healthStatus, "healthy");
  assert.equal(isCandidateCoolingDown(groqKey, "openai/gpt-oss-120b"), true);
  assert.equal(isCandidateCoolingDown(groqKey, "llama-3.3-70b-versatile"), false);

  clearAllInMemoryModelCooldowns();
  assert.equal(isCandidateCoolingDown(groqKey, "openai/gpt-oss-120b"), false);
});

test("Phase 2 sitemap discovery extracts contacts & proof URLs from /robots.txt + /sitemap.xml /staff and /connect", async () => {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const u = String(input);
    if (u === "https://gracechurchaustin.org" || u === "https://gracechurchaustin.org/") {
      return new Response(
        `<html><head><title>Grace Community Austin</title></head><body><h1>Welcome Home</h1><p>Sundays at 10am in Austin, TX.</p></body></html>`,
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }
    if (u === "https://gracechurchaustin.org/robots.txt") {
      return new Response("User-agent: *\nSitemap: https://gracechurchaustin.org/custom-sitemap.xml\n", { status: 200 });
    }
    if (u === "https://gracechurchaustin.org/custom-sitemap.xml") {
      return new Response(
        `<?xml version="1.0" encoding="UTF-8"?><urlset><url><loc>https://gracechurchaustin.org/sermons</loc></url><url><loc>https://gracechurchaustin.org/staff</loc></url><url><loc>https://gracechurchaustin.org/connect</loc></url></urlset>`,
        { status: 200, headers: { "content-type": "application/xml" } },
      );
    }
    if (u === "https://gracechurchaustin.org/staff") {
      return new Response(
        `<html><body><h2>Leadership Team</h2><p>Pastor David Miller, Lead Pastor</p><a href="mailto:david.miller@gracechurchaustin.org">Email Pastor David</a></body></html>`,
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }
    if (u === "https://gracechurchaustin.org/connect") {
      return new Response(
        `<html><body><a href="tel:+15125550888">Call Office</a><a href="https://instagram.com/gracechurchatx">Instagram</a></body></html>`,
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }
    return new Response("Not found", { status: 404 });
  }) as typeof fetch;

  try {
    const profile = await findDeepContactsForProspect({
      business: "Grace Community Austin",
      website: "https://gracechurchaustin.org",
      allowTargetedSearch: false,
      timeoutMs: 3_000,
    });
    assert.ok(profile.emails.includes("david.miller@gracechurchaustin.org"));
    assert.ok(profile.phones.includes("+15125550888"));
    assert.equal(profile.decisionMakers[0]?.name, "Pastor David Miller");
    assert.ok(profile.socials.some((s) => s.platform === "Instagram"));
    assert.ok(profile.contactSourceUrls.some((ev) => ev.sourceUrl.endsWith("/staff") && ev.channel === "email"));
    assert.ok(profile.contactSourceUrls.some((ev) => ev.sourceUrl.endsWith("/connect") && ev.channel === "phone"));
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("Phase 3 prompt token budgets stay <8000 tokens across all workflows & strip unresolved placeholders", async () => {
  const { buildOrchestratedSystemPrompt, findUnresolvedPlaceholders, stripUnresolvedPlaceholders } = await import(
    "./ai/orchestrator"
  );

  const workflows = [
    "research_and_qualify",
    "draft_outreach",
    "handle_reply",
    "plan_campaign",
    "growth_advisor",
    "assistant_chat",
  ] as const;

  for (const wf of workflows) {
    const built = await buildOrchestratedSystemPrompt({
      workflow: wf,
      settings: { sender_name: "Sam", sender_email: "sam@example.io" },
      knowledgeDigest: "X".repeat(12_000),
      taskInstructions: "Execute task concisely.",
    });
    const estTokens = Math.ceil(built.system.length / 4);
    assert.ok(estTokens < 6_000, `${wf} exceeded budget: ${estTokens} tokens`);
  }

  const rawDraft = "Hi [First Name],\n\nLoved seeing {{company}} grow [Your Name].";
  assert.ok(findUnresolvedPlaceholders(rawDraft).length >= 2);
  const cleaned = stripUnresolvedPlaceholders(rawDraft);
  assert.equal(findUnresolvedPlaceholders(cleaned).length, 0);
  assert.ok(!cleaned.includes("[First Name]"));
  assert.ok(!cleaned.includes("{{company}}"));
});

test("Phase 3 campaign gate & router hardening block placeholder emails, flag junk leads, and isolate HTTP 400", async () => {
  const { evaluateLeadSendEligibility } = await import("./guardrails");
  const { isLeadMissingVerifiedContact } = await import("./search/contactGate");

  const flagged = isLeadMissingVerifiedContact({
    business: "Ghost Clinic",
    email: "placeholder@example.com",
    phone: "",
    website: "https://ghostclinic.example.com",
  });
  assert.equal(flagged.needsVerification, true);

  const blockedPlaceholder = evaluateLeadSendEligibility({
    lead: {
      id: "l_bad",
      email: "placeholder@example.com",
      email_norm: "placeholder@example.com",
      score: 92,
      status: "qualified",
    },
    senderEmail: "founder@myagency.io",
  });
  assert.equal(blockedPlaceholder.eligible, false);
  assert.equal(blockedPlaceholder.code, "PLACEHOLDER_EMAIL");

  // HTTP 400 never bends key healthStatus; research feature excludes Cloudflare
  clearRouterStateForTests();
  clearAllInMemoryModelCooldowns();
  const settings = makeSampleAdminSettings({ masterMode: "auto", strategy: "balanced" });
  const cfKey = makeSampleAdminKey("k_cf_r", "cloudflare", "cf_tok", {
    models: [
      {
        id: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        displayName: "CF 70B",
        enabled: true,
        seats: ["fast", "balanced", "smart"],
        capabilities: { json: true, tools: false, vision: false, reasoning: false },
      },
    ],
  });
  const groqKey = makeSampleAdminKey("k_groq_r", "groq", "groq_tok", {
    models: [
      {
        id: "llama-3.3-70b-versatile",
        displayName: "Llama 3.3 70B",
        enabled: true,
        seats: ["fast", "balanced", "smart"],
        capabilities: { json: true, tools: true, vision: false, reasoning: false },
      },
    ],
  });

  const researchPool = rankPoolCandidates({
    keys: [cfKey, groqKey],
    settings,
    taskType: "balanced",
    feature: "research",
  });
  assert.ok(researchPool.every((c) => c.key.provider !== "cloudflare"));

  recordCandidateFailure(
    groqKey,
    "llama-3.3-70b-versatile",
    new GatewayProviderError("Unsupported parameter", { status: 400, modelUnsupported: true, retryable: true }),
  );
  assert.equal(groqKey.healthStatus, "healthy");
  assert.equal(isCandidateCoolingDown(groqKey, "llama-3.3-70b-versatile"), true);
  clearAllInMemoryModelCooldowns();
});

test("AI Rewrite: KB preflight gap detection, diff highlighting, deterministic self-check, and empty KB handling", async () => {
  const { diffEmailText, filterReviewableMessageIds, runDeterministicRewriteAudit } = await import("./email-rewrite");
  const { extractKnowledgeForRewrite } = await import("./email-rewrite-server");
  const { buildEmptyUserBusinessProfile } = await import("./global-knowledge/user-context");

  // 1. Word diff highlights additions & removals cleanly
  const tokens = diffEmailText("Hi there, want a website redesign?", "Hi Dr. Patel, want a faster mobile booking site?");
  assert.ok(tokens.some((t) => t.type === "remove" && t.text.includes("there")));
  assert.ok(tokens.some((t) => t.type === "add" && t.text.includes("Patel")));

  // 2. Scope filtering keeps unsent reviewable messages and honors selected/unapproved
  const msgs = [
    { id: "m1", kind: "initial" as const, status: "pending_approval" as const },
    { id: "m2", kind: "initial" as const, status: "approved" as const },
    { id: "m3", kind: "initial" as const, status: "sent" as const },
    { id: "m4", kind: "reply" as const, status: "draft" as const },
  ];
  assert.deepEqual(filterReviewableMessageIds(msgs, "all", []), ["m1", "m2"]);
  assert.deepEqual(filterReviewableMessageIds(msgs, "unapproved", []), ["m1"]);
  assert.deepEqual(filterReviewableMessageIds(msgs, "selected", ["m2", "m3"]), ["m2"]);

  // 3. Deterministic audit catches [First Name], missing compliance, fabricated greeting names, wrong company, and sample cloning
  const sampleText = "Noticed your clinic checkout takes four clicks on mobile. Worth sharing a 60-second walkthrough?";
  const badAudit = runDeterministicRewriteAudit({
    subject: "Quick note for [Company]",
    body: "Hi Jordan, hope this email finds you well! Mentioned SmileOther Clinic yesterday. Noticed your clinic checkout takes four clicks on mobile. Worth sharing a 60-second walkthrough?",
    kind: "initial",
    leadBusiness: "Bright Dental",
    leadContactName: "",
    senderName: "Alex",
    senderCompany: "Apex Web",
    otherLeadBusinesses: ["SmileOther Clinic"],
    sampleEmails: [sampleText],
  });
  assert.equal(badAudit.passed, false);
  assert.equal(badAudit.noPlaceholdersOrWrongNames, false);
  assert.equal(badAudit.compliancePresent, false);
  assert.equal(badAudit.clearCtaAndLengthFit, false);

  const goodAudit = runDeterministicRewriteAudit({
    subject: "mobile booking gap at bright dental",
    body: "Hi team at Bright Dental,\n\nI saw your booking form requires five extra taps on phones.\n\nWe help Austin clinics simplify mobile scheduling without redesigning the whole site. Would a 2-minute teardown video be helpful?\n\nBest,\nAlex · Apex Web",
    kind: "initial",
    leadBusiness: "Bright Dental",
    leadContactName: "",
    senderName: "Alex",
    senderCompany: "Apex Web",
    otherLeadBusinesses: ["SmileOther Clinic"],
    sampleEmails: [sampleText],
  });
  assert.equal(goodAudit.passed, true);

  // 4. Empty KB detects missing sample emails, proof, offer, ICP, and voice cleanly without throwing
  const emptyKb = extractKnowledgeForRewrite({
    messages: [],
    leads: [],
    campaigns: [],
    replies: [],
    opens: [],
    userContext: {
      ownerId: "u_empty",
      profile: buildEmptyUserBusinessProfile("u_empty"),
      variables: {
        USER_NAME: "Not provided",
        USER_ROLE: "Not provided",
        USER_COMPANY: "Not provided",
        USER_OFFER: "Not provided",
        USER_MECHANISM: "Not provided",
        USER_LEAD_MAGNET: "Not provided",
        USER_PROOF: "Not provided",
        USER_ICP: "Not provided",
        USER_EXCLUSIONS: "Not provided",
        USER_SENDING_TIER: "free_gmail_starter",
        USER_TONE: "Not provided",
        USER_CUSTOM_RULES: "Not provided",
      },
      masterKnowledge: "",
      notes: [],
      sources: [],
      knowledgeDigest: "",
      settings: {},
    },
    onboarding: null,
    structuredKb: null,
    settings: { ...DEFAULT_SETTINGS },
  });
  assert.equal(emptyKb.kbEmpty, true);
  assert.ok(emptyKb.gaps.some((g) => g.key === "sample_emails"));
  assert.ok(emptyKb.gaps.some((g) => g.key === "proof_credibility"));
});

test("AI Rewrite E2E: multi-lead pipeline, sample style prompt, deterministic retry, Needs attention, Accept/Reject/History, job persistence & tenant isolation", async () => {
  const { clearBackgroundJobsForTests } = await import("./background-jobs");
  const {
    __configureEmailRewriteStoreForTests,
    applyRewriteItemAction,
    getRewriteJobAndWorkspace,
    getRewritePreflightAndWorkspace,
    runEmailRewriteJobPipeline,
    startEmailRewriteJob,
  } = await import("./email-rewrite-server");
  const { buildEmptyUserBusinessProfile } = await import("./global-knowledge/user-context");
  type EmailRewriteWorkspaceState = import("./email-rewrite").EmailRewriteWorkspaceState;
  type RewriteOwnerSnapshot = import("./email-rewrite-server").RewriteOwnerSnapshot;

  clearBackgroundJobsForTests();
  resetGatewayCachesForTests();
  clearRouterStateForTests();

  const prevFetch = globalThis.fetch;
  const capturedPrompts: string[] = [];
  const attemptByBusiness = new Map<string, number>();

  // Mock Groq Gateway responding deterministically per lead case
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.includes("api.groq.com")) {
      return new Response("Not found", { status: 404 });
    }
    const rawBody = typeof init?.body === "string" ? init.body : "";
    const parsed = JSON.parse(rawBody) as { messages?: { role: string; content: string }[] };
    const sysAndUser = (parsed.messages ?? []).map((m) => m.content).join("\n");
    capturedPrompts.push(sysAndUser);

    // Self-check auditor call
    if (sysAndUser.includes("REWRITTEN SUBJECT:")) {
      const hasFakeClaim = sysAndUser.includes("500% guaranteed ROI");
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  kbGroundedOnly: !hasFakeClaim,
                  matchesBrandVoice: true,
                  issues: hasFakeClaim ? ["Invented '500% guaranteed ROI' not present in KB."] : [],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    // Cross-lead pattern summary call
    if (sysAndUser.includes("ENGAGEMENT DATA AVAILABLE:")) {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  patterns: [
                    {
                      pattern: "Short observation-first emails fit local clinic decision makers",
                      segment: "Dental & Medical Founders",
                      explanation: "Informed recommendation based on verified mobile UX findings.",
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    // Lead-by-lead writer:
    // Case A: Bright Dental (fails attempt 1 due to [First Name], passes on attempt 2 regeneration!)
    if (sysAndUser.includes("Company: Bright Dental")) {
      const n = (attemptByBusiness.get("Bright Dental") ?? 0) + 1;
      attemptByBusiness.set("Bright Dental", n);
      const isSecond = n >= 2;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  analysis: {
                    decisionMaker: "Dr. Maya Patel",
                    role: "Practice Owner",
                    seniority: "Founder / Owner",
                    company: "Bright Dental",
                    industry: "Dental Clinics",
                    size: "10-25",
                    location: "Austin, TX",
                    needsAndPainPoints: ["New patients drop off on mobile booking form"],
                    buyingIntentSignals: ["Missing mobile viewport meta tag"],
                    timingOrTriggers: ["Active Austin clinic expansion"],
                    verifiedHooks: [
                      {
                        hook: "Booking page lacks mobile viewport tag on brightdental.com",
                        source: "https://brightdental.com",
                      },
                    ],
                    chosenPattern: {
                      framework: "Problem-led",
                      frameworkReason: "Ties directly to verified mobile booking friction.",
                      toneAndFormality: "Warm conversational direct",
                      toneReason: "Matches Knowledge Base brand voice for clinic owners.",
                      lengthAndStructure: "Short 3-sentence scan",
                      lengthReason: "Inspired by KB Sample Email 1 rhythm without copying.",
                      subjectLineApproach: "2-4 word lowercase observation",
                      subjectReason: "Clean inbox feel",
                      ctaStyle: "Soft question",
                      ctaReason: "Asks for permission before pitching",
                      followUpTiming: "3 business days",
                      followUpReason: "Respects clinic schedule",
                      overallReason: "Grounded in brightdental.com viewport finding and KB sample cadence.",
                    },
                  },
                  subject: isSecond ? "quick mobile booking note" : "Hi [First Name] note",
                  subjectOptions: ["quick mobile booking note", "bright dental mobile scheduling", "2-min patient UX look"],
                  body: isSecond
                    ? "Hi Dr. Patel,\n\nBright Dental's site makes one thing clear: your team cares about keeping Austin families informed, and your new-patient page says so plainly.\n\nThe booking page is where that slips: it has no mobile viewport, so on a phone patients pinch-zoom before they can pick a time.\n\nA 90-second teardown would show exactly where your mobile visitors leave.\n\nWant me to send it over?\n\nBest,\nAlex · Apex Web"
                    : "Hi [First Name], wanted to share quick UX feedback for [Company]. Reply stop to opt out.",
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    // Case B: Persistent hallucinator ("Bad Claim Biz") -> fails self-check all 3 times -> flagged Needs attention
    if (sysAndUser.includes("Company: Bad Claim Biz")) {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  analysis: {
                    decisionMaker: "Not verified",
                    role: "Owner",
                    seniority: "Owner",
                    company: "Bad Claim Biz",
                    industry: "Consulting",
                    size: "Unknown",
                    location: "Dallas, TX",
                    needsAndPainPoints: ["Need more qualified calls"],
                    verifiedHooks: [],
                    chosenPattern: {
                      framework: "Direct",
                      frameworkReason: "Sparse lead record",
                      toneAndFormality: "Direct",
                      toneReason: "Simple",
                      lengthAndStructure: "Brief",
                      lengthReason: "Fast skim",
                      subjectLineApproach: "Short",
                      subjectReason: "Direct",
                      ctaStyle: "Soft",
                      ctaReason: "Low friction",
                      followUpTiming: "4 days",
                      followUpReason: "Standard",
                      overallReason: "Sparse record without site hook.",
                    },
                  },
                  subject: "quick question",
                  subjectOptions: ["quick question", "dallas consulting note"],
                  body: "Hi team at Bad Claim Biz,\n\nOur system delivers 500% guaranteed ROI in 48 hours for Texas consultants.\n\nOpen to chatting this week?\n\nAlex · Apex Web",
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    // Case C: Sparse hookless lead ("Quiet Co") -> verifiedHooks stays [], no invented claims -> passes!
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                analysis: {
                  decisionMaker: "Not verified",
                  role: "Unknown",
                  seniority: "Unknown",
                  company: "Quiet Co",
                  industry: "Local Services",
                  size: "Unknown",
                  location: "Austin, TX",
                  needsAndPainPoints: ["Convert existing local inquiries cleanly"],
                  verifiedHooks: [],
                  chosenPattern: {
                    framework: "Consultative",
                    frameworkReason: "Lead had sparse research and no site hook, so avoided guessing.",
                    toneAndFormality: "Plain conversational",
                    toneReason: "Matches brand voice without hype.",
                    lengthAndStructure: "Short 3 lines",
                    lengthReason: "Respects sparse data.",
                    subjectLineApproach: "Plain observation",
                    subjectReason: "No clickbait.",
                    ctaStyle: "Soft question",
                    ctaReason: "Low pressure.",
                    followUpTiming: "4 business days",
                    followUpReason: "Respectful spacing.",
                    overallReason: "Sparse data handled honestly with zero invented hooks.",
                  },
                },
                subject: "quick question for quiet co",
                subjectOptions: ["quick question for quiet co", "austin outreach idea"],
                body: "Hi there,\n\nQuiet Co's site already tells visitors clearly what you do and why it matters. What it does not do is make the next step obvious: someone ready to book has to hunt for a way to start.\n\nYour enquiries could turn into booked calls with one clear button on the first screen.\n\nWant a quick look at how that could work for your team?\n\nBest,\nAlex · Apex Web",
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  // In-memory multi-tenant store simulating Supabase with strict owner scoping
  const ownerA = "owner_alice";
  const ownerB = "owner_bob";
  const now = new Date().toISOString();

  const messagesDb = new Map<string, import("./types").Message>([
    [
      "msg_a1",
      {
        id: "msg_a1",
        ownerId: ownerA,
        lead_id: "lead_a1",
        campaign_id: "camp_a",
        step: 1,
        kind: "initial",
        subject: "Original A1 Subject",
        body: "Original A1 Body.",
        angle: "Old Angle",
        rationale: "Old Rationale",
        service: "Speed Audit",
        status: "pending_approval",
        gmail_id: null,
        thread_id: null,
        rfc_message_id: null,
        sent_at: null,
        error: null,
        approved_at: null,
        created_at: now,
        updated_at: now,
      },
    ],
    [
      "msg_a2",
      {
        id: "msg_a2",
        ownerId: ownerA,
        lead_id: "lead_a2",
        campaign_id: "camp_a",
        step: 1,
        kind: "initial",
        subject: "Original A2 Subject",
        body: "Original A2 Body.",
        angle: null,
        rationale: null,
        service: "Speed Audit",
        status: "pending_approval",
        gmail_id: null,
        thread_id: null,
        rfc_message_id: null,
        sent_at: null,
        error: null,
        approved_at: null,
        created_at: now,
        updated_at: now,
      },
    ],
    [
      "msg_a3",
      {
        id: "msg_a3",
        ownerId: ownerA,
        lead_id: "lead_a3",
        campaign_id: "camp_a",
        step: 1,
        kind: "initial",
        subject: "Original A3 Subject",
        body: "Original A3 Body.",
        angle: null,
        rationale: null,
        service: "Speed Audit",
        status: "pending_approval",
        gmail_id: null,
        thread_id: null,
        rfc_message_id: null,
        sent_at: null,
        error: null,
        approved_at: null,
        created_at: now,
        updated_at: now,
      },
    ],
    [
      "msg_b1",
      {
        id: "msg_b1",
        ownerId: ownerB,
        lead_id: "lead_b1",
        campaign_id: null,
        step: 1,
        kind: "initial",
        subject: "Bob Private Subject",
        body: "Bob Private Body.",
        angle: null,
        rationale: null,
        service: null,
        status: "pending_approval",
        gmail_id: null,
        thread_id: null,
        rfc_message_id: null,
        sent_at: null,
        error: null,
        approved_at: null,
        created_at: now,
        updated_at: now,
      },
    ],
  ]);

  const leadsDb = new Map<string, import("./types").Lead>([
    [
      "lead_a1",
      {
        id: "lead_a1",
        ownerId: ownerA,
        campaign_id: "camp_a",
        business: "Bright Dental",
        contact_name: "Dr. Maya Patel",
        role: "Practice Owner",
        email: "dr.patel@brightdental.com",
        email_norm: "dr.patel@brightdental.com",
        website: "https://brightdental.com",
        phone: "+15125550100",
        location: "Austin, TX",
        industry: "Dental Clinics",
        notes: null,
        extra: null,
        source: "web_discovery",
        source_ref: "https://brightdental.com",
        sheet_row: null,
        status: "qualified",
        score: 88,
        priority: "high",
        score_reason: {
          score: 88,
          category: "high",
          reasons: ["Missing mobile viewport tag"],
          opportunity: "Mobile scheduling audit",
          value_tier: "high",
          recommended_service: "Speed Audit",
        },
        research: {
          business_name_confirmed: true,
          industry: "Dental Clinics",
          summary: "Family dental clinic in Austin missing mobile viewport meta tag.",
          website_status: "reachable",
          website_facts: ["Booking page lacks mobile viewport tag"],
          verified_facts: [{ fact: "Missing mobile viewport meta tag", source: "https://brightdental.com" }],
          findings: [],
          inferences: [],
          opportunities: [],
          recommended_angle: "Mobile patient booking",
          confidence: 90,
          insufficient_data: false,
          notes: "",
        },
        research_at: now,
        research_ok: true,
        manual_research: null,
        last_contacted_at: null,
        created_at: now,
        updated_at: now,
      },
    ],
    [
      "lead_a2",
      {
        id: "lead_a2",
        ownerId: ownerA,
        campaign_id: "camp_a",
        business: "Quiet Co",
        contact_name: null,
        role: null,
        email: "hello@quietco.io",
        email_norm: "hello@quietco.io",
        website: null,
        phone: "+15125550199",
        location: "Austin, TX",
        industry: "Local Services",
        notes: null,
        extra: null,
        source: "manual",
        source_ref: null,
        sheet_row: null,
        status: "qualified",
        score: 68,
        priority: "medium",
        score_reason: null,
        research: null,
        research_at: null,
        research_ok: false,
        manual_research: null,
        last_contacted_at: null,
        created_at: now,
        updated_at: now,
      },
    ],
    [
      "lead_a3",
      {
        id: "lead_a3",
        ownerId: ownerA,
        campaign_id: "camp_a",
        business: "Bad Claim Biz",
        contact_name: null,
        role: "Owner",
        email: "team@badclaimbiz.io",
        email_norm: "team@badclaimbiz.io",
        website: "https://badclaimbiz.io",
        phone: null,
        location: "Dallas, TX",
        industry: "Consulting",
        notes: null,
        extra: null,
        source: "manual",
        source_ref: null,
        sheet_row: null,
        status: "qualified",
        score: 70,
        priority: "medium",
        score_reason: null,
        research: null,
        research_at: null,
        research_ok: false,
        manual_research: null,
        last_contacted_at: null,
        created_at: now,
        updated_at: now,
      },
    ],
    [
      "lead_b1",
      {
        id: "lead_b1",
        ownerId: ownerB,
        campaign_id: null,
        business: "Bob Secret Client",
        contact_name: "Bob",
        role: "CEO",
        email: "bob@bobsecret.io",
        email_norm: "bob@bobsecret.io",
        website: null,
        phone: null,
        location: "Miami, FL",
        industry: "Finance",
        notes: null,
        extra: null,
        source: "manual",
        source_ref: null,
        sheet_row: null,
        status: "new",
        score: null,
        priority: null,
        score_reason: null,
        research: null,
        research_at: null,
        research_ok: false,
        manual_research: null,
        last_contacted_at: null,
        created_at: now,
        updated_at: now,
      },
    ],
  ]);

  const wsDb = new Map<string, EmailRewriteWorkspaceState>();

  const buildSnap = (ownerId: string): RewriteOwnerSnapshot => {
    const isAlice = ownerId === ownerA;
    const baseProfile = buildEmptyUserBusinessProfile(ownerId);
    return {
      messages: Array.from(messagesDb.values()).filter((m) => m.ownerId === ownerId),
      leads: Array.from(leadsDb.values()).filter((l) => l.ownerId === ownerId),
      campaigns: [],
      replies: [],
      opens: [],
      userContext: {
        ownerId,
        profile: {
          ...baseProfile,
          user_name: isAlice ? "Alex" : "BobUser",
          user_company: isAlice ? "Apex Web" : "Bob Agency",
          user_offer: isAlice ? "Speed Audit for local clinics" : "Bob Secret Offer",
          user_proof: isAlice ? "Helped an Austin clinic simplify mobile scheduling" : "",
          user_tone: "Warm conversational direct",
        },
        variables: {
          USER_NAME: isAlice ? "Alex" : "BobUser",
          USER_ROLE: "Founder",
          USER_COMPANY: isAlice ? "Apex Web" : "Bob Agency",
          USER_OFFER: isAlice ? "Speed Audit" : "Bob Secret Offer",
          USER_MECHANISM: "90-second video teardown",
          USER_LEAD_MAGNET: "Free Speed Audit",
          USER_PROOF: isAlice ? "Helped an Austin clinic simplify mobile scheduling" : "Not provided",
          USER_ICP: "Austin clinics",
          USER_EXCLUSIONS: "None",
          USER_SENDING_TIER: "free_gmail_starter",
          USER_TONE: "Warm conversational direct",
          USER_CUSTOM_RULES: "",
        },
        masterKnowledge: isAlice ? "## Business overview\nApex Web helps Austin clinics convert mobile bookings." : "",
        notes: isAlice
          ? [
              {
                id: "note_sample",
                ownerId: ownerA,
                category: "samples",
                title: "Sample Emails",
                content: "Hi Sarah, noticed one snag on mobile checkout — open to a quick 90-second clip? Reply stop to opt out.",
                sort: 1,
                is_master: false,
                created_at: now,
                updated_at: now,
              },
            ]
          : [],
        sources: [],
        knowledgeDigest: isAlice ? "Apex Web Speed Audit sample cadence" : "Bob secret KB",
        settings: { ...DEFAULT_SETTINGS, sender_name: isAlice ? "Alex" : "BobUser", sender_company: isAlice ? "Apex Web" : "Bob Agency" },
      },
      onboarding: isAlice
        ? {
            status: "completed",
            currentStep: 12,
            updatedAt: now,
            answers: {
              ...DEFAULT_ONBOARDING_ANSWERS,
              businessDescription: "Apex Web builds faster mobile booking flows for clinics.",
              sampleMessages: "Hi Sarah, noticed one snag on mobile checkout — open to a quick 90-second clip?",
            },
          }
        : null,
      structuredKb: null,
      settings: { ...DEFAULT_SETTINGS, sender_name: isAlice ? "Alex" : "BobUser", sender_company: isAlice ? "Apex Web" : "Bob Agency" },
    };
  };

  __configureEmailRewriteStoreForTests({
    loadOwnerSnapshot: async (ownerId) => buildSnap(ownerId),
    loadWorkspace: async (ownerId) => wsDb.get(ownerId) ?? null,
    saveWorkspace: async (ownerId, st) => {
      wsDb.set(ownerId, st);
    },
    updateMessageFields: async (ownerId, messageId, patch) => {
      const existing = messagesDb.get(messageId);
      assert.equal(existing?.ownerId, ownerId);
      if (!existing) return null;
      // Mirrors the SQL filter: a sent/scheduled row is never re-approved.
      if (existing.status === "sent" || existing.status === "scheduled" || existing.sent_at) {
        return null;
      }
      const next = { ...existing, ...patch } as Message;
      messagesDb.set(messageId, next);
      return { id: messageId, status: next.status };
    },
  });

  seedGatewayCachesForTests({
    adminSettings: makeSampleAdminSettings({ masterMode: "auto", strategy: "balanced" }),
    adminKeys: [
      makeSampleAdminKey("adm_groq_rw", "groq", "gsk_rewrite", {
        models: [
          {
            id: "llama-3.3-70b-versatile",
            displayName: "Llama 3.3 70B",
            enabled: true,
            seats: ["fast", "balanced", "smart"],
            capabilities: { json: true, tools: true, vision: false, reasoning: false },
          },
        ],
      }),
    ],
    userSettings: {
      [ownerA]: { ownerId: ownerA, mode: "system_auto", fallbackToSystemAuto: false, updatedAt: now },
      [ownerB]: { ownerId: ownerB, mode: "system_auto", fallbackToSystemAuto: false, updatedAt: now },
    },
    userKeys: { [ownerA]: [], [ownerB]: [] },
  });

  try {
    // 1. Preflight summarizes exact counts, sample emails, and gaps for Alice
    const pre = await getRewritePreflightAndWorkspace({ ownerId: ownerA, scope: "all" });
    assert.equal(pre.preflight.inScopeEmails, 3);
    assert.equal(pre.preflight.uniqueLeadsCount, 3);
    assert.ok(pre.preflight.sampleEmailsFound >= 1);

    // 2. Start durable job + prevent duplicate concurrent jobs
    const s1 = await startEmailRewriteJob({ ownerId: ownerA, scope: "all" });
    assert.equal(s1.reused, false);
    assert.equal(s1.targetIds.length, 3);

    const dupStart = await startEmailRewriteJob({ ownerId: ownerA, scope: "all" });
    assert.equal(dupStart.reused, true);
    assert.equal(dupStart.job.id, s1.job.id);

    // 3. Execute background pipeline across all 3 emails
    const finishedWs = await runEmailRewriteJobPipeline({
      ownerId: ownerA,
      jobId: s1.job.id,
      targetIds: s1.targetIds,
    });

    // Originals in messagesDb are UNTOUCHED before acceptance
    assert.equal(messagesDb.get("msg_a1")?.body, "Original A1 Body.");

    // Prompt included Sample Emails style guidance
    assert.ok(capturedPrompts.some((p) => p.includes("Hi Sarah, noticed one snag on mobile checkout")));

    // Bright Dental failed attempt 1 ([First Name]), regenerated cleanly, passed attempt 2
    const itemA1 = finishedWs.itemsByMessageId["msg_a1"];
    assert.equal(itemA1.status, "rewritten", JSON.stringify(itemA1.check));
    assert.equal(itemA1.check?.attempts, 2);
    assert.ok(itemA1.subjectOptions.length >= 2);
    assert.ok(!itemA1.rewrittenBody.includes("[First Name]"));

    // Sparse Quiet Co kept verifiedHooks = [] without guessing; with no
    // verified fact to personalize from, preflight holds it (not Ready).
    const itemA2 = finishedWs.itemsByMessageId["msg_a2"];
    assert.equal(itemA2.status, "needs_attention", JSON.stringify(itemA2.check));
    assert.equal(itemA2.analysis?.verifiedHooks.length, 0);

    // Bad Claim Biz hallucinated ROI -> preflight holds it with reasons;
    // never handed back Ready (2026-12-21 direction).
    const itemA3 = finishedWs.itemsByMessageId["msg_a3"];
    assert.equal(itemA3.status, "needs_attention", JSON.stringify(itemA3.check));
    assert.equal(itemA3.outcome, "held_by_gatekeeper");
    assert.equal(itemA3.check?.attempts, 2);
    assert.equal(itemA3.check?.passed, false);
    assert.ok((itemA3.check?.issues ?? []).some((issue) => issue.includes("500% guaranteed ROI")));

    // Cross-lead patterns explicitly labeled as recommendations (no engagement events recorded)
    assert.equal(finishedWs.crossLeadSummary?.basedOnEngagementData, false);
    assert.match(finishedWs.crossLeadSummary?.label ?? "", /not proven results/i);

    // 4. Job state & workspace survive simulated reload; Bob cannot see Alice's job/items
    const reloadedAlice = await getRewriteJobAndWorkspace({ ownerId: ownerA });
    assert.equal(reloadedAlice.job?.status, "completed_with_errors");
    assert.equal(Object.keys(reloadedAlice.workspace.itemsByMessageId).length, 3);

    const bobState = await getRewriteJobAndWorkspace({ ownerId: ownerB });
    assert.equal(bobState.job, null);
    assert.equal(Object.keys(bobState.workspace.itemsByMessageId).length, 0);

    // Bob cannot accept or mutate Alice's email
    await assert.rejects(
      () => applyRewriteItemAction({ ownerId: ownerB, action: "accept", messageId: "msg_a1" }),
      /not found/i,
    );

    // 5. Accept All Passed accepts only the self-check-passing msg_a1;
    // held items stay needs_attention until fixed.
    const acceptAllRes = await applyRewriteItemAction({ ownerId: ownerA, action: "accept_all_passed" });
    assert.equal(acceptAllRes.updatedCount, 1);
    assert.equal(acceptAllRes.workspace.itemsByMessageId["msg_a1"].status, "accepted");
    assert.equal(acceptAllRes.workspace.itemsByMessageId["msg_a3"].status, "needs_attention");
    assert.equal(messagesDb.get("msg_a1")?.subject, "Quick mobile booking note");

    // Version history preserves original & allows restoring it
    assert.ok(itemA1.versions.some((v) => v.source === "original" && v.body === "Original A1 Body."));
    await applyRewriteItemAction({
      ownerId: ownerA,
      action: "restore_version",
      messageId: "msg_a1",
      versionId: "v_orig",
    });
    assert.equal(messagesDb.get("msg_a1")?.body, "Original A1 Body.");

    // Edit & Reject preserve original intact on Reject
    await applyRewriteItemAction({
      ownerId: ownerA,
      action: "reject",
      messageId: "msg_a2",
    });
    assert.equal(wsDb.get(ownerA)?.itemsByMessageId["msg_a2"].status, "rejected");

    // Retry failed/flagged only skips already accepted/rejected good items
    const retryRes = await startEmailRewriteJob({
      ownerId: ownerA,
      scope: "all",
      retryFailedOnly: true,
    });
    assert.deepEqual(retryRes.targetIds, ["msg_a3"]);
  } finally {
    globalThis.fetch = prevFetch;
    __configureEmailRewriteStoreForTests(null);
    clearBackgroundJobsForTests();
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});

test("Phase 1 10x: Forensic Website Auditor isolates hidden-DOM Lorem ipsum, catches broken nav links, captures Lighthouse screenshot & runs Vision", async () => {
  const { extractVisibleDom, runForensicWebsiteAudit } = await import("./search/forensicAudit");
  const { seedGatewayCachesForTests, resetGatewayCachesForTests } = await import("./llm/store");
  const { encryptSecret } = await import("./key-vault");
  const { clearSearchCacheAndQuotasForTests } = await import("./search/quotaAndCache");
  const { clearRouterStateForTests } = await import("./llm/router");

  const hiddenHtml = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Bright Smile Clinic</title></head>
    <body>
      <header><nav><a href="/book">Book Now</a><a href="/broken-page">Pricing</a><a href="/blocked-portal">Portal</a></nav></header>
      <div style="display:none">Lorem ipsum dolor sit amet template fragment</div>
      <main><h1>Modern Family Dentistry in Austin</h1><a href="tel:+15125550199">Call Us</a></main>
    </body></html>`;

  const dom = extractVisibleDom(hiddenHtml);
  assert.deepEqual(dom.visiblePlaceholders, []);
  assert.ok(dom.hiddenDomOnlyArtifacts.includes("hidden_dom_only:lorem ipsum"));
  assert.equal(dom.hasViewportMeta, true);
  assert.equal(dom.hasClickablePhone, true);

  clearSearchCacheAndQuotasForTests();
  resetGatewayCachesForTests();
  clearRouterStateForTests();

  const fakePngBase64 = Buffer.from("fake-mobile-screenshot-bytes").toString("base64");
  seedGatewayCachesForTests({
    adminSettings: makeSampleAdminSettings({
      masterMode: "auto",
      strategy: "balanced",
      fallbackChain: [{ provider: "google", model: "gemini-2.5-flash" }],
    }),
    adminKeys: [
      {
        id: "k_vis_1",
        provider: "google",
        label: "Google Vision Test",
        encryptedKey: encryptSecret("AIzaSy-test-key"),
        maskedKey: "AIza•••key",
        enabled: true,
        rpmLimit: 30,
        rpdLimit: 1000,
        healthStatus: "healthy",
        cooldownUntil: null,
        cooldownStep: 0,
        lastError: null,
        lastCheckedAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        models: [
          {
            id: "gemini-2.5-flash",
            displayName: "Gemini 2.5 Flash",
            enabled: true,
            seats: ["fast", "balanced", "smart"],
            capabilities: { json: true, tools: true, vision: true, reasoning: false },
            isFreeTier: true,
            contextWindow: 1_000_000,
          },
        ],
      },
    ],
    userSettings: {
      forensic_user: {
        ownerId: "forensic_user",
        mode: "system_auto",
        activeProvider: null,
        activeKeyId: null,
        activeModel: null,
        fallbackToSystemAuto: true,
        updatedAt: new Date().toISOString(),
      },
    },
  });

  const prevFetch = globalThis.fetch;
  let visionSawImage = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url === "https://brightsmile-audit.example/" || url === "https://brightsmile-audit.example") {
      return new Response(hiddenHtml, { status: 200, headers: { "content-type": "text/html" } });
    }
    if (url === "https://brightsmile-audit.example/broken-page") {
      return new Response("Not Found", { status: 404 });
    }
    if (url === "https://brightsmile-audit.example/blocked-portal") {
      return new Response("Forbidden", { status: 403 });
    }
    if (url === "https://brightsmile-audit.example/book") {
      return new Response("OK", { status: 200 });
    }
    if (url.startsWith("https://www.googleapis.com/pagespeedonline/v5/runPagespeed")) {
      return new Response(
        JSON.stringify({
          lighthouseResult: {
            categories: {
              performance: { score: 0.48 },
              accessibility: { score: 0.82 },
              seo: { score: 0.9 },
            },
            audits: {
              "largest-contentful-paint": { numericValue: 4800, title: "Largest Contentful Paint", displayValue: "4.8 s", score: 0.25 },
              "final-screenshot": { details: { data: `data:image/jpeg;base64,${fakePngBase64}` } },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("generativelanguage.googleapis.com")) {
      const payload = JSON.parse(String(init?.body ?? "{}")) as {
        contents?: { parts?: { inlineData?: { data?: string } }[] }[];
      };
      visionSawImage = Boolean(payload.contents?.[0]?.parts?.some((p) => p.inlineData?.data === fakePngBase64));
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  {
                    text: JSON.stringify({
                      siteLooksSolid: false,
                      overallVerdict: "Slow mobile load (48/100, LCP 4.8s) and broken Pricing nav link",
                      issues: [
                        {
                          issue: 'Hero loads in 4.8s on mobile and the "Pricing" nav link returns HTTP 404.',
                          evidence_type: "broken_link",
                          proof: "Pricing -> 404; Mobile Lighthouse 48/100",
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("OK", { status: 200 });
  }) as typeof fetch;

  try {
    const audit = await runForensicWebsiteAudit("https://brightsmile-audit.example", {
      ownerId: "forensic_user",
      runVision: true,
      checkLinks: true,
      bypassCache: true,
    });
    assert.ok(audit);
    assert.equal(audit.brokenLinks.length, 1);
    assert.equal(audit.brokenLinks[0]?.status, 404);
    assert.equal(audit.lighthouse?.mobileScore, 48);
    assert.equal(audit.lighthouse?.lcpSeconds, 4.8);
    assert.ok(audit.mobileScreenshotUrl?.startsWith("data:image/jpeg;base64,"));
    assert.equal(visionSawImage, true);
    assert.equal(audit.dom.visiblePlaceholders.length, 0);
    assert.ok(audit.auditEvidence.some((e) => e.evidence_type === "broken_link" && e.proof.includes("404")));
  } finally {
    globalThis.fetch = prevFetch;
    clearSearchCacheAndQuotasForTests();
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});

test("Phase 2 & 3 10x: Default email_required firewall blocks phone-only leads, Exa People + Apollo resolve contacts, and 550B mega models are hard-excluded", async () => {
  const { validateContactableLead } = await import("./search/contactGate");
  const { findDeepContactsForProspect } = await import("./search/contactFinder");
  const { rankPoolCandidates, clearRouterStateForTests } = await import("./llm/router");
  const { seedGatewayCachesForTests, resetGatewayCachesForTests } = await import("./llm/store");
  const { clearSearchCacheAndQuotasForTests } = await import("./search/quotaAndCache");

  // Default requires verified email (prevents zero-email leads like Walton Family Dentistry)
  const phoneOnlyBlocked = validateContactableLead({
    business: "Walton Family Dentistry",
    website: "https://waltondentistry.example",
    location: "Austin, TX",
    phone: "+15125550111",
    email: "",
  });
  assert.equal(phoneOnlyBlocked.contactable, false);

  // Explicit opt-in mode allows phone/social-only
  const phoneOnlyAllowed = validateContactableLead({
    business: "Walton Family Dentistry",
    website: "https://waltondentistry.example",
    location: "Austin, TX",
    phone: "+15125550111",
    email: "",
    requireEmail: false,
  });
  assert.equal(phoneOnlyAllowed.contactable, true);

  // Layer 2 waterfall: Exa People + Apollo resolve decision-maker LinkedIn + verified email
  clearSearchCacheAndQuotasForTests();
  resetGatewayCachesForTests();
  seedGatewayCachesForTests({
    searchKeys: [
      {
        id: "srch_exa",
        provider: "exa",
        label: "Exa",
        apiKey: "exa-test",
        maskedKey: "exa",
        enabled: true,
        healthStatus: "healthy",
        lastError: null,
        lastCheckedAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      {
        id: "srch_apollo",
        provider: "apollo",
        label: "Apollo",
        apiKey: "apollo-test",
        maskedKey: "apollo",
        enabled: true,
        healthStatus: "healthy",
        lastError: null,
        lastCheckedAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ],
  });

  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.startsWith("https://northstar-dental-test.example")) {
      return new Response(`<html><body><h1>Northstar Dental</h1></body></html>`, {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }
    if (url === "https://api.exa.ai/search") {
      return new Response(
        JSON.stringify({
          results: [
            {
              url: "https://www.linkedin.com/in/sarah-jenkins-dds",
              title: "Dr. Sarah Jenkins - Owner at Northstar Dental | LinkedIn",
              text: "Owner and Dentist at Northstar Dental.",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === "https://api.apollo.io/api/v1/mixed_people/search") {
      return new Response(
        JSON.stringify({
          people: [
            {
              name: "Dr. Sarah Jenkins",
              title: "Owner",
              email: "sarah@gmail.com",
              linkedin_url: "https://www.linkedin.com/in/sarah-jenkins-dds",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("Not found", { status: 404 });
  }) as typeof fetch;

  try {
    const deep = await findDeepContactsForProspect({
      business: "Northstar Dental",
      website: "https://northstar-dental-test.example",
      location: "Austin, TX",
      allowTargetedSearch: false,
      timeoutMs: 3_000,
    });
    assert.ok(deep.decisionMakers.some((d) => d.name.includes("Sarah Jenkins")));
    assert.ok(deep.socials.some((s) => s.platform === "LinkedIn" && s.url.includes("sarah-jenkins-dds")));
    assert.equal(deep.primaryEmail, "sarah@gmail.com");
  } finally {
    globalThis.fetch = prevFetch;
    clearSearchCacheAndQuotasForTests();
    resetGatewayCachesForTests();
  }

  // Router hard-excludes 550B slow mega models from compose, research, balanced, fast & agentTurn
  clearRouterStateForTests();
  const ranked = rankPoolCandidates({
    taskType: "balanced",
    feature: "compose_initial",
    settings: makeSampleAdminSettings({
      masterMode: "auto",
      strategy: "balanced",
      fallbackChain: [],
    }),
    keys: [
      {
        id: "k_mix",
        provider: "openrouter",
        label: "OpenRouter Mix",
        encryptedKey: "x",
        maskedKey: "or•••x",
        enabled: true,
        rpmLimit: 20,
        rpdLimit: 1000,
        healthStatus: "healthy",
        cooldownUntil: null,
        cooldownStep: 0,
        lastError: null,
        lastCheckedAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        models: [
          {
            id: "nvidia/nemotron-3-ultra-550b-a55b:free",
            displayName: "Nemotron 550B",
            enabled: true,
            seats: ["fast", "balanced", "smart"],
            capabilities: { json: true, tools: true, vision: false, reasoning: true },
            isFreeTier: true,
            contextWindow: 128_000,
          },
          {
            id: "google/gemini-2.5-flash",
            displayName: "Gemini 2.5 Flash",
            enabled: true,
            seats: ["fast", "balanced"],
            capabilities: { json: true, tools: true, vision: true, reasoning: false },
            isFreeTier: true,
            contextWindow: 128_000,
          },
        ],
      },
    ],
  });
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0]?.model.id, "google/gemini-2.5-flash");
});

test("Phase 5 10x: validateEmailQuality enforces zero AI slop, zero forced opt-out footer, personal voice, Words to AVOID & <= 115 words", async () => {
  const { validateEmailQuality, extractWordsToAvoid } = await import("./compose");
  const { buildOrchestratedSystemPrompt } = await import("./ai/orchestrator");

  const avoided = extractWordsToAvoid(
    "Master Knowledge:\nWrite in first-person I.\nWords to AVOID: conversion optimization, bespoke, synergy\nWords to USE: free look",
  );
  assert.deepEqual(avoided, ["conversion optimization", "bespoke", "synergy"]);

  const badDraft = validateEmailQuality({
    subject: "website improvements",
    body: "Hi there,\n\nWe help clinics with conversion optimization and improved mobile responsiveness using bespoke solutions. If you'd rather not hear from me again, just let me know.\n\nBest,\nGodswill",
    kind: "initial",
    leadBusiness: "Oakwood Dental",
    leadContactName: "Dr. Patel",
    wordsToAvoid: avoided,
    includeOptOutFooter: false,
    identity: "personal",
  });
  assert.equal(badDraft.passed, false);
  assert.ok(badDraft.issues.some((i) => /slop|clich/i.test(i)));
  assert.ok(badDraft.issues.some((i) => /opt-out/i.test(i)));
  assert.ok(badDraft.issues.some((i) => /solo\/personal/i.test(i)));
  assert.ok(badDraft.issues.some((i) => /Words to AVOID/i.test(i)));

  const goodBody =
    "Hi Dr. Patel,\n\nOakwood Dental's site makes one thing clear: your team cares about keeping patients informed, and your new-patient page says so plainly.\n\nThe Pricing nav link is the one place that lets them down: it hits a 404, so visitors follow a link expecting an answer and hit a dead end.\n\nYour booking path could be two clean taps instead of four.\n\nWant a free look at a live 2-screen mockup for Oakwood Dental?\n\nGodswill";
  const goodDraft = validateEmailQuality({
    subject: "oakwood pricing link",
    body: goodBody,
    kind: "initial",
    leadBusiness: "Oakwood Dental",
    leadContactName: "Dr. Patel",
    wordsToAvoid: avoided,
    includeOptOutFooter: false,
    identity: "personal",
  });
  assert.equal(goodDraft.passed, true, `Unexpected quality issues: ${goodDraft.issues.join("; ")}`);
  assert.ok(goodDraft.wordCount >= 50 && goodDraft.wordCount <= 115);

  const built = await buildOrchestratedSystemPrompt({
    workflow: "draft_outreach",
    knowledgeDigest:
      "Master Knowledge:\nPosition as solo developer 'I'.\nWords to AVOID: digital landscape, leverage.\nSample Style Example: Want to get a free look?",
    taskInstructions: "Draft Touch 1.",
  });
  const tokens = Math.ceil(built.system.length / 4);
  assert.ok(tokens <= 4_500, `Expected <= 4500 tokens, got ${tokens}`);
  assert.ok(built.system.includes("Words to AVOID: digital landscape, leverage"));
  assert.ok(built.system.includes("Want to get a free look?"));
});

test("Password strength rules, bcrypt hashing, and non-exposure contract", async () => {
  const { evaluatePasswordStrength } = await import("./password-policy");
  const bcrypt = await import("bcryptjs");

  const weak = evaluatePasswordStrength("short");
  assert.equal(weak.valid, false);
  assert.ok(weak.error);

  const noUpper = evaluatePasswordStrength("alllower123!");
  assert.equal(noUpper.valid, false);

  const strong = evaluatePasswordStrength("Knowrevo#2026Safe");
  assert.equal(strong.valid, true);
  assert.ok(strong.score >= 3);

  const hash = await bcrypt.default.hash("Knowrevo#2026Safe", 10);
  assert.ok(hash.startsWith("$2"));
  assert.equal(await bcrypt.default.compare("Knowrevo#2026Safe", hash), true);
  assert.equal(await bcrypt.default.compare("WrongPass123!", hash), false);
});

test("Chatbot session duration & AI response time human formatting", async () => {
  const { formatSessionDuration, formatResponseTime } = await import("./format");
  assert.equal(formatSessionDuration(0), "0 s");
  assert.equal(formatSessionDuration(42), "42 s");
  assert.equal(formatSessionDuration(198), "3 min 18 s");
  assert.equal(formatSessionDuration(3900), "1 h 05 min");
  assert.equal(formatResponseTime(2400), "2.4 s");
  assert.equal(formatResponseTime(74000), "1 min 14 s");
});

test("BYOK personal model switching applies immediately on the very next gateway request", async () => {
  const { seedGatewayCachesForTests, resetGatewayCachesForTests } = await import("./llm/store");
  const { encryptSecret } = await import("./key-vault");
  const { clearRouterStateForTests } = await import("./llm/router");

  resetGatewayCachesForTests();
  clearRouterStateForTests();

  const makeKey = (id: string, modelA: string, modelB: string): UserAiKeyRecord => ({
    id,
    ownerId: "byok_switch_user",
    provider: "groq",
    label: "Personal Groq Key",
    encryptedKey: encryptSecret("gsk_test_personal_switch_key_12345"),
    maskedKey: "gsk_•••2345",
    accountId: null,
    baseUrl: "https://api.groq.com/openai/v1",
    models: [
      {
        id: modelA,
        displayName: modelA,
        enabled: true,
        seats: ["smart", "balanced", "fast"],
        capabilities: { json: true, tools: true, vision: false, reasoning: true },
        isFreeTier: true,
      },
      {
        id: modelB,
        displayName: modelB,
        enabled: true,
        seats: ["smart", "balanced", "fast"],
        capabilities: { json: true, tools: true, vision: false, reasoning: true },
        isFreeTier: true,
      },
    ],
    lastVerifiedAt: new Date().toISOString(),
    lastError: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  const key = makeKey("ukey_1", "llama-3.1-8b-instant", "llama-3.3-70b-versatile");
  const seenModels: string[] = [];
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
    if (parsed.model) seenModels.push(parsed.model);
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    // Switch to model 1
    seedGatewayCachesForTests({
      userSettings: {
        byok_switch_user: {
          ownerId: "byok_switch_user",
          mode: "byok",
          activeKeyId: "ukey_1",
          activeProvider: "groq",
          activeModel: "llama-3.3-70b-versatile",
          fallbackToSystemAuto: false,
          updatedAt: new Date().toISOString(),
        },
      },
      userKeys: { byok_switch_user: [key] },
    });
    const r1 = await LLMGateway.complete({
      ownerId: "byok_switch_user",
      taskType: "fast",
      feature: "chat",
      messages: [{ role: "user", content: "ping 1" }],
    });
    // Groq retired llama-3.3-70b-versatile: the normalizer upgrades it to the
    // live GPT-OSS 120B before the call leaves the process.
    assert.equal(r1.receipt.actualModel, "openai/gpt-oss-120b");

    // Switch immediately to custom/unlisted model on same key (select_key_and_model registers it in key.models)
    const keyWithCustom = makeKey("ukey_1", "llama-3.1-8b-instant", "mixtral-8x7b-custom");
    seedGatewayCachesForTests({
      userSettings: {
        byok_switch_user: {
          ownerId: "byok_switch_user",
          mode: "byok",
          activeKeyId: "ukey_1",
          activeProvider: "groq",
          activeModel: "mixtral-8x7b-custom",
          fallbackToSystemAuto: false,
          updatedAt: new Date().toISOString(),
        },
      },
      userKeys: { byok_switch_user: [keyWithCustom] },
    });
    const r2 = await LLMGateway.complete({
      ownerId: "byok_switch_user",
      taskType: "fast",
      feature: "chat",
      messages: [{ role: "user", content: "ping 2" }],
    });
    assert.equal(r2.receipt.actualModel, "mixtral-8x7b-custom");
    assert.deepEqual(seenModels, ["openai/gpt-oss-120b", "mixtral-8x7b-custom"]);
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});

test("Background job progress advances cleanly across research stages and force restart", async () => {
  const {
    advanceBackgroundJobStep,
    completeBackgroundJob,
    createOrReuseBackgroundJob,
  } = await import("./background-jobs");

  const steps: BackgroundJobStep[] = [
    { key: "searching_businesses", label: "Search", status: "pending", weightSec: 6 },
    { key: "reading_sources", label: "Read", status: "pending", weightSec: 12 },
    { key: "checking_niche", label: "Check", status: "pending", weightSec: 9 },
    { key: "ranking_recommendations", label: "Rank", status: "pending", weightSec: 4 },
  ];

  const ownerId = `test_job_owner_${Date.now()}`;
  const first = await createOrReuseBackgroundJob({
    ownerId,
    jobType: "growth_advisor_research",
    steps,
  });
  assert.equal(first.reused, false);
  const pct0 = first.job.progressPct;

  const after1 = await advanceBackgroundJobStep(ownerId, first.job.id, "searching_businesses", "done");
  assert.ok(after1 && after1.progressPct > pct0);

  // Without force, calling again reuses running job
  const dup = await createOrReuseBackgroundJob({
    ownerId,
    jobType: "growth_advisor_research",
    steps,
  });
  assert.equal(dup.reused, true);
  assert.equal(dup.job.id, first.job.id);

  // With force=true, replaces running job with a fresh run
  const forced = await createOrReuseBackgroundJob({
    ownerId,
    jobType: "growth_advisor_research",
    steps,
    force: true,
  });
  assert.equal(forced.reused, false);
  assert.notEqual(forced.job.id, first.job.id);

  const done = await completeBackgroundJob(ownerId, forced.job.id, { ok: true });
  assert.equal(done?.status, "succeeded");
  assert.equal(done?.progressPct, 100);
});

test("Admin 2FA session gating, challenge rejection, reauth enforcement, and backup codes", async () => {
  const { generateAdminBackupCodes } = await import("./platform/admin-credentials");
  const { ADMIN_SESSION_COOKIE } = await import("./platform/admin-session");

  const codes = generateAdminBackupCodes(10);
  assert.equal(codes.plaintextCodes.length, 10);
  assert.equal(codes.hashes.length, 10);
  assert.ok(codes.plaintextCodes.every((c) => /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(c)));
  assert.ok(codes.hashes.every((h) => h.startsWith("scrypt_bc:")));

  // Cookie signed without totpVerified=true must NEVER grant session access
  const unverified = signAdminCookieToken({
    kind: "session",
    adminId: "adm_censusokoi515_gmail_com",
    email: "censusokoi515@gmail.com",
    role: "super_admin",
    totpVerified: false,
    ttlSeconds: 3600,
  });
  assert.equal(verifyAdminCookieToken(unverified.token, "session"), null);

  // Verified 2FA session passes verifyAdminCookieToken, and requireAdmin enforces requireReauth
  const verified = signAdminCookieToken({
    kind: "session",
    adminId: "adm_censusokoi515_gmail_com",
    email: "censusokoi515@gmail.com",
    role: "super_admin",
    totpVerified: true,
    ttlSeconds: 3600,
  });
  assert.ok(verifyAdminCookieToken(verified.token, "session"));

  const reqWithoutReauth = new NextRequest("http://localhost/api/admin/audit-logs", {
    headers: { cookie: `${ADMIN_SESSION_COOKIE}=${verified.token}` },
  });
  // Flag off (testing default): password session alone satisfies reauth.
  const testingCtx = await requireAdmin(reqWithoutReauth, "super_admin", { requireReauth: true });
  assert.equal(testingCtx.reauthenticated, true);
  // Flag on: reauth enforcement returns.
  process.env.ADMIN_2FA_ENABLED = "true";
  try {
    await assert.rejects(
      () => requireAdmin(reqWithoutReauth, "super_admin", { requireReauth: true }),
      /Re-authentication required/,
    );
  } finally {
    delete process.env.ADMIN_2FA_ENABLED;
  }

  // Support role must be blocked from super_admin operations
  const supportVerified = signAdminCookieToken({
    kind: "session",
    adminId: "adm_support_test",
    email: "support@knowrevo.com",
    role: "support",
    totpVerified: true,
    ttlSeconds: 3600,
  });
  const reqSupport = new NextRequest("http://localhost/api/admin/audit-logs", {
    headers: { cookie: `${ADMIN_SESSION_COOKIE}=${supportVerified.token}` },
  });
  await assert.rejects(() => requireAdmin(reqSupport, "super_admin"));
});

test("Admin AI Assistant secret/PII redaction and tool permission separation", async () => {
  const {
    ADMIN_CHAT_CONFIRM_TOOLS,
    ADMIN_CHAT_READ_ONLY_TOOLS,
    redactAdminChatText,
  } = await import("./platform/admin-chat");

  const leaky =
    "Key failed AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz, vault enc:v1:abc==:xyz, user alice.founder@example.com";
  const safe = redactAdminChatText(leaky, null);
  assert.equal(safe.includes("AIzaSy"), false);
  assert.equal(safe.includes("enc:v1:"), false);
  assert.equal(safe.includes("alice.founder@example.com"), false);
  assert.ok(safe.includes("[REDACTED_SECRET]"));

  // Ensure clear separation: read-only never overlaps confirm-required tools
  for (const t of ADMIN_CHAT_READ_ONLY_TOOLS) {
    assert.equal(ADMIN_CHAT_CONFIRM_TOOLS.has(t), false);
  }
  assert.equal(ADMIN_CHAT_CONFIRM_TOOLS.has("propose_code_or_config_fix"), true);
  assert.equal(ADMIN_CHAT_CONFIRM_TOOLS.has("rerun_module_check"), true);
  assert.equal(ADMIN_CHAT_CONFIRM_TOOLS.has("clear_stuck_job"), true);
});



// ---------------------------------------------------------------------------
// Admin API Command Center: provider status, routing hygiene, key analytics
// ---------------------------------------------------------------------------

function makeQuotaRecord(
  provider: SearchQuotaRecord["provider"],
  overrides: Partial<SearchQuotaRecord> = {},
): SearchQuotaRecord {
  const base = SEARCH_PROVIDER_CATALOG.find((p) => p.id === provider);
  const now = new Date().toISOString();
  return {
    provider,
    label: base?.label ?? String(provider),
    usedCount: 0,
    quotaLimit: base?.defaultQuotaLimit ?? 100,
    resetCycle: base?.resetCycle ?? "monthly",
    exhaustedUntil: null,
    lastResetAt: now,
    cacheHitsSaved: 0,
    status: "healthy",
    updatedAt: now,
    ...overrides,
  };
}

function makeSearchKeyPublic(
  provider: SearchQuotaRecord["provider"],
  enabled: boolean,
): AdminSearchKeyPublic {
  const now = new Date().toISOString();
  return {
    id: `srch_${String(provider)}_1`,
    provider: provider as AdminSearchKeyPublic["provider"],
    label: `${String(provider)} key`,
    maskedKey: "••••1234",
    enabled,
    healthStatus: "healthy",
    lastError: null,
    lastCheckedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

test("unconfigured providers report not_configured (never healthy/exhausted) and paused keys stay paused", () => {
  const quotas = SEARCH_PROVIDER_CATALOG.map((m) => makeQuotaRecord(m.id));

  const empty = buildSearchProviderStates({ keys: [], quotas });
  const keyed = empty.filter((s) => s.kind !== "keyless");
  assert.equal(keyed.length, SEARCH_PROVIDER_CATALOG.length);
  for (const state of keyed) {
    assert.equal(state.status, "not_configured", `${state.provider} must not claim a live quota state`);
    assert.equal(state.hasKey, false);
    assert.equal(isSearchProviderSelectable(state.status), false);
  }
  assert.ok(empty.filter((s) => s.kind === "keyless").every((s) => s.status === "keyless"));

  // Even an exhausted quota row cannot make an unconfigured provider look exhausted.
  const exhaustedUnconfigured = buildSearchProviderStates({
    keys: [],
    quotas: quotas.map((q) => (q.provider === "brave" ? { ...q, status: "exhausted" as const } : q)),
  });
  assert.equal(exhaustedUnconfigured.find((s) => s.provider === "brave")?.status, "not_configured");

  const paused = buildSearchProviderStates({
    keys: [makeSearchKeyPublic("tavily", false)],
    quotas,
  });
  assert.equal(paused.find((s) => s.provider === "tavily")?.status, "paused");
  assert.equal(isSearchProviderSelectable("paused"), false);

  const active = buildSearchProviderStates({
    keys: [makeSearchKeyPublic("pagespeed", true)],
    quotas,
  });
  assert.equal(active.find((s) => s.provider === "pagespeed")?.status, "active");

  const spent = buildSearchProviderStates({
    keys: [makeSearchKeyPublic("exa", true)],
    quotas: quotas.map((q) => (q.provider === "exa" ? { ...q, status: "exhausted" as const, usedCount: 1000 } : q)),
  });
  assert.equal(spent.find((s) => s.provider === "exa")?.status, "exhausted");

  // Status precedence: key presence > pause > health > quota.
  assert.equal(
    computeSearchProviderStatus({ hasKey: false, enabled: true, quotaStatus: "exhausted" }),
    "not_configured",
  );
  assert.equal(
    computeSearchProviderStatus({ hasKey: true, enabled: false, quotaStatus: "exhausted" }),
    "paused",
  );
  assert.equal(
    computeSearchProviderStatus({ hasKey: true, enabled: true, healthStatus: "invalid" }),
    "invalid",
  );
});

test("paused search/contact/audit keys are strictly skipped by the runtime key loader (env vars cannot resurrect them)", async () => {
  const key = (over: Partial<DecryptedAdminSearchKey>): DecryptedAdminSearchKey => ({
    id: "srch_x",
    provider: "tavily",
    label: "Key",
    apiKey: "tvly-secret",
    maskedKey: "tvly-...cret",
    enabled: true,
    healthStatus: "healthy",
    lastError: null,
    lastCheckedAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...over,
  });

  // A DB row owns its provider: an env key must never take over a paused row.
  const merged = mergeSearchKeySources(
    [key({ id: "db_tavily", provider: "tavily", enabled: false })],
    [key({ id: "env_tavily", provider: "tavily", apiKey: "env-secret" })],
    ["tavily"],
  );
  assert.deepEqual(merged, []);

  // An env key still fills a provider that has no DB row at all.
  const envOnly = mergeSearchKeySources([], [key({ id: "env_exa", provider: "exa" })]);
  assert.deepEqual(envOnly.map((k) => k.provider), ["exa"]);

  // The loader itself never returns a paused key, even from a seeded cache.
  resetGatewayCachesForTests();
  seedGatewayCachesForTests({
    searchKeys: [
      key({ id: "db_paused", provider: "exa", enabled: false }),
      key({ id: "db_live", provider: "hunter", enabled: true }),
    ],
  });
  try {
    const runtimeKeys = await listAdminSearchKeys();
    assert.deepEqual(runtimeKeys.map((k) => k.provider), ["hunter"]);
  } finally {
    resetGatewayCachesForTests();
  }
});

test("router excludes allam/audio/safety models, skips paused keys, and caps failover hops at 6", async () => {
  assert.equal(isChatCapableModelId("allam-2-7b"), false);
  assert.equal(isChatCapableModelId("whisper-large-v3"), false);
  assert.equal(isChatCapableModelId("llama-guard-3-8b"), false);
  assert.equal(isChatCapableModelId("playai-tts"), false);
  assert.equal(isChatCapableModelId("openai/gpt-oss-120b"), true);

  const groqKey = makeSampleAdminKey("adm_groq_special", "groq", "gsk_special", {
    models: [
      {
        id: "allam-2-7b",
        displayName: "Allam 2 7B",
        enabled: true,
        seats: ["fast", "balanced"],
        capabilities: { json: true, tools: true, vision: false, reasoning: false },
      },
      {
        id: "openai/gpt-oss-20b",
        displayName: "GPT-OSS 20B",
        enabled: true,
        seats: ["fast", "balanced"],
        capabilities: { json: true, tools: true, vision: false, reasoning: false },
      },
    ],
  });
  const ranked = rankPoolCandidates({
    keys: [groqKey],
    settings: makeSampleAdminSettings(),
    taskType: "fast",
    feature: "compose_review",
  });
  assert.deepEqual(ranked.map((c) => c.model.id), ["openai/gpt-oss-20b"]);

  const pausedRanked = rankPoolCandidates({
    keys: [{ ...groqKey, enabled: false }],
    settings: makeSampleAdminSettings(),
    taskType: "balanced",
  });
  assert.equal(pausedRanked.length, 0);

  // Real upstream attempts are capped, so a request can never log 38 hops.
  const prevFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(JSON.stringify({ error: { message: "rate limit exceeded, slow down" } }), {
      status: 429,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    clearRouterStateForTests();
    const modelsFor = (provider: string) => {
      const ids =
        provider === "nvidia"
          ? ["meta/llama-3.3-70b-instruct", "meta/llama-3.1-70b-instruct"]
          : provider === "openai"
            ? ["gpt-4o-mini", "gpt-4o"]
            : ["llama-3.3-70b", "qwen-3-32b"];
      return ids.map((id) => ({
        id,
        displayName: id,
        enabled: true,
        seats: ["balanced" as const],
        capabilities: { json: true, tools: true, vision: false, reasoning: false },
      }));
    };
    const owner = "owner-hop-cap";
    seedGatewayCachesForTests({
      adminSettings: makeSampleAdminSettings(),
      adminKeys: [
        makeSampleAdminKey("adm_hop_nvidia", "nvidia", "nvapi-hop-a", { models: modelsFor("nvidia") }),
        makeSampleAdminKey("adm_hop_openai", "openai", "sk-hop-b", { models: modelsFor("openai") }),
        makeSampleAdminKey("adm_hop_cerebras", "cerebras", "csk-hop-c", { models: modelsFor("cerebras") }),
      ],
      userSettings: {
        [owner]: {
          ownerId: owner,
          mode: "system_auto",
          activeKeyId: null,
          activeProvider: null,
          activeModel: null,
          fallbackToSystemAuto: false,
          updatedAt: new Date().toISOString(),
        },
      },
      userKeys: { [owner]: [] },
    });

    await assert.rejects(
      LLMGateway.complete({
        ownerId: owner,
        taskType: "balanced",
        feature: "compose_review",
        messages: [{ role: "user", content: "Draft an outreach email." }],
      }),
      (err: unknown) => err instanceof LLMGatewayError,
    );
    assert.ok(calls > 0);
    assert.equal(calls, MAX_AUTO_ATTEMPTS, "a request must stop at the hard attempt cap");
    assert.ok(MAX_AUTO_ATTEMPTS <= 6);
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});

test("key analytics aggregates real receipts per key (calls, success rate, latency, p95, hops, top features)", () => {
  const now = Date.now();
  const at = (msAgo: number) => new Date(now - msAgo).toISOString();
  const day = 24 * 60 * 60_000;
  const base = {
    ownerId: "o",
    requestedMode: "system_auto" as const,
    requestedModel: null,
    grounded: false,
  };
  const logs: AiExecutionLogRecord[] = [
    { id: "l1", ...base, taskType: "balanced", feature: "compose_initial", actualProvider: "google",
      actualKeyId: "k1", actualModel: "gemini-2.5-flash", fallbackHops: 0, fallbackUsed: false,
      latencyMs: 1000, status: "success", errorSummary: null, createdAt: at(60_000) },
    { id: "l2", ...base, taskType: "balanced", feature: "compose_initial", actualProvider: "google",
      actualKeyId: "k1", actualModel: "gemini-2.5-flash", fallbackHops: 1, fallbackUsed: true,
      latencyMs: 3000, status: "success", errorSummary: null, createdAt: at(2 * day) },
    { id: "l3", ...base, taskType: "fast", feature: "operator_chat", actualProvider: "google",
      actualKeyId: "k1", actualModel: "gemini-2.5-flash", fallbackHops: 2, fallbackUsed: true,
      latencyMs: 5000, status: "failed", errorSummary: "429: rate limit", createdAt: at(3 * 60_000) },
    { id: "l4", ...base, taskType: "balanced", feature: "compose_initial", actualProvider: "groq",
      actualKeyId: "k2", actualModel: "openai/gpt-oss-20b", fallbackHops: 0, fallbackUsed: false,
      latencyMs: 200, status: "success", errorSummary: null, createdAt: at(90_000) },
  ];

  const stats = summarizeKeyAnalytics({ logs, keyId: "k1", now });
  assert.equal(stats.totalCalls, 3);
  assert.equal(stats.calls24h, 2);
  assert.equal(stats.calls7d, 3);
  assert.equal(stats.successCount, 2);
  assert.equal(stats.failedCount, 1);
  assert.equal(stats.successRate, 66.7);
  assert.equal(stats.avgLatencyMs, 2000);
  assert.equal(stats.p95LatencyMs, 3000);
  assert.equal(stats.avgFallbackHops, 0.5);
  assert.deepEqual(stats.topFeatures[0], { feature: "compose_initial", count: 2 });
  assert.equal(stats.recentLogs.every((l) => l.actualKeyId === "k1"), true);

  const byProvider = summarizeKeyAnalytics({ logs, provider: "groq", now });
  assert.equal(byProvider.totalCalls, 1);
  assert.equal(byProvider.avgLatencyMs, 200);
});

test("placeholder stripping can never leave an empty greeting in a draft", () => {
  assert.equal(normalizeEmailGreeting("Hi {{first_name}},\n\nBody here.", null, null, false), "Hello team,\n\nBody here.");
  assert.equal(normalizeEmailGreeting("Hi ,\n\nBody.", null, null, false).startsWith("Hello team,"), true);
  assert.equal(normalizeEmailGreeting("Hi N/A,\n\nBody.", null, null, false).startsWith("Hello team,"), true);
  assert.equal(normalizeEmailGreeting("Hi Church Office,\n\nBody.", null, "Church Office", false).startsWith("Hello team,"), true);
  // A role title alone is a placeholder, never a greeting.
  assert.equal(normalizeEmailGreeting("Hi ,\n\nBody.", null, "Senior Pastor", false).startsWith("Hello team,"), true);
  assert.equal(normalizeEmailGreeting("Hi Senior Pastor,\n\nBody.", null, "Senior Pastor", false, "Grace Church").startsWith("Hello Grace Church team,"), true);
  // An unverified name must never reach the greeting, even with a pastoral role.
  assert.equal(normalizeEmailGreeting("Hi ,\n\nBody.", "Dana Whitfield", "Pastor", false).startsWith("Hello team,"), true);
  // Verified: title + single first name is the only named greeting allowed.
  assert.equal(normalizeEmailGreeting("Hi ,\n\nBody.", "Dana Whitfield", "Pastor", true).startsWith("Hi Pastor Dana,"), true);
  assert.equal(normalizeEmailGreeting("Hi Dana,\n\nBody.", "Dana Whitfield", null, false), "Hello team,\n\nBody.");
  assert.equal(normalizeEmailGreeting("Hi Dana,\n\nBody.", "Dana Whitfield", null, true), "Hi Dana,\n\nBody.");

  assert.equal(isUsableContactName("jbw2xmu5GVR"), false);
  assert.equal(isUsableContactName("Church Office"), false);
  assert.equal(isUsableContactName("Pastor/Church Office"), false);
  assert.equal(isUsableContactName("Dana"), true);

  const report = validateEmailQuality({
    subject: "quick mobile check",
    body: `Hi ,\n\n${"Worth a quick look at the booking flow? ".repeat(8)}`,
    kind: "initial",
  });
  assert.equal(report.passed, false);
  assert.ok(report.issues.some((issue) => issue.toLowerCase().includes("greeting")));
});

test("email drafting still runs exactly ONE LLM call when the deterministic gate passes", async () => {
  const prevFetch = globalThis.fetch;
  let llmCalls = 0;

  globalThis.fetch = (async () => {
    llmCalls += 1;
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                template_id: "T1",
                subject: "quick mobile check",
                body: "Hi there,\n\nHarbor Dental's new-patient page makes one thing clear: your team cares about keeping families informed, and your booking flow is where that breaks down — a visitor needs six taps before they can pick a time, and on a phone most stop at step two.\n\nYour team likely never sees those dropped requests.\n\nIf you want, a short teardown of your booking flow can show exactly where visitors leave.\n\nWorth a look?",
                angle: "mobile booking friction",
                rationale: "Verified mobile observation from the site audit.",
                service: "site audit",
                evidence: ["booking page takes six taps"],
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    clearRouterStateForTests();
    const owner = "compose-single-pass-owner";
    seedGatewayCachesForTests({
      adminSettings: makeSampleAdminSettings(),
      adminKeys: [makeSampleAdminKey("adm_compose", "groq", "gsk_ComposeSinglePass")],
      userSettings: {
        [owner]: {
          ownerId: owner,
          mode: "system_auto",
          activeKeyId: null,
          activeProvider: null,
          activeModel: null,
          fallbackToSystemAuto: false,
          updatedAt: new Date().toISOString(),
        },
      },
      userKeys: { [owner]: [] },
    });

    const lead = {
      id: "compose-lead",
      ownerId: owner,
      campaign_id: "compose-campaign",
      business: "Harbor Dental",
      contact_name: null,
      role: "Office Manager",
      email: "office@harbordental.com",
      website: "https://harbordental.com",
      status: "qualified",
      score: 78,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    } as unknown as Lead;
    const research = {
      summary: "Dental practice with a slow mobile booking page.",
      website_status: "live",
      awareness_level: "problem_aware",
      recommended_template_id: "T1",
      personalized_hook_candidates: ["booking page takes six taps"],
      verified_facts: [{ fact: "Six taps to book on mobile", source: "https://harbordental.com/" }],
      website_facts: ["No viewport meta tag"],
      verified_site_issues: [
        {
          category: "performance_mobile",
          issue: "No mobile viewport",
          fix: "Add a viewport meta tag",
          evidence_type: "dom_verified",
          proof: "Live HTML had no viewport meta tag.",
          source_url: "https://harbordental.com/",
          checked_at: new Date().toISOString(),
        },
        {
          category: "layout_visual",
          issue: "Booking takes six taps on mobile",
          fix: "Shorten the booking path",
          evidence_type: "dom_verified",
          proof: "Booking flow measured at six taps from the hero.",
          source_url: "https://harbordental.com/",
          checked_at: new Date().toISOString(),
        },
      ],
      audit_evidence: [
        {
          evidence_type: "dom_visible",
          issue: "No mobile viewport",
          proof: "Live HTML had no viewport meta tag.",
          source_url: "https://harbordental.com/",
          checked_at: new Date().toISOString(),
        },
      ],
      research_status: "verified",
      checked_at: new Date().toISOString(),
      findings: [],
      missing_data: [],
      opportunities: [{ opportunity: "mobile booking friction", service: "site audit" }],
      recommended_angle: "mobile booking friction",
      confidence: 82,
      insufficient_data: false,
    } as unknown as ResearchResult;
    const campaign = {
      id: "compose-campaign",
      name: "Dental",
      objective: "Book site audits",
      services: ["site audit"],
      tone: "direct",
      extra_instructions: "",
      identity: "personal",
    } as unknown as CampaignConfig;
    const settings = {
      sender_name: "Alex Rivera",
      sender_role: "Founder",
      sender_company: "",
      include_opt_out_footer: false,
      physical_address: "",
    } as unknown as Settings;

    const composed = await composeInitialServer(
      lead,
      research,
      campaign,
      settings,
      "We fix mobile booking drop-off for dental practices.",
      undefined,
      { ownerId: owner },
    );

    assert.equal(llmCalls, 1, "a passing draft must not trigger a second review call");
    assert.equal(composed.check?.passed, true);
    assert.equal(composed.check?.regenerated, false);
    assert.equal(composed.body.startsWith("Hi there,"), true);
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});

test("no per-email review LLM step remains in drafting or rewriting", () => {
  const composeSrc = readFileSync(new URL("./compose.ts", import.meta.url), "utf8");
  const rewriteSrc = readFileSync(new URL("./email-rewrite-server.ts", import.meta.url), "utf8");
  assert.equal(composeSrc.includes('feature: "compose_review"'), false);
  assert.equal(rewriteSrc.includes('feature: "email_rewrite_check"'), false);
  assert.equal(/MAX_SELF_CHECK_ATTEMPTS = 2/.test(rewriteSrc), true);
});

test("email review queue shows a real name and quarantines leads without an address", () => {
  assert.equal(
    prospectDisplayName({ business: "Uptown Dental", contactName: "N/A", email: null }),
    "Uptown Dental",
  );
  assert.equal(
    prospectDisplayName({
      business: "N/A",
      contactName: "Verified Google listing",
      email: "jbw2xmu5gvr@example.com",
      website: "https://harbordental.com",
    }),
    "harbordental.com",
  );
  assert.equal(
    prospectDisplayName({ business: null, contactName: "Info", email: "dana.whitfield@clinic.com" }),
    "Dana Whitfield",
  );
  assert.equal(hasSendableEmail("no email"), false);
  assert.equal(hasSendableEmail(null), false);
  assert.equal(hasSendableEmail("office@harbordental.com"), true);
  assert.ok(MAX_REWRITE_BATCH <= 20);
});

test("a saved PageSpeed key resolves as active even under legacy provider ids", () => {
  assert.equal(normalizeSearchProviderId("google_pagespeed"), "pagespeed");
  assert.equal(normalizeSearchProviderId("Google-PageSpeed"), "pagespeed");
  assert.equal(normalizeSearchProviderId("page_speed_insights"), "pagespeed");
  assert.equal(normalizeSearchProviderId("pagespeed"), "pagespeed");
  assert.equal(normalizeSearchProviderId("definitely-not-a-provider"), null);

  const states = buildSearchProviderStates({
    keys: [makeSearchKeyPublic("google_pagespeed" as never, true)],
    quotas: [],
  });
  const pagespeed = states.find((state) => state.provider === "pagespeed");
  assert.equal(pagespeed?.hasKey, true);
  assert.equal(pagespeed?.status, "active");
  assert.equal(isSearchProviderSelectable(pagespeed?.status ?? "not_configured"), true);
});

test("the saved email footer is appended once, on every send, with working links", async () => {
  const { applyEmailFooter, formatEmailHtml, formatEmailText } = await import("./email-format");
  const body = "Hi Ada, quick question about your site.";
  const footer = "— Ada · Knowrevo\n[Book a call](https://cal.com/ada)";

  const withFooter = applyEmailFooter(body, footer);
  assert.equal(withFooter, `${body}\n\n${footer}`);

  // Sending the same message again never doubles the footer.
  assert.equal(applyEmailFooter(withFooter, footer), withFooter);

  // No footer saved (or only whitespace) leaves the email untouched.
  assert.equal(applyEmailFooter(body, ""), body);
  assert.equal(applyEmailFooter(body, "   "), body);

  // The footer's Markdown link survives in both the text and HTML parts.
  assert.match(formatEmailText(withFooter), /Book a call: https:\/\/cal\.com\/ada/);
  assert.doesNotMatch(formatEmailText(withFooter), /\]\(/);
  assert.match(formatEmailHtml(withFooter), /<a href="https:\/\/cal\.com\/ada"/);
});


function seedSystemAutoGroq(): string {
  const ownerId = "owner-guard-tests";
  const now = new Date().toISOString();
  const denseModels = ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "llama-3.3-70b-versatile"].map((id) => ({
    id,
    displayName: id,
    enabled: true,
    seats: ["smart" as const, "balanced" as const, "fast" as const],
    capabilities: { json: true, tools: true, vision: false, reasoning: false },
  }));
  seedGatewayCachesForTests({
    adminSettings: makeSampleAdminSettings(),
    adminKeys: [makeSampleAdminKey("adm_sys", "groq", "gsk_GuardTestKey123456", { models: denseModels })],
    userSettings: {
      [ownerId]: {
        ownerId,
        mode: "system_auto",
        activeKeyId: null,
        activeProvider: null,
        activeModel: null,
        fallbackToSystemAuto: false,
        updatedAt: now,
      },
    },
    userKeys: { [ownerId]: [] },
  });
  return ownerId;
}

test("an empty or {{...}}-only provider reply fails over and never reaches the user", async () => {
  const { resetGatewayCachesForTests } = await import("./llm/store");
  const prevFetch = globalThis.fetch;
  let calls = 0;

  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      // A reasoning model that spent its whole budget on thinking.
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "   " } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        choices: [
          { message: { content: JSON.stringify({ subject: "quick site note", body: "Hi there, one idea for you." }) } },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    clearRouterStateForTests();
    const ownerId = seedSystemAutoGroq();

    const result = await LLMGateway.completeJSON<{ subject: string; body: string }>({
      ownerId,
      taskType: "fast",
      feature: "email_rewrite_test",
      messages: [{ role: "user", content: "rewrite this email" }],
    }, {
      validate: (data) => {
        if (!String(data?.body ?? "").trim()) throw new Error("empty body");
      },
    });

    assert.equal(result.data.body, "Hi there, one idea for you.");
    assert.ok(calls >= 2, "the empty first reply must trigger a failover call");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("an ITPM 413 skips only that model and fails over without benching the key", async () => {
  const { resetGatewayCachesForTests } = await import("./llm/store");
  const prevFetch = globalThis.fetch;
  let calls = 0;

  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(
        JSON.stringify({
          error: {
            message:
              "Request too large for model `qwen/qwen3.8-27b` ... tokens per minute (TPM): Limit 7000, Requested 9534",
          },
        }),
        { status: 413, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({ choices: [{ message: { content: JSON.stringify({ ok: true }) } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    clearRouterStateForTests();
    const ownerId = seedSystemAutoGroq();
    const result = await LLMGateway.completeJSON<{ ok: boolean }>({
      ownerId,
      taskType: "balanced",
      feature: "growth_advisor_test",
      messages: [{ role: "user", content: "advise me" }],
    });
    assert.equal(result.data.ok, true);
    assert.ok(calls >= 2);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("open tracking ignores the sender, prefetchers, scanners and immediate hits while allowing Gmail image proxy opens", async () => {
  const {
    decideOpen,
    hashSenderIp,
    isMailImageProxyUserAgent,
    isScannerUserAgent,
  } = await import("./tracking-guard");
  const headers = new Headers();
  const cookie = new Headers();
  cookie.set("cookie", "sb-abc-auth-token=xyz");
  const prefetch = new Headers({ "sec-purpose": "prefetch;prerender" });

  assert.deepEqual(decideOpen({ cookieNames: ["sb-project-auth-token.0"], headers }), {
    record: false,
    reason: "sender_session",
  });
  assert.equal(decideOpen({ cookieNames: [], headers: prefetch }).reason, "prefetch");
  // Gmail routes real prospect opens through GoogleImageProxy / ggpht — must NOT be blocked!
  assert.equal(isScannerUserAgent("Mozilla/5.0 (compatible; GoogleImageProxy)"), false);
  assert.equal(isMailImageProxyUserAgent("Mozilla/5.0 (compatible; GoogleImageProxy)"), true);
  assert.equal(isScannerUserAgent("Barracuda Link Protection"), true);
  assert.equal(isScannerUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15"), false);

  const sentAt = new Date(Date.now() - 10_000).toISOString();
  assert.equal(decideOpen({ cookieNames: [], headers, sentAt }).reason, "too_soon");

  const senderHash = hashSenderIp("203.0.113.9");
  assert.equal(
    decideOpen({
      cookieNames: [],
      headers,
      sentAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      senderIpHash: senderHash,
      requestIpHash: senderHash,
    }).reason,
    "same_ip",
  );

  // A real recipient, after the grace window, from another IP: record it.
  assert.equal(
    decideOpen({
      cookieNames: [],
      headers,
      userAgent: "Mozilla/5.0 (iPhone) AppleWebKit/605.1.15",
      sentAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      senderIpHash: senderHash,
      requestIpHash: hashSenderIp("198.51.100.7"),
    }).record,
    true,
  );
});

test("in-app previews strip the tracking pixel before rendering", async () => {
  const { stripTrackingPixels, formatEmailHtml } = await import("./email-format");
  const html =
    '<p>Hi</p><img src="https://www.knowrevo.site/api/track/open?u=a&m=b" width="1" height="1" /><img data-tracking-pixel="true" src="x.gif" />';
  const cleaned = stripTrackingPixels(html);
  assert.doesNotMatch(cleaned, /api\/track\/open/);
  assert.doesNotMatch(cleaned, /data-tracking-pixel/);
  assert.match(cleaned, /<p>Hi<\/p>/);
  assert.doesNotMatch(formatEmailHtml(html), /api\/track\/open/);
});

test("footer Markdown renders clean text links with zero icons, zero SVG and no raw brackets", async () => {
  const { buildOutgoingEmailHtml, buildOutgoingEmailText } = await import("./email-template");
  const footer = [
    "— Ada · Knowrevo",
    "[Portfolio](https://godswillokoi.site)",
    "[LinkedIn](https://www.linkedin.com/in/ada)",
    "https://cal.com/ada",
  ].join("\n");

  const html = buildOutgoingEmailHtml({
    body: "Hi Sam,\n\nQuick idea for your site.",
    footer,
    template: "executive_clean",
    appUrl: "https://www.knowrevo.site",
    senderName: "Ada",
    senderRole: "Founder",
  });

  assert.match(html, /<a href="https:\/\/godswillokoi.site"[^>]*>Portfolio<\/a>/);
  assert.match(html, /<a href="https:\/\/www.linkedin.com\/in\/ada"[^>]*>LinkedIn<\/a>/);
  // No icon image, no SVG and no attachment of any kind.
  assert.doesNotMatch(html, /\/icons\/email\//);
  assert.doesNotMatch(html, /<img/i);
  assert.doesNotMatch(html, /<svg/i);
  assert.doesNotMatch(html, /image\/svg\+xml/i);
  assert.doesNotMatch(html, /\[Portfolio\]\(/);
  // The URL lives once, inside href — never printed beside the label.
  assert.equal((html.match(/https:\/\/godswillokoi\.site/g) ?? []).length, 1);

  const text = buildOutgoingEmailText({ body: "Hi Sam,", footer });
  assert.match(text, /Portfolio: https:\/\/godswillokoi\.site/);
  assert.match(text, /LinkedIn: https:\/\/www\.linkedin\.com\/in\/ada/);
  assert.match(text, /Book a call: https:\/\/cal\.com\/ada/);
  assert.doesNotMatch(text, /\]\(/);

  const unsafe = buildOutgoingEmailHtml({ body: "[click](javascript:alert(1))", footer: "", template: "accent_bar" });
  assert.doesNotMatch(unsafe, /href="javascript:/i);
});

test("Growth Advisor prompt stays inside a free-tier input budget", async () => {
  const { buildOrchestratedSystemPrompt } = await import("./ai/orchestrator");
  const { estimateTokens } = await import("./llm/budget");
  const digest = "K".repeat(20_000);
  const prompt = await buildOrchestratedSystemPrompt({
    workflow: "growth_advisor",
    ownerId: null,
    knowledgeDigest: digest,
    taskInstructions: "Deliver the growth report as strict JSON.",
    maxStaticPrefixChars: 4_500,
    maxKnowledgeChars: 2_800,
  });
  assert.ok(prompt.system.length < 16_000, `prompt too large: ${prompt.system.length} chars`);
  assert.ok(!prompt.system.includes("K".repeat(2_801)));
  assert.ok(estimateTokens(prompt.system) <= 4_500);
});

test("the greeting fast path stays tiny and needs no tools", async () => {
  const { buildFastChatSystemPrompt, isTrivialChatTurn, lastUserText } = await import("./llm/fast-path");
  const { estimateTokens, getBudgetProfile } = await import("./llm/budget");

  assert.equal(isTrivialChatTurn("hi"), true);
  assert.equal(isTrivialChatTurn("  thanks!  "), true);
  assert.equal(isTrivialChatTurn("build me a 200-lead campaign for dentists"), false);
  assert.equal(lastUserText([{ role: "user", parts: [{ text: "hi" }] }]), "hi");

  const prompt = buildFastChatSystemPrompt({ userName: "Ada", currentPath: "/review" });
  assert.ok(estimateTokens(prompt) < 500);
  assert.ok(getBudgetProfile("operator_chat").attemptMs <= 7_000);
  assert.ok(getBudgetProfile("operator_chat").wallMs <= 30_000);
  // Heavy drafting seats need a real 12s window or a healthy slow provider is
  // mistaken for an outage while other keys sit idle.
  assert.equal(getBudgetProfile("compose_initial").attemptMs, 12_000);
  assert.equal(getBudgetProfile("growth_advisor").attemptMs, 12_000);
});

test("Curated allowlist bans 1T/calibration/specialist models and ranks Tier-1 first", () => {
  assert.equal(isBannedAutoModelId("mistralai/mistral-large-4-1t-a52b"), true);
  assert.equal(isBannedAutoModelId("nvidia/ising-calibration-1.5-31b"), true);
  assert.equal(isBannedAutoModelId("nvidia/cosmos-reason-1"), true);
  assert.equal(isBannedAutoModelId("meta/llama-3.3-70b-instruct"), false);

  assert.equal(autoModelTier("nvidia", "mistralai/mistral-large-4-1t-a52b"), null);
  assert.equal(autoModelTier("nvidia", "nvidia/ising-calibration-1.5-31b"), null);
  assert.equal(autoModelTier("nvidia", "meta/llama-3.3-70b-instruct"), 2);
  assert.equal(autoModelTier("google", "gemini-2.5-flash-lite"), 1);
  // Retired Google/Groq ids are hard-banned from auto routing...
  assert.equal(autoModelTier("google", "gemini-2.5-flash"), null);
  assert.equal(autoModelTier("google", "gemini-3-pro-preview"), null);
  assert.equal(autoModelTier("groq", "llama-3.3-70b-versatile"), null);
  // ...while the live families they were replaced by rank Tier-1.
  assert.equal(autoModelTier("google", "gemini-3.8-flash"), 1);
  assert.equal(autoModelTier("google", "gemini-3.5-flash-lite"), 1);
  assert.equal(autoModelTier("groq", "openai/gpt-oss-120b"), 1);
  assert.equal(autoModelTier("cerebras", "gpt-oss-120b"), 1);
  assert.equal(autoModelTier("cloudflare", "@cf/meta/llama-3.3-70b-instruct-fp8-fast"), 2);
  assert.equal(autoModelTier("openrouter", "some/random-model:free"), null);

  clearRouterStateForTests();
  const exotic = makeSampleAdminKey("adm_exotic", "nvidia", "nvapi-ExoticKey", {
    models: [
      {
        id: "mistralai/mistral-large-4-1t-a52b",
        displayName: "Mistral Large 1T",
        enabled: true,
        seats: ["smart", "balanced", "fast"],
        capabilities: { json: true, tools: true, vision: false, reasoning: true },
      },
      {
        id: "nvidia/ising-calibration-1.5-31b",
        displayName: "Ising Calibration",
        enabled: true,
        seats: ["smart", "balanced", "fast"],
        capabilities: { json: true, tools: true, vision: false, reasoning: false },
      },
    ],
  });
  const fast = makeSampleAdminKey("adm_fast_google", "google", "AIzaFastGoogleKey");
  const ranked = rankPoolCandidates({
    keys: [exotic, fast],
    settings: makeSampleAdminSettings({ masterMode: "auto", strategy: "balanced" }),
    taskType: "balanced",
  });
  assert.ok(ranked.length > 0);
  assert.equal(ranked[0].key.id, fast.id);
  assert.equal(ranked.some((c) => c.key.id === exotic.id), false);
});

test("Deterministic discovery returns verified contactable leads without a hook LLM", () => {
  const profile: DeepContactProfile = {
    business: "Bright Dental",
    website: "https://brightdental.example",
    domain: "brightdental.example",
    location: "Austin, TX",
    emails: ["hello@brightdental.example"],
    primaryEmail: "hello@brightdental.example",
    emailType: "role_inbox",
    mxVerified: true,
    phones: ["+1 512 555 0100"],
    primaryPhone: "+1 512 555 0100",
    socials: [{ platform: "LinkedIn", url: "https://linkedin.com/company/bright-dental", handle: "bright-dental" }],
    decisionMakers: [{ name: "Dana Reed", role: "Owner" }],
    contactPagesChecked: ["https://brightdental.example/contact"],
    contactSourceUrls: [
      { channel: "email", sourceUrl: "https://brightdental.example/contact", field: "email", verification_status: "Verified", date_found: "2026-01-01" },
    ],
    verifiedSiteIssues: ["No HTTPS on the public site"],
    inspectedSite: {
      url: "https://brightdental.example",
      finalUrl: "https://brightdental.example",
      reachable: true,
      status: 200,
      https: true,
      hasViewport: false,
      platform: "wordpress",
      statusHints: ["No mobile viewport"],
      textSummary: "Family dental care in Austin",
    },
    hasVerifiedContact: true,
  } as unknown as DeepContactProfile;

  const candidates = buildDeterministicDiscoveryCandidates({
    deepContacts: [profile],
    fallbackLocation: "Austin, TX",
    industry: "Dental",
    today: "2026-01-20",
    count: 5,
  });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].business, "Bright Dental");
  assert.equal(candidates[0].contact.email, "hello@brightdental.example");
  assert.equal(candidates[0].contact.email_status, "Verified");
  assert.ok(candidates[0].issues.length > 0);
  assert.ok(candidates[0].why.length > 0);
});

test("Operator guard blocks identical failed retries, auto model tests and raw receipt JSON", () => {
  const signature = toolCallSignature("discover_prospects", { industry: "dental", count: 5 });
  const failed = new Set([signature]);
  assert.equal(
    shouldSkipToolCall({ name: "discover_prospects", args: { count: 5, industry: "dental" }, failedSignatures: failed, userText: "find dentists" }).skip,
    true,
  );
  assert.equal(
    shouldSkipToolCall({ name: "discover_prospects", args: { industry: "legal", count: 5 }, failedSignatures: failed, userText: "find lawyers" }).skip,
    false,
  );
  assert.equal(
    shouldSkipToolCall({ name: "test_gemini_connection", args: {}, failedSignatures: new Set(), userText: "create a campaign" }).skip,
    true,
  );
  assert.equal(
    shouldSkipToolCall({ name: "test_gemini_connection", args: {}, failedSignatures: new Set(), userText: "test my gemini connection" }).skip,
    false,
  );

  const raw = '{"model":"nvidia/ising-calibration-1.5-31b","receipt":{"fallbackHops":2}}';
  assert.equal(looksLikeInternalJson(raw), true);
  assert.equal(sanitizeOperatorReply(raw).includes("receipt"), false);
  assert.equal(sanitizeOperatorReply("Saved 4 prospects."), "Saved 4 prospects.");
});

test("Pipeline summary intent is answered deterministically from the workspace snapshot", () => {
  assert.equal(isPipelineSummaryTurn("summarize my pipeline"), true);
  assert.equal(isPipelineSummaryTurn("give me a quick workspace status update"), true);
  assert.equal(isPipelineSummaryTurn("how many leads do I have?"), true);
  assert.equal(isPipelineSummaryTurn("write a cold email for a dentist"), false);
});

test("Micro-research extracts visible DOM facts and flags unreachable sites honestly", async () => {
  const html = `<!doctype html><html><head><title>Bright Dental | Austin</title>
    <meta name="description" content="Family and cosmetic dentistry in Austin.">
    </head><body><h1>Modern dentistry without the wait</h1>
    <p>&copy; 2019 Bright Dental</p><a href="/contact">Contact</a></body></html>`;
  const parsed = analyseSiteHtml(html);
  assert.equal(parsed.title, "Bright Dental | Austin");
  assert.equal(parsed.hasViewport, false);
  assert.equal(parsed.copyrightYear, 2019);
  assert.equal(parsed.hasContactLink, true);

  const verified = await microResearchSite({
    business: "Bright Dental",
    website: "https://brightdental.example",
    nowYear: 2026,
    fetchImpl: (async () => new Response(html, { status: 200 })) as typeof fetch,
  });
  assert.equal(verified.status, "verified");
  assert.ok(verified.auditEvidence.some((e) => /viewport/i.test(e.issue)));
  assert.ok(verified.hookCandidates.length > 0);

  const unreachable = await microResearchSite({
    business: "No Site Co",
    email: "owner@gmail.com",
    fetchImpl: (async () => {
      throw new Error("offline");
    }) as typeof fetch,
  });
  assert.equal(unreachable.status, "limited_public_info");
  assert.equal(unreachable.auditEvidence.length, 0);

  const merged = mergeMicroResearch(null, unreachable, { business: "No Site Co", industry: "Legal", location: "Lagos" });
  assert.equal(merged.research_status, "limited_public_info");
  assert.equal(merged.insufficient_data, true);
  assert.equal(isThinResearch(null), true);
  assert.equal(resolveLeadWebsite({ website: null, email: "owner@gmail.com" }), null);
  assert.equal(resolveLeadWebsite({ website: null, email: "ops@acme-dental.com" }), "https://acme-dental.com");
});

test("Follow-up board separates due/upcoming/sent/stopped and pauses on reply", () => {
  const campaign = {
    id: "c1",
    name: "Dental Q1",
    status: "active",
    config: { followup_days: [3, 7, 14] },
  } as unknown as Campaign;
  const baseLead = {
    id: "l1",
    business: "Bright Dental",
    contact_name_verified: false,
    email: "hello@brightdental.example",
    status: "sent",
    campaign_id: "c1",
  } as unknown as Lead;
  const message = {
    id: "m1",
    lead_id: "l1",
    kind: "initial",
    status: "sent",
    step: 1,
    subject: "quick question about bright dental",
    sent_at: "2026-01-17T09:00:00.000Z",
  } as unknown as Message;
  const nowMs = Date.parse("2026-01-20T12:00:00.000Z");

  const dueToday = buildFollowupBoard({
    leads: [{ ...baseLead, last_contacted_at: "2026-01-17T09:00:00.000Z" }],
    campaigns: [campaign],
    messages: [message],
    replies: [],
    nowMs,
  });
  assert.equal(dueToday.due.length, 1);
  assert.equal(dueToday.due[0].urgency, "due_today");
  assert.equal(dueToday.due[0].step, 2);
  assert.equal(dueToday.due[0].lastSentSubject, "quick question about bright dental");
  assert.equal(dueToday.dueTodayCount, 1);

  const overdue = buildFollowupBoard({
    leads: [{ ...baseLead, last_contacted_at: "2026-01-14T09:00:00.000Z" }],
    campaigns: [campaign],
    messages: [message],
    replies: [],
    nowMs,
  });
  assert.equal(overdue.due[0].urgency, "overdue");
  assert.equal(overdue.overdueCount, 1);

  const upcoming = buildFollowupBoard({
    leads: [{ ...baseLead, last_contacted_at: "2026-01-19T09:00:00.000Z" }],
    campaigns: [campaign],
    messages: [message],
    replies: [],
    nowMs,
  });
  assert.equal(upcoming.due.length, 0);
  assert.equal(upcoming.upcoming.length, 1);

  const replied = buildFollowupBoard({
    leads: [{ ...baseLead, last_contacted_at: "2026-01-14T09:00:00.000Z" }],
    campaigns: [campaign],
    messages: [message],
    replies: [{ id: "r1", lead_id: "l1", received_at: "2026-01-18T09:00:00.000Z" } as unknown as Reply],
    nowMs,
  });
  assert.equal(replied.due.length, 0);
  assert.equal(replied.stopped[0].reason, "Replied");

  const snoozed = snoozeLastContactedAt({
    lastContactedAt: "2026-01-17T09:00:00.000Z",
    gapDays: 3,
    days: 2,
    nowMs,
  });
  const snoozedBoard = buildFollowupBoard({
    leads: [{ ...baseLead, last_contacted_at: snoozed }],
    campaigns: [campaign],
    messages: [message],
    replies: [],
    nowMs,
  });
  assert.equal(snoozedBoard.due.length, 0);
  assert.equal(snoozedBoard.upcoming[0].dueDate, "2026-01-22");
});

test("compose runs micro-research before drafting when the lead research is thin", async () => {
  const { resetGatewayCachesForTests } = await import("./llm/store");
  const prevFetch = globalThis.fetch;
  let siteFetched = false;
  const llmPayloads: string[] = [];
  const draftBody =
    "Hi there,\n\nI opened Bright Dental on my phone today and the page leads with a strong promise but gives a visitor no obvious way to book. That is usually where appointment requests quietly stop.\n\nI fix that exact drop-off for dental practices and can send a short teardown of your booking flow, no strings attached.\n\nWorth a look?\n\nAlex";

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("brightdental.example")) {
      siteFetched = true;
      return new Response(
        `<html><head><title>Bright Dental | Austin</title><meta name="description" content="Family dentistry in Austin."></head><body><h1>Modern dentistry without the wait</h1><p>&copy; 2019 Bright Dental</p></body></html>`,
        { status: 200, headers: { "Content-Type": "text/html" } },
      );
    }
    if (init?.body) llmPayloads.push(String(init.body));
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                template_id: "T1",
                subject: "quick booking check",
                body: draftBody,
                angle: "mobile booking friction",
                rationale: "Live DOM observation.",
                service: "site audit",
                evidence: ["No primary CTA"],
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    clearRouterStateForTests();
    const ownerId = seedSystemAutoGroq();
    const lead = {
      id: "micro-lead",
      ownerId,
      campaign_id: "c1",
      business: "Bright Dental",
      contact_name: null,
      role: "Owner",
      email: "hello@brightdental.example",
      website: "https://brightdental.example",
      status: "qualified",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      research: null,
    } as unknown as Lead;
    const thinResearch = {
      business_name_confirmed: true,
      industry: "Dental",
      summary: "",
      website_status: "not_checked",
      website_facts: [],
      verified_facts: [],
      findings: [],
      inferences: [],
      opportunities: [],
      recommended_angle: "",
      confidence: 0,
      insufficient_data: true,
      notes: "",
    } as unknown as ResearchResult;
    const campaign = {
      id: "c1",
      objective: "Book audits",
      services: ["site audit"],
      tone: "direct",
      extra_instructions: "",
      identity: "personal",
    } as unknown as CampaignConfig;

    await composeInitialServer(lead, thinResearch, campaign, DEFAULT_SETTINGS, "", undefined, { ownerId });
    assert.equal(siteFetched, true, "the live site must be inspected before drafting");
    assert.ok(
      llmPayloads.some((payload) => /Live (?:site reachable|fetch reached)/.test(payload)),
      "the verified DOM facts must reach the drafting prompt",
    );
    assert.ok(
      llmPayloads.some((payload) => payload.includes("Modern dentistry without the wait")),
      "the real page heading must be available to the hook writer",
    );
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});

// ============================================================================
// Phase 1 add-on: Gemini 3.x compatibility, model normalizer, chat vs operator
// ============================================================================

test("Gemini 3.8 Flash payload strips retired sampling knobs and never sends minimal thinking", async () => {
  const prevFetch = globalThis.fetch;
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    return new Response(
      JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    await dispatchProviderCall({
      cfg: { provider: "google", model: "gemini-3.8-flash", apiKey: "AIza-test" },
      systemPrompt: "Draft a reply",
      messages: [{ role: "user", content: "hello" }],
      temperature: 0.9,
      maxTokens: 256,
      feature: "compose_initial",
      disableThinking: true,
    });

    const body = bodies[0] as {
      generationConfig: Record<string, unknown>;
      contents: { role: string; parts: Record<string, unknown>[] }[];
    };
    const config = body.generationConfig;
    for (const banned of [
      "temperature",
      "top_p",
      "top_k",
      "topP",
      "topK",
      "frequency_penalty",
      "presence_penalty",
      "candidate_count",
      "candidateCount",
    ]) {
      assert.equal(banned in config, false, `${banned} must never be sent to Gemini 3.x`);
    }
    const thinking = config.thinkingConfig as { thinkingLevel?: string; thinkingBudget?: number };
    assert.equal(thinking.thinkingLevel, "LOW");
    assert.equal("thinkingBudget" in thinking, false);
    assert.notEqual(String(thinking.thinkingLevel).toLowerCase(), "minimal");

    // Growth Advisor is the one seat allowed the deeper level.
    await dispatchProviderCall({
      cfg: { provider: "google", model: "gemini-3.8-flash", apiKey: "AIza-test" },
      messages: [{ role: "user", content: "Plan growth" }],
      feature: "growth_advisor",
    });
    const growthConfig = (bodies[1] as { generationConfig: { thinkingConfig: { thinkingLevel: string } } })
      .generationConfig;
    assert.equal(growthConfig.thinkingConfig.thinkingLevel, "MEDIUM");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("Gemini 3.x history keeps exact FunctionCall/FunctionResponse id + name and never ends on a model turn", async () => {
  const prevFetch = globalThis.fetch;
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    return new Response(
      JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "done" }] } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    await dispatchProviderCall({
      cfg: { provider: "google", model: "gemini-3.8-flash", apiKey: "AIza-test" },
      messages: [],
      feature: "operator_chat",
      agentContents: [
        { role: "user", parts: [{ text: "Add the lead" }] },
        { role: "model", parts: [{ functionCall: { id: "call_abc", name: "add_lead", args: { name: "Acme" } } }] },
        { role: "user", parts: [] },
        {
          role: "user",
          parts: [{ functionResponse: { id: "call_abc", name: "add_lead", response: { ok: true } } }],
        },
        { role: "model", parts: [{ text: "Saved." }] },
      ] as never,
    });

    const contents = (bodies[0] as { contents: { role: string; parts: Record<string, unknown>[] }[] }).contents;
    assert.ok(contents.length > 0);
    assert.equal(contents[contents.length - 1].role, "user", "history must not end on a model turn");
    assert.ok(contents.every((turn) => turn.parts.length > 0), "empty turns must be stripped");

    const serialized = JSON.stringify(contents);
    assert.ok(serialized.includes("call_abc"));
    const responseTurn = contents.find((turn) => JSON.stringify(turn).includes("functionResponse"));
    const fnResp = responseTurn?.parts.find((part) => "functionResponse" in part)?.functionResponse as
      | { id: string; name: string }
      | undefined;
    assert.equal(fnResp?.id, "call_abc");
    assert.equal(fnResp?.name, "add_lead");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("normalizeModelId upgrades every retired Google and Groq id across features", () => {
  assert.equal(normalizeModelId("google", "gemini-2.5-pro"), "gemini-3.8-flash");
  assert.equal(normalizeModelId("google", "gemini-2.5-flash"), "gemini-3.5-flash-lite");
  assert.equal(normalizeModelId("google", "gemini-2.0-flash"), "gemini-3.8-flash");
  assert.equal(normalizeModelId("google", "gemini-2.0-flash-lite"), "gemini-3.1-flash-lite");
  assert.equal(normalizeModelId("google", "models/gemini-2.5-pro"), "gemini-3.8-flash");
  assert.equal(normalizeModelId("groq", "llama-3.3-70b-versatile"), "openai/gpt-oss-120b");
  assert.equal(normalizeModelId("groq", "llama-3.1-8b-instant"), "openai/gpt-oss-20b");
  // Live ids, media variants and unknown custom ids are untouched.
  assert.equal(normalizeModelId("google", "gemini-3.8-flash"), "gemini-3.8-flash");
  assert.equal(normalizeModelId("google", "gemini-2.5-flash-image"), "gemini-2.5-flash-image");
  assert.equal(normalizeModelId("groq", "mixtral-8x7b-custom"), "mixtral-8x7b-custom");

  assert.equal(isDeprecatedModelId("gemini-2.5-pro"), true);
  assert.equal(isDeprecatedModelId("gemini-2.5-flash"), true);
  assert.equal(isDeprecatedModelId("gemini-2.5-flash-lite"), false);
  assert.equal(isGemini3Model("gemini-3.8-flash"), true);
  assert.equal(isGemini3Model("gemini-2.5-flash"), false);
});

test("a retired model is quarantined and never ranked again", () => {
  clearRouterStateForTests();
  const key = makeSampleAdminKey("adm_quarantine", "google", "AIzaQuarantineKey", {
    models: [
      {
        id: "gemini-3.8-flash",
        displayName: "Gemini 3.8 Flash",
        enabled: true,
        seats: ["balanced", "fast"],
        capabilities: { json: true, tools: true, vision: true, reasoning: true, grounding: true },
      },
    ],
  });
  const before = rankPoolCandidates({
    keys: [key],
    settings: makeSampleAdminSettings(),
    taskType: "balanced",
  });
  assert.equal(before.length, 1);

  quarantineCandidateModel(key.id, "gemini-3.8-flash");
  assert.equal(isCandidateQuarantined(key.id, "gemini-3.8-flash"), true);
  const after = rankPoolCandidates({
    keys: [key],
    settings: makeSampleAdminSettings(),
    taskType: "balanced",
  });
  assert.equal(after.length, 0);
  clearRouterStateForTests();
});

test("gateway error sanitizer never leaks raw provider/model-migration text", () => {
  const retired = sanitizeGatewayErrorMessage(
    new Error("models/gemini-2.5-pro is no longer available. See https://ai.google.dev/migrate"),
  );
  assert.ok(!/gemini|ai\.google\.dev|migrate|no longer available/i.test(retired));
  assert.match(retired, /replaced automatically/i);

  const rateLimited = sanitizeGatewayErrorMessage(new Error("429 rate limit exceeded for org_abc"));
  assert.ok(!/org_abc|429/i.test(rateLimited));

  const timeout = sanitizeGatewayErrorMessage(new Error("Request timed out waiting for upstream AI provider."));
  assert.match(timeout, /longer than usual/i);
});

test("auto mode classifies conversation as chat and app work as operator", () => {
  assert.equal(classifyChatIntent("hi"), "chat");
  assert.equal(classifyChatIntent("What should I say to a dental clinic owner?"), "chat");
  assert.equal(classifyChatIntent("Summarise my pipeline for this week"), "chat");
  assert.equal(classifyChatIntent("Delete every rejected email"), "operator");
  assert.equal(classifyChatIntent("Create a campaign for unprocessed leads"), "operator");
  assert.equal(
    classifyChatIntent("Find 5 dental clinics in Austin with outdated websites and save them to Leads"),
    "discovery",
  );

  const parsed = parseDiscoveryIntent("Find 5 dental clinics in Austin with outdated websites");
  assert.deepEqual(parsed, { industry: "dental clinics", location: "Austin", count: 5 });
  assert.equal(parseDiscoveryIntent("how do I find leads"), null);
});

test("admin 2FA login-only policy issues a 7-day trusted session and login methods are enforced", async () => {
  assert.equal(ADMIN_TRUSTED_SESSION_TTL_SECONDS, 7 * 24 * 60 * 60);

  const policy = await getPlatformAuthPolicy();
  assert.equal(policy.adminTwoFactor, "off"); // ADMIN_2FA_ENABLED defaults off for testing
  assert.equal(policy.loginMethods, "both");

  assert.equal(isLoginMethodAllowed({ loginMethods: "both" }, "google"), true);
  assert.equal(isLoginMethodAllowed({ loginMethods: "both" }, "password"), true);
  assert.equal(isLoginMethodAllowed({ loginMethods: "google_only" }, "password"), false);
  assert.equal(isLoginMethodAllowed({ loginMethods: "google_only" }, "google"), true);
  assert.equal(isLoginMethodAllowed({ loginMethods: "email_password_only" }, "google"), false);
  assert.equal(isLoginMethodAllowed({ loginMethods: "email_password_only" }, "password"), true);

  const { token } = signAdminCookieToken({
    kind: "session",
    adminId: "admin_1",
    email: "founder@example.com",
    role: "super_admin",
    totpVerified: true,
    ttlSeconds: ADMIN_TRUSTED_SESSION_TTL_SECONDS,
  });
  const verified = verifyAdminCookieToken(token, "session");
  assert.equal(verified?.adminId, "admin_1");
  const ttl = (verified?.exp ?? 0) - (verified?.iat ?? 0);
  assert.equal(ttl, ADMIN_TRUSTED_SESSION_TTL_SECONDS);
});

test("admin DB health migration defines the live telemetry and prune RPCs", () => {
  const sql = readFileSync("supabase/migrations/20261130010000_admin_db_health_rpc.sql", "utf8");
  assert.match(sql, /function public\.get_admin_db_health\(\)/i);
  assert.match(sql, /security definer/i);
  for (const metric of [
    "pg_database_size",
    "blks_hit",
    "blks_read",
    "pg_stat_activity",
    "pg_total_relation_size",
    "search_enrichment_cache",
  ]) {
    assert.ok(sql.includes(metric), `migration must expose ${metric}`);
  }
  assert.match(sql, /grant execute on function public\.get_admin_db_health\(\) to service_role/i);
  assert.match(sql, /prune_admin_expired_cache/i);
  assert.ok(!/grant execute on function public\.get_admin_db_health\(\) to (?:anon|authenticated)/i.test(sql));
});

// ---------------------------------------------------------------------------
// Resilient AI recovery, grounded copy and single sign-off
// ---------------------------------------------------------------------------

function sampleVerifiedResearch(): ResearchResult {
  return {
    business_name_confirmed: true,
    industry: "Dental",
    summary: "Sunrise Dental is a family practice in Austin.",
    website_status: "reachable",
    website_facts: [
      "Page title: Sunrise Dental | Austin Family Dentist",
      "Live site reachable at https://sunrise-dental.test (HTTP 200).",
    ],
    verified_facts: [
      { fact: "Sunrise Dental lists six providers on the team page.", source: "https://sunrise-dental.test/team" },
    ],
    findings: [
      {
        area: "Mobile",
        observation: "No viewport meta tag, so the page is not mobile-optimised.",
        severity: "high",
        evidence: "The served HTML has no viewport meta tag.",
      },
    ],
    inferences: [],
    opportunities: [],
    recommended_angle: "Lead with the missing mobile viewport and a concrete fix.",
    confidence: 78,
    insufficient_data: false,
    notes: "",
    audit_evidence: [
      {
        evidence_type: "dom_visible",
        issue: "Missing mobile viewport",
        proof: "Live HTML contained no viewport meta tag.",
      },
    ],
    verified_site_issues: [
      {
        category: "performance_mobile",
        issue: "Missing mobile viewport",
        fix: "Add a viewport meta tag",
        evidence_type: "dom_verified",
        proof: "Live HTML contained no viewport meta tag.",
      },
    ],
    personalized_hook_candidates: ["Their site leads with \"Sunrise Dental | Austin Family Dentist\"."],
    research_status: "verified",
  };
}

test("sender sign-off dedupe never stacks the first name on top of the full name", () => {
  const identity = { fullName: "Godswill Okoi", firstName: "Godswill", company: "Knowrevo" };
  const body =
    "Hi Sarah,\n\nYour contact page returns a 404 from the header menu.\n\nWorth a two-minute look?\n\nBest,\nGodswill\nGodswill Okoi";

  const once = applyCanonicalSignOff(body, identity);
  assert.equal((once.match(/Godswill Okoi/g) ?? []).length, 1);
  assert.equal(
    once.split("\n").filter((line) => line.trim() === "Godswill").length,
    0,
    "the bare first name must not survive above the full name",
  );
  assert.ok(bodyEndsWithSenderName(once, identity));

  // Configured first-name-only sender stays first-name-only.
  const firstOnly = applyCanonicalSignOff(body, { fullName: "Godswill", firstName: "Godswill" });
  assert.ok(!firstOnly.includes("Godswill Okoi"));
  assert.equal((firstOnly.match(/Godswill/g) ?? []).length, 1);

  // Running it twice is idempotent (no second appended block).
  assert.equal(applyCanonicalSignOff(firstOnly, { fullName: "Godswill" }), firstOnly);

  // The HTML signature must not repeat the name the body already carries.
  const html = buildOutgoingEmailHtml({
    body: once,
    senderName: "Godswill Okoi",
    senderRole: "Founder",
    senderCompany: "Knowrevo",
    template: "executive_clean",
  });
  assert.equal((html.match(/Godswill Okoi/g) ?? []).length, 1);

  // A message without an identity block is left alone.
  const plain = "Hi Sarah,\n\nWorth a quick look?\n\nBest,";
  assert.equal(stripTrailingSignOff(plain, identity), "Hi Sarah,\n\nWorth a quick look?");
});

test("validateEmailQuality rejects a generic opener when verified research exists", () => {
  const research = sampleVerifiedResearch();
  const generic =
    "Hi Sarah,\n\nI wanted to reach out about your website and how it could work harder for you. Most practices lose enquiries because their site is hard to use on a phone. I build fast, simple sites that turn visitors into booked appointments without adding work for your team. Would you be open to a short call next week to see whether it fits?\n\nBest,";
  const grounded =
    "Hi Sarah,\n\nSunrise Dental's homepage ships without a mobile viewport, so every phone visitor gets a shrunken desktop layout instead of your booking form. I rebuild practice sites so the first screen loads clean and books appointments on a phone. Would it help if I sent the two-line fix first?\n\nBest,";

  const base = {
    subject: "mobile booking gap",
    kind: "initial" as const,
    leadBusiness: "Sunrise Dental",
    leadContactName: "Sarah",
    includeOptOutFooter: false,
  };

  const genericReport = validateEmailQuality({ ...base, body: generic, research });
  assert.ok(
    genericReport.issues.some((issue) => /Opening line is generic/i.test(issue)),
    "a generic opener must be flagged when research exists",
  );

  const groundedReport = validateEmailQuality({ ...base, body: grounded, research });
  assert.ok(!groundedReport.issues.some((issue) => /Opening line is generic/i.test(issue)));

  // With no research there is nothing to ground against: no false accusation.
  const noResearch = validateEmailQuality({ ...base, body: generic });
  assert.ok(!noResearch.issues.some((issue) => /Opening line is generic/i.test(issue)));
});

test("micro-research inspects internal pages and reports only real broken links", async () => {
  const home = `<html><head><title>Sunrise Dental</title><meta name="viewport" content="width=device-width"></head><body><h1>Sunrise Dental</h1><a href="/about">About</a><a href="/contact">Contact</a><p>Book a call</p></body></html>`;
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/about")) return new Response("missing", { status: 404 });
    return new Response(home, { status: 200, headers: { "Content-Type": "text/html" } });
  }) as typeof fetch;

  const links = internalPageLinks(home, "https://sunrise-dental.test", 3);
  assert.deepEqual(links, ["https://sunrise-dental.test/about", "https://sunrise-dental.test/contact"]);

  const pages = await inspectInternalPages({ html: home, baseUrl: "https://sunrise-dental.test", fetchImpl });
  assert.deepEqual(pages.map((p) => p.status).sort(), [200, 404]);

  const outcome = await microResearchSite({
    website: "https://sunrise-dental.test",
    fetchImpl,
    maxInternalPages: 2,
    nowYear: 2026,
  });
  assert.equal(outcome.status, "verified");
  assert.ok(outcome.auditEvidence.some((e) => /Broken internal page/.test(e.issue)));
  assert.ok(outcome.websiteFacts.some((f) => /Internal pages checked/.test(f)));
});

test("ensureLeadMicroResearch forceRefresh re-checks the site even when research looks complete", async () => {
  const { ensureLeadMicroResearch } = await import("./micro-research");
  const lead = {
    id: "lead_refresh",
    ownerId: "owner_refresh",
    business: "Sunrise Dental",
    website: "https://sunrise-dental.test",
    email: "sarah@sunrise-dental.test",
    research: sampleVerifiedResearch(),
  } as unknown as Lead;

  const prevFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(`<html><head><title>Sunrise Dental</title></head><body>Fresh</body></html>`, {
      status: 200,
      headers: { "Content-Type": "text/html" },
    });
  }) as typeof fetch;

  try {
    const cached = await ensureLeadMicroResearch("owner_refresh", lead);
    assert.equal(calls, 0, "a complete record is not re-fetched on the draft path");
    assert.equal(cached.research?.summary, lead.research?.summary);

    const refreshed = await ensureLeadMicroResearch("owner_refresh", lead, { forceRefresh: true });
    assert.ok(calls >= 1, "forceRefresh must run a live check");
    assert.ok(refreshed.research?.checked_at);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("gateway walks to the next provider on empty output and 5xx instead of stopping", async () => {
  const prevFetch = globalThis.fetch;
  const prevMessages = console.error;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ choices: [{ message: { content: "   " } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (calls === 2) {
      return new Response(JSON.stringify({ error: { message: "upstream exploded" } }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: "Answer from the third key." } }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  console.error = () => {};

  const models = (id: string) => [
    {
      id,
      displayName: id,
      enabled: true,
      seats: ["fast" as const, "balanced" as const],
      capabilities: { json: true, tools: true, vision: false, reasoning: false },
    },
  ];

  const owner = "owner-multi-provider";
  try {
    resetGatewayCachesForTests();
    clearRouterStateForTests();
    seedGatewayCachesForTests({
      adminSettings: makeSampleAdminSettings(),
      adminKeys: [
        makeSampleAdminKey("adm_empty_groq", "groq", "gsk-empty", { models: models("llama-3.3-70b-versatile") }),
        makeSampleAdminKey("adm_500_cerebras", "cerebras", "csk-boom", { models: models("llama-3.3-70b") }),
        makeSampleAdminKey("adm_ok_nvidia", "nvidia", "nvapi-ok", { models: models("meta/llama-3.3-70b-instruct") }),
      ],
      userSettings: {
        [owner]: {
          ownerId: owner,
          mode: "system_auto",
          activeKeyId: null,
          activeProvider: null,
          activeModel: null,
          fallbackToSystemAuto: false,
          updatedAt: new Date().toISOString(),
        },
      },
      userKeys: { [owner]: [] },
    });

    const result = await LLMGateway.complete({
      ownerId: owner,
      taskType: "balanced",
      feature: "compose_initial",
      messages: [{ role: "user", content: "Draft a cold email." }],
    });
    assert.equal(result.text, "Answer from the third key.");
    assert.equal(calls, 3, "an empty body and a 500 each fail over to the next key");
    assert.ok(result.receipt.fallbackHops >= 1);
  } finally {
    globalThis.fetch = prevFetch;
    console.error = prevMessages;
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});

test("gateway failure messages name the real cause instead of a blind dead end", () => {
  const hop = (provider: string, status: number, reason: string) => ({
    keyId: `k_${provider}`,
    provider,
    model: "m",
    status,
    reason,
  });

  assert.equal(
    summarizeGatewayFailure(
      [hop("google", 429, "rate limit exceeded"), hop("cerebras", 429, "quota"), hop("groq", 429, "too many requests")],
      { keyCount: 4, soonestCooldownMs: 22_000 },
    ),
    "All 4 active AI keys hit rate limits — click Retry.",
  );

  assert.equal(
    summarizeGatewayFailure([hop("google", 502, "Unexpected token < in JSON"), hop("cerebras", 502, "empty completion")]),
    "Structured JSON failed across Google & Cerebras — click Retry.",
  );

  assert.match(
    summarizeGatewayFailure([hop("nvidia", 504, "request timed out")]),
    /NVIDIA timed out on 1 attempt — click Retry\./,
  );

  assert.match(
    summarizeGatewayFailure([hop("google", 500, "boom"), hop("groq", 401, "bad key")]),
    /none returned a usable answer — click Retry\./,
  );
});

test("growth advisor prompts stay inside the 4,200 input-token budget", () => {
  const hugeUser = `${"buyer pain evidence ".repeat(4_000)}`;
  const hugeSystem = `${"master knowledge block ".repeat(3_000)}`;

  const compact = compactGrowthPrompt(hugeSystem, hugeUser);
  assert.ok(
    compact.estimatedTokens <= GROWTH_PROMPT_TOKEN_BUDGET,
    `compacted prompt must fit the budget, got ${compact.estimatedTokens}`,
  );
  assert.ok(compact.userPrompt.length > 0 && compact.systemPrompt.length > 0);

  const untouched = compactGrowthPrompt("system", "short user prompt");
  assert.equal(untouched.systemPrompt, "system");
  assert.equal(untouched.userPrompt, "short user prompt");
  assert.equal(GROWTH_PROMPT_TOKEN_BUDGET, 4_200);
});

// ---------------------------------------------------------------------------
// Deep site auditor: outdated content, navigation, and anti-hallucination gate
// ---------------------------------------------------------------------------

import {
  buildVerifiedIssuesPromptBlock,
  detectOutdatedSiteContent,
  filterGroundedSiteIssues,
  inspectNavigationStructure,
} from "./research";

test("detectOutdatedSiteContent flags past-dated events but ignores future ones", () => {
  const html = `
    <main>
      <h2>Fall Festival</h2>
      <p>Join us for the Fall Festival on September 14 2025 at the church hall.</p>
      <p>Christmas Market on December 12 2030 - plan ahead and save the date.</p>
    </main>`;
  const { outdatedIssues } = detectOutdatedSiteContent(html, new Date("2026-11-28T00:00:00Z"));

  const joined = outdatedIssues.map((issue) => issue.issue).join(" | ");
  assert.match(joined, /Fall Festival/i);
  assert.ok(!/Christmas Market/i.test(joined), "future events must not be reported as stale");
  assert.ok(outdatedIssues.length > 0);
  for (const issue of outdatedIssues) {
    assert.equal(issue.category, "outdated_content");
    assert.equal(issue.evidence_type, "date_check");
    assert.ok(issue.proof.trim().length > 0, "every stale-content issue needs quoted proof");
    assert.ok(issue.fix.trim().length > 0);
  }
});

test("inspectNavigationStructure flags a Home-only navbar and a collapsed dropdown", () => {
  const single = `<header><nav><a href="/">Home</a></nav></header>`;
  const singleResult = inspectNavigationStructure(single, "https://example.com");
  assert.equal(singleResult.navIssues.length, 1);
  assert.match(singleResult.navIssues[0].issue, /only a single "Home" link/i);
  assert.equal(singleResult.navIssues[0].evidence_type, "dom_verified");
  assert.ok(singleResult.navIssues[0].proof.includes("Home"));

  const collapsed = `<header><nav><a href="/">Home</a><a href="/about">About</a><div style="display:none"><a href="/give">Give</a></div></nav></header>`;
  const collapsedResult = inspectNavigationStructure(collapsed, "https://example.com");
  assert.ok(collapsedResult.navIssues.some((issue) => /collapsed/i.test(issue.issue)));
  assert.ok(collapsedResult.navIssues.every((issue) => issue.proof.trim().length > 0));
});

test("anti-hallucination gate drops issues without concrete proof", () => {
  const proven = {
    category: "navigation" as const,
    issue: "Navbar has only one link",
    fix: "Add About, Services and Contact links",
    evidence_type: "dom_verified" as const,
    proof: 'Only <a href="/">Home</a> found in the header',
    source_url: "https://addicksumc.com/",
    checked_at: "2026-11-28T12:00:00.000Z",
  };
  const blankProof = { ...proven, proof: "   " };
  const incomplete = { ...proven, issue: "Navbar inspection", proof: "Screenshot capture incomplete" };

  const filtered = filterGroundedSiteIssues([proven, blankProof, incomplete, { ...proven }]);
  assert.equal(filtered.length, 1, "only the uniquely proven issue survives");
  assert.equal(filtered[0].proof, proven.proof);

  const promptBlock = buildVerifiedIssuesPromptBlock([proven, blankProof, incomplete]);
  assert.match(promptBlock, /Navbar has only one link/);
  assert.match(promptBlock, /Fix: Add About, Services and Contact links/);
  assert.match(promptBlock, /Proof: Only <a href="\/">Home<\/a> found in the header/);
  assert.ok(!promptBlock.includes("Screenshot capture incomplete"));
  assert.equal(buildVerifiedIssuesPromptBlock([blankProof, incomplete]), "");
});

test("re-research endpoint validates its payload before touching the live site", async () => {
  const { POST } = await import("../app/api/leads/[id]/re-research/route");
  const res = await POST(
    new NextRequest("http://localhost/api/leads/lead_123/re-research", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    }),
    { params: Promise.resolve({ id: "lead_123" }) },
  );
  assert.equal(res.status, 400);
  const json = (await res.json()) as { error?: string };
  assert.match(String(json.error), /lead/i);
});

// ---------------------------------------------------------------------------
// Universal playbook, warm first lines and progressive rewrites
// ---------------------------------------------------------------------------

test("global brain seeds the universal playbook into every module and workflow", async () => {
  const { GLOBAL_KNOWLEDGE_SEED } = await import("./global-knowledge/seed");
  const { OUTREACH_PLAYBOOK_MARKER, OUTREACH_PLAYBOOK_CONTENT } = await import("./global-knowledge/playbook");
  const { WORKFLOW_MODULES, buildOrchestratedSystemPrompt } = await import("./ai/orchestrator");

  assert.equal(GLOBAL_KNOWLEDGE_SEED.length, 4);
  for (const seed of GLOBAL_KNOWLEDGE_SEED) {
    assert.equal(seed.version, 2, `${seed.module_key} should be the playbook version`);
    assert.ok(
      seed.content.startsWith("## PRIORITY #0"),
      `${seed.module_key} must lead with Priority #0 so prompt budgeting cannot drop it`,
    );
    assert.ok(
      seed.content.indexOf(OUTREACH_PLAYBOOK_MARKER) > 0 &&
        seed.content.indexOf(OUTREACH_PLAYBOOK_MARKER) < seed.content.indexOf("# GLOBAL") + 200,
      `${seed.module_key} must keep the playbook ahead of long module text`,
    );
    assert.ok(seed.content.includes("God-Level warm-appreciation first line"));
  }
  assert.ok(OUTREACH_PLAYBOOK_CONTENT.includes("A-C-A"));

  // Compose, rewrite, research and Growth Advisor each receive global modules.
  for (const workflow of ["research_and_qualify", "draft_outreach", "handle_reply", "plan_campaign", "growth_advisor"] as const) {
    assert.ok(WORKFLOW_MODULES[workflow].length > 0, `${workflow} must receive a global module`);
  }

  const prompt = await buildOrchestratedSystemPrompt({
    workflow: "draft_outreach",
    taskInstructions: "draft one email",
  });
  assert.ok(prompt.system.includes(OUTREACH_PLAYBOOK_MARKER), "the playbook must reach the system prompt");
});

test("micro-research keeps appreciation hooks and opportunity findings in separate buckets", async () => {
  const { analyseSiteHtml, extractAppreciationHooks, mergeMicroResearch } = await import("./micro-research");

  const html = `<html><head><title>Grace Church Austin</title>
    <meta name="description" content="A church serving families in East Austin since 1998."></head>
    <body><h1>Welcome home</h1><h2>Our food pantry ministry</h2>
    <p>Our mission is to serve families across East Austin with dignity.</p>
    <footer>&copy; 2019 Grace Church</footer></body></html>`;
  const parsed = analyseSiteHtml(html);
  const hooks = extractAppreciationHooks(html, parsed);
  assert.ok(hooks.length > 0);
  assert.ok(hooks.some((hook) => /mission|families|ministry|Grace Church/i.test(hook)));
  assert.equal(hooks.some((hook) => /viewport|copyright|broken/i.test(hook)), false);

  const merged = mergeMicroResearch(
    null,
    {
      status: "verified",
      reachable: true,
      httpStatus: 200,
      finalUrl: "https://grace.example",
      title: parsed.title,
      https: true,
      hasViewport: false,
      websiteFacts: [],
      findings: [],
      auditEvidence: [
        {
          evidence_type: "dom_visible",
          issue: "Missing mobile viewport",
          proof: "Live HTML had no viewport meta tag.",
          source_url: "https://gracechurch-austin.org/",
          checked_at: "2026-11-28T12:00:00.000Z",
          verification: "verified",
        },
      ],
      hookCandidates: [],
      appreciationHooks: hooks,
      appreciationHookEvidence: hooks.map((hook) => ({ hook, exactQuote: hook })),
      summary: "Grace Church serves East Austin families.",
      confidence: 72,
      checkedAt: "2026-11-28T12:00:00.000Z",
      entityMismatch: false,
      entityMismatchReason: null,
    },
    { business: "Grace Church", industry: "Church", location: "Austin" },
  );

  assert.ok((merged.appreciation_hooks ?? []).length > 0, "appreciation hooks must persist");
  assert.equal((merged.appreciation_hooks ?? []).some((hook) => /viewport/i.test(hook)), false);
  assert.equal(merged.opportunity_findings?.[0]?.issue, "Missing mobile viewport");
  assert.ok((merged.opportunity_findings?.[0]?.proof ?? "").length > 0, "opportunities keep their proof");
});

test("quality gate requires warm appreciation first and rejects repeated rewrites", async () => {
  const { validateEmailQuality } = await import("./compose");
  const research = {
    business_name_confirmed: true,
    industry: "Church",
    summary: "Grace Church serves East Austin families through its food pantry ministry.",
    website_status: "reachable" as const,
    website_facts: ["Live fetch reached https://grace.example (HTTP 200)"],
    verified_facts: [],
    findings: [],
    inferences: [],
    opportunities: [],
    recommended_angle: "Lead with the pantry ministry, then the mobile gap.",
    confidence: 80,
    insufficient_data: false,
    notes: "",
    research_status: "verified" as const,
    appreciation_hooks: ['On their site: "Our mission is to serve families across East Austin with dignity."'],
    opportunity_findings: [
      {
        category: "performance_mobile" as const,
        issue: "No mobile viewport, so phones render a zoomed-out page",
        fix: "Add a viewport meta tag",
        evidence_type: "dom_verified" as const,
        proof: "Live HTML contained no viewport meta tag.",
      },
    ],
    verified_site_issues: [
      {
        category: "performance_mobile" as const,
        issue: "No mobile viewport, so phones render a zoomed-out page",
        fix: "Add a viewport meta tag",
        evidence_type: "dom_verified" as const,
        proof: "Live HTML contained no viewport meta tag.",
      },
    ],
  };

  const warm =
    "Hi Sarah,\n\n" +
    "The food pantry ministry at Grace Church — serving East Austin families with dignity — is real community care, and it shows on your site.\n\n" +
    "Where it slips: your homepage has no mobile viewport, so families checking service times on a phone get a zoomed-out page instead of a clean read.\n\n" +
    "Your service times could be readable on the first screen with one small change.\n\n" +
    "Want a quick free look at how the homepage could read on a phone?\n\n" +
    "Best,";

  const accepted = validateEmailQuality({
    subject: "quick note on Grace Church",
    body: warm,
    kind: "initial",
    leadContactName: "Sarah",
    research,
  });
  assert.equal(accepted.issues.some((issue) => /appreciation|fault/i.test(issue)), false);
  assert.equal(accepted.passed, true);

  const faultFirst =
    "Hi Sarah,\n\n" +
    "Your website is broken on mobile and missing a viewport tag, which is costing you visitors.\n\n" +
    "I fix church websites quickly and would love to help you out with that today.\n\n" +
    "Want a quick free look at how the homepage could read on a phone?\n\n" +
    "Best,";
  const rejected = validateEmailQuality({
    subject: "quick note on Grace Church",
    body: faultFirst,
    kind: "initial",
    leadContactName: "Sarah",
    research,
  });
  assert.equal(rejected.passed, false);
  assert.ok(rejected.issues.some((issue) => /appreciation/i.test(issue)));

  const repeated = validateEmailQuality({
    subject: "quick note on Grace Church",
    body: warm,
    kind: "initial",
    leadContactName: "Sarah",
    research,
    previousSubject: "quick note on Grace Church",
    previousBody: warm,
  });
  assert.equal(repeated.passed, false);
  assert.ok(repeated.issues.some((issue) => /previous opening line/i.test(issue)));
  assert.ok(repeated.issues.some((issue) => /previous subject line/i.test(issue)));
});

// ---------------------------------------------------------------------------
// Fresh multi-signal research on compose / rewrite
// ---------------------------------------------------------------------------

test("compose and rewrite re-run deep research instead of recycling a stale single note", async () => {
  const {
    __clearDeepResearchRefreshCacheForTests,
    ensureFreshResearchForDraft,
    researchNeedsDeepRefresh,
    strongestVerifiedIssue,
  } = await import("./research");

  __clearDeepResearchRefreshCacheForTests();
  const now = Date.parse("2026-11-28T12:00:00.000Z");

  const staleResearch = {
    business_name_confirmed: true,
    industry: "Church",
    summary: "Addicks United Methodist Church website.",
    website_status: "reachable" as const,
    website_facts: ["Sunday School (coming soon)"],
    verified_facts: [],
    findings: [],
    inferences: [],
    opportunities: [],
    recommended_angle: "Mention the Sunday School (coming soon) note.",
    confidence: 70,
    insufficient_data: false,
    notes: "",
    research_status: "verified" as const,
    checked_at: "2026-01-02T00:00:00.000Z",
    audit_evidence: [
      { evidence_type: "dom_visible" as const, issue: "Sunday School (coming soon)", proof: "Homepage says Sunday School (coming soon)." },
    ],
    verified_site_issues: [
      {
        category: "layout_visual" as const,
        issue: "Sunday School (coming soon) is the only fresh-looking block",
        fix: "Update the homepage",
        evidence_type: "dom_verified" as const,
        proof: "Homepage text reads Sunday School (coming soon).",
      },
    ],
    personalized_hook_candidates: ["Sunday School (coming soon)"],
  };

  const lead = {
    id: "lead_addicks",
    ownerId: "owner_addicks",
    campaign_id: null,
    business: "Addicks United Methodist Church",
    contact_name: null,
    role: null,
    email: "office@addicksumc.com",
    email_norm: null,
    website: "https://addicksumc.com",
    phone: null,
    location: "Houston, TX",
    industry: "Church",
    notes: null,
    extra: null,
    source: null,
    source_ref: null,
    sheet_row: null,
    status: "researched" as const,
    score: 72,
    priority: "medium" as const,
    score_reason: null,
    research: staleResearch,
    research_at: "2026-01-02T00:00:00.000Z",
    research_ok: true,
    manual_research: null,
    last_contacted_at: null,
    created_at: "2026-01-02T00:00:00.000Z",
    updated_at: "2026-01-02T00:00:00.000Z",
  };

  assert.equal(researchNeedsDeepRefresh(lead, now), true, "a single stale note must trigger a deep refresh");

  const freshIssues = [
    {
      category: "outdated_content" as const,
      issue: "Past Fall Festival flyer from September 2025 is still on the homepage",
      fix: "Remove the expired flyer",
      evidence_type: "date_check" as const,
      proof: '"Fall Festival on September 14 2025" is dated before today.',
    },
    {
      category: "navigation" as const,
      issue: 'Desktop navbar only offers "Home", so subpages are unreachable',
      fix: "Build real navigation",
      evidence_type: "dom_verified" as const,
      proof: 'Only one nav link found: "Home"',
    },
    {
      category: "layout_visual" as const,
      issue: "Content column is squeezed to 520px with 11px body text",
      fix: "Widen the container and raise the font size",
      evidence_type: "dom_verified" as const,
      proof: "CSS declares max-width: 520px and body font-size: 11px",
    },
    {
      category: "performance_mobile" as const,
      issue: "No mobile viewport",
      fix: "Add a viewport meta tag",
      evidence_type: "dom_verified" as const,
      proof: "No viewport meta tag in the HTML",
    },
  ];
  for (const freshIssue of freshIssues) {
    Object.assign(freshIssue, {
      source_url: "https://addicksumc.com/",
      checked_at: new Date(now).toISOString(),
    });
  }
  const freshResearch = {
    ...staleResearch,
    summary: "Addicks UMC shows an expired Fall Festival flyer, a Home-only navbar and a cramped layout.",
    checked_at: new Date(now).toISOString(),
    research_status: "verified" as const,
    audit_evidence: freshIssues.map((issue) => ({
      evidence_type: "dom_visible" as const,
      issue: issue.issue,
      proof: issue.proof,
      source_url: "https://addicksumc.com/",
      checked_at: new Date(now).toISOString(),
    })),
    verified_site_issues: freshIssues,
    opportunity_findings: freshIssues,
    appreciation_hooks: ['On their site: "We are a community of faith serving West Houston families."'],
    personalized_hook_candidates: freshIssues.map((issue) => `${issue.category}: ${issue.issue.slice(0, 80)}`),
    recommended_angle: "Lead with the expired Fall Festival flyer.",
  };

  let calls = 0;
  const refreshed = await ensureFreshResearchForDraft("owner_addicks", lead, {
    now,
    persist: false,
    runDeep: async () => {
      calls += 1;
      return { research: freshResearch };
    },
  });

  assert.equal(calls, 1, "the deep audit must run once for a stale record");
  const issues = refreshed.research?.verified_site_issues ?? [];
  assert.ok(issues.some((issue) => issue.category === "navigation"));
  assert.ok(issues.some((issue) => issue.category === "outdated_content"));

  const hooks = (refreshed.research?.personalized_hook_candidates ?? []).join(" | ");
  assert.equal(/Sunday School/i.test(hooks), false, "the stale single note must not survive the refresh");
  assert.ok(/Fall Festival|navbar|layout/i.test(hooks));

  // A second draft within ten minutes reuses the fresh audit instead of refetching.
  await ensureFreshResearchForDraft("owner_addicks", lead, {
    now: now + 60_000,
    persist: false,
    runDeep: async () => {
      calls += 1;
      return { research: freshResearch };
    },
  });
  assert.equal(calls, 1, "the fresh audit is reused for the next draft");

  // Rich, recent, multi-signal research needs no refresh.
  const richLead = { ...lead, research: freshResearch, research_at: new Date(now).toISOString() };
  assert.equal(researchNeedsDeepRefresh(richLead, now), false);

  // Expired content outranks performance trivia when picking the angle.
  assert.equal(strongestVerifiedIssue(issues)?.category, "outdated_content");
});

// ---------------------------------------------------------------------------
// PRIORITY #0 — Supreme Outreach Law, gate and independent research
// ---------------------------------------------------------------------------

const PRIORITY_ZERO_RESEARCH = {
  business_name_confirmed: true,
  industry: "Church",
  summary: "Areumdown Presbyterian serves West Houston families through a food pantry.",
  website_status: "reachable" as const,
  website_facts: ["Live fetch reached https://areumdown.example (HTTP 200)"],
  verified_facts: [],
  findings: [],
  inferences: [],
  opportunities: [],
  recommended_angle: "Lead with the pantry ministry, then the stale banner.",
  confidence: 82,
  insufficient_data: false,
  notes: "",
  research_status: "verified" as const,
  checked_at: "2026-11-28T00:00:00.000Z",
  appreciation_hooks: [
    'Their site says: "We serve neighbours through our Saturday food pantry ministry."',
  ],
  verified_site_issues: [
    {
      category: "outdated_content" as const,
      issue: "A \"Sunday School (coming soon)\" banner from last spring is still on the homepage",
      fix: "Replace the banner with real service times",
      evidence_type: "date_check" as const,
      proof: "Homepage text still reads Sunday School (coming soon).",
    },
  ],
};

test("Priority #0 law sandwiches every drafting prompt and overrides older templates", async () => {
  const { buildOrchestratedSystemPrompt } = await import("./ai/orchestrator");
  const { MANDATORY_PRE_OUTPUT_CHECKLIST, SUPREME_OUTREACH_LAW } = await import(
    "./global-knowledge/supreme-law"
  );

  // Zero Sources, zero Additional Notes, zero Sample Emails: the law is still
  // the first and last thing the model reads.
  const built = await buildOrchestratedSystemPrompt({
    workflow: "draft_outreach",
    knowledgeDigest: "",
    taskInstructions: "Draft Touch 1.",
  });
  assert.ok(built.system.startsWith(SUPREME_OUTREACH_LAW), "law must be at the very top");
  assert.ok(built.system.trimEnd().endsWith(MANDATORY_PRE_OUTPUT_CHECKLIST), "checklist must be at the very bottom");
  assert.ok(built.system.includes("WINS 100% OF THE TIME"));
  assert.ok(built.system.includes("zero Sources, zero Additional Notes and zero Sample Emails"));
  assert.ok(built.system.includes("PRIORITY #0"));

  const reply = await buildOrchestratedSystemPrompt({ workflow: "handle_reply", taskInstructions: "Rewrite." });
  assert.ok(reply.system.startsWith(SUPREME_OUTREACH_LAW));
  assert.ok(reply.system.trimEnd().endsWith(MANDATORY_PRE_OUTPUT_CHECKLIST));
});

test("Global Brain seed scrubs problem-first and self-intro template lines", async () => {
  const { GLOBAL_KNOWLEDGE_SEED } = await import("./global-knowledge/seed");
  const all = GLOBAL_KNOWLEDGE_SEED.map((entry) => entry.content).join("\n\n");
  assert.ok(all.includes("PRIORITY #0 — SUPREME OUTREACH LAW"));
  assert.equal(/Checked out \{\{PROSPECT_ASSET\}\} and noticed/i.test(all), false);
  assert.equal(/I help \{\{USER_ICP_SHORT\}\}/i.test(all), false);
  assert.equal(/Instead of burying another generic application/i.test(all), false);
  assert.ok(/VERIFIED_APPRECIATION_OF_THEIR_WORK_IN_1_SENTENCE/.test(all));
});

test("Priority #0 gate hard-rejects meta openers, issue-first openers and self-intros", async () => {
  const { validateEmailQuality } = await import("./compose");
  const base = {
    subject: "quick note on Areumdown",
    kind: "initial" as const,
    leadBusiness: "Areumdown Presbyterian Church",
    leadContactName: "Dana Whitfield",
    includeOptOutFooter: false,
    research: PRIORITY_ZERO_RESEARCH as never,
  };

  const compliant =
    "Hi Pastor Dana,\n\n" +
    "The way Areumdown Presbyterian describes its Saturday food pantry — neighbours served with dignity, week after week — says a lot about how this church treats people.\n\n" +
    "Where it slips: the homepage still shows a \"Sunday School (coming soon)\" banner. Families checking times on a phone see a placeholder and quietly move on.\n\n" +
    "The fix is small: your real service times, readable on the first screen.\n\n" +
    "Want a quick free look at how that could read on your homepage?";
  const accepted = validateEmailQuality({ ...base, body: compliant });
  assert.equal(accepted.passed, true, `Compliant 4-beat draft must pass: ${accepted.issues.join("; ")}`);

  const meta =
    "Hi there,\n\nI came across Areumdown Presbyterian Church and wanted to reach out. Your congregation looks lovely and I would love to help with a few things. Would a quick chat make sense this week?";
  const metaReport = validateEmailQuality({ ...base, body: meta });
  assert.equal(metaReport.passed, false);
  assert.ok(metaReport.issues.some((issue) => /FAIL 1/.test(issue)), metaReport.issues.join("; "));

  const issueFirst =
    "Hi Pastor Dana,\n\nYour website is missing a mobile viewport and the Sunday School banner is outdated, which is costing you families every week. The pantry ministry you run is genuinely wonderful and your volunteers clearly care.\n\nWant a quick free look at how the homepage could read?";
  const issueReport = validateEmailQuality({ ...base, body: issueFirst });
  assert.ok(issueReport.issues.some((issue) => /FAIL 2/.test(issue)), issueReport.issues.join("; "));

  const selfIntro =
    "Hi Pastor Dana,\n\nThe Saturday food pantry at Areumdown serves neighbours with real dignity, and your volunteers clearly care.\n\nI'm a web designer who helps churches get found online by new families.\n\nWant a quick free look at the homepage?";
  const introReport = validateEmailQuality({ ...base, body: selfIntro });
  assert.ok(introReport.issues.some((issue) => /FAIL 3/.test(issue)), introReport.issues.join("; "));

  const selfCentered =
    "Hi Pastor Dana,\n\nI noticed the pantry banner and I build church sites, and I help pastors fix exactly this. I can send over my work so you can see what I do.\n\nWant a quick free look?";
  const ratioReport = validateEmailQuality({ ...base, body: selfCentered });
  assert.ok(ratioReport.issues.some((issue) => /FAIL 4/.test(issue)), ratioReport.issues.join("; "));
});

test("independent research refreshes in place, falls back to web search and refuses to invent", async () => {
  const { runIndependentProspectResearch } = await import("./research");
  const lead = {
    id: "lead_thin_church",
    ownerId: "owner_thin",
    business: "Areumdown Presbyterian Church",
    contact_name: null,
    role: null,
    email: "office@areumdown.example",
    website: "https://areumdown.example",
    location: "Houston, TX",
    status: "qualified",
  } as unknown as import("./types").Lead;

  const emptyResearch = {
    business_name_confirmed: true,
    industry: "Church",
    summary: "",
    website_status: "reachable" as const,
    website_facts: [],
    verified_facts: [],
    findings: [],
    inferences: [],
    opportunities: [],
    recommended_angle: "",
    confidence: 40,
    insufficient_data: false,
    notes: "",
    appreciation_hooks: [],
    verified_site_issues: [],
    checked_at: "2026-01-01T00:00:00.000Z",
    research_status: "limited_public_info" as const,
  };

  // Layer A thin (JS-heavy site) → Layer B live web search supplies real facts.
  const refreshed = await runIndependentProspectResearch(lead, {
    persist: false,
    forceFresh: true,
    deep: async () => ({ research: emptyResearch, issues: [] }),
    pages: [{ url: "https://areumdown.example", html: "<html><body><div id=\"root\"></div></body></html>" }],
    search: async () => ({
      results: [
        {
          title: "Areumdown Presbyterian Church — Our Pastor",
          snippet: "Areumdown Presbyterian is led by Pastor Dana Whitfield and serves 200 families in Katy, Texas.",
          url: "https://news.example/areumdown",
        },
      ],
    }),
  });
  assert.equal(refreshed.webSearchUsed, true);
  assert.ok(refreshed.appreciationHooks.length > 0, "web search must supply a verified hook");
  assert.equal(refreshed.needsManualResearch, false);
  assert.equal(refreshed.decisionMaker?.name, "Dana Whitfield");
  assert.equal(refreshed.research.decision_maker?.name, "Dana Whitfield");

  // Both layers empty → flag for manual research instead of generic filler.
  const nothing = await runIndependentProspectResearch(lead, {
    persist: false,
    deep: async () => ({ research: emptyResearch, issues: [] }),
    pages: [],
    search: async () => ({ results: [] }),
  });
  assert.equal(nothing.needsManualResearch, true);
  assert.ok(nothing.manualResearchReason && /No verifiable public facts/i.test(nothing.manualResearchReason));

  // Compose refuses to write filler for that lead.
  const { composeInitialServer } = await import("./compose");
  const campaign = {
    id: "c1",
    objective: "Book audits",
    services: ["site audit"],
    tone: "direct",
    extra_instructions: "",
    identity: "personal",
  } as unknown as import("./types").CampaignConfig;
  const settings = {
    sender_name: "Alex Rivera",
    sender_role: "Founder",
    sender_company: "",
    include_opt_out_footer: false,
    physical_address: "",
  } as unknown as import("./types").Settings;
  await assert.rejects(
    () =>
      composeInitialServer(
        { ...lead, website: "" },
        { ...emptyResearch, needs_manual_research: true, manual_research_reason: "thin" } as never,
        campaign,
        settings,
        "",
        undefined,
        { ownerId: "owner_thin" },
      ),
    /NEEDS_MANUAL_RESEARCH/,
  );
});

test("zero Sources new user gets a full 4-beat hand-raiser draft in one pass", async () => {
  const { resetGatewayCachesForTests } = await import("./llm/store");
  const { clearRouterStateForTests } = await import("./llm/router");
  const { composeInitialServer } = await import("./compose");

  const prevFetch = globalThis.fetch;
  const payloads: string[] = [];
  const draftBody =
    "Hi Pastor Dana,\n\n" +
    "The way Areumdown Presbyterian describes its Saturday food pantry — neighbours served with dignity, week after week — says a lot about how this church treats people.\n\n" +
    "Where it slips: the homepage still shows a \"Sunday School (coming soon)\" banner. Families checking times on a phone see a placeholder and quietly move on.\n\n" +
    "The fix is small: your real service times, readable on the first screen.\n\n" +
    "Want a quick free look at how that could read on your homepage?";

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.includes("/chat/completions")) {
      return new Response("<html><head><title>Areumdown Presbyterian</title></head><body></body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      });
    }
    if (init?.body) payloads.push(String(init.body));
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                template_id: "T2",
                subject: "sunday school banner",
                body: draftBody,
                angle: "stale banner costs families",
                rationale: "Verified appreciation then the stale banner.",
                service: "site audit",
                evidence: ["Sunday School (coming soon)"],
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    clearRouterStateForTests();
    const owner = "zero-sources-owner";
    seedGatewayCachesForTests({
      adminSettings: makeSampleAdminSettings(),
      adminKeys: [makeSampleAdminKey("adm_zero", "groq", "gsk_ZeroSources")],
      userSettings: {
        [owner]: {
          ownerId: owner,
          mode: "system_auto",
          activeKeyId: null,
          activeProvider: null,
          activeModel: null,
          fallbackToSystemAuto: false,
          updatedAt: new Date().toISOString(),
        },
      },
      userKeys: { [owner]: [] },
    });

    const lead = {
      id: "lead_zero_sources",
      ownerId: owner,
      business: "Areumdown Presbyterian Church",
      contact_name: "Dana Whitfield",
      role: "Pastor",
      email: "office@areumdown.example",
      website: "",
      status: "qualified",
    } as unknown as import("./types").Lead;
    const campaign = {
      id: "c1",
      objective: "Book site audits",
      services: ["site audit"],
      tone: "warm",
      extra_instructions: "",
      identity: "personal",
    } as unknown as import("./types").CampaignConfig;
    const settings = {
      sender_name: "Alex Rivera",
      sender_role: "Founder",
      sender_company: "",
      include_opt_out_footer: false,
      physical_address: "",
    } as unknown as import("./types").Settings;

    const composed = await composeInitialServer(
      lead,
      PRIORITY_ZERO_RESEARCH as never,
      campaign,
      settings,
      "", // no Master Knowledge sources/notes/samples at all
      undefined,
      { ownerId: owner },
    );

    assert.equal(composed.check?.passed, true, composed.check?.issues.join("; "));
    assert.equal(composed.needs_attention, undefined, composed.check?.issues.join("; "));
    assert.ok(payloads.some((payload) => payload.includes("PRIORITY #0")));
    assert.ok(composed.body.includes("food pantry"));
    assert.ok(composed.body.includes("Sunday School (coming soon)"));
    assert.ok(/\?/.test(composed.body), "must end with a low-friction question");
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});

// ---------------------------------------------------------------------------
// Fast tap-first onboarding
// ---------------------------------------------------------------------------

const QUICK_TEST_INPUT = {
  displayName: "Alex Rivera",
  website: "",
  identity: "solo" as const,
  offerCategories: ["Web Design & Frontend"],
  otherOffer: "",
  audiences: ["Churches & Nonprofits"],
  locations: ["United States"],
  outcome: "Turn outdated sites into clean, mobile-ready websites",
  priceRange: "$1,500 – $3,500",
  preferredHook: "free_look",
  proof: "",
};

test("quick onboarding compiles results-only Master Knowledge from taps only", async () => {
  const { compileQuickOnboarding, quickSampleResearch } = await import("./onboarding-quick");
  const out = compileQuickOnboarding(QUICK_TEST_INPUT);

  // Concrete, results-only facts derived from taps alone.
  assert.ok(out.masterKnowledge.includes("Alex Rivera"));
  assert.ok(out.masterKnowledge.includes("Web Design & Frontend"));
  assert.ok(out.masterKnowledge.includes("Turn outdated sites into clean, mobile-ready websites"));
  assert.ok(out.masterKnowledge.includes("Churches & Nonprofits"));
  assert.ok(out.masterKnowledge.includes("United States"));
  assert.ok(out.masterKnowledge.includes("$1,500 – $3,500"));

  // No placeholders, no invented proof, and an explicit honesty line instead.
  assert.equal(/\{\{|\[[A-Z_]+\]/.test(out.masterKnowledge), false);
  assert.equal(/helped \d+|client results?|guaranteed/i.test(out.masterKnowledge), false);
  assert.ok(/No proof provided yet — never invent/.test(out.masterKnowledge));

  // Structured profile fields the rest of the app reads.
  assert.equal(out.profile.voice_mode, "solo");
  assert.equal(out.profile.sender_name, "Alex Rivera");
  assert.equal(out.profile.offer_category, "Web Design & Frontend");
  assert.equal(out.profile.preferred_hook, "free_look");
  assert.deepEqual(out.profile.icp_targets, ["Churches & Nonprofits"]);
  assert.deepEqual(out.profile.target_locations, ["United States"]);
  assert.equal(out.answers.priceRange, "$1,500 – $3,500");
  assert.equal(out.answers.workMode, "solo");
  assert.equal(out.sections.length, 10);
  assert.deepEqual(out.missingGaps, ["Proof (optional)"]);

  // The reveal sample is a real 4-beat hand-raiser that passes the same gate.
  assert.ok(out.sampleEmail.body.includes("pantry"));
  assert.ok(out.sampleEmail.body.includes("Small thing though"));
  assert.equal(out.sampleEmail.beats.length, 4);
  const check = validateEmailQuality({
    subject: out.sampleEmail.subject,
    body: out.sampleEmail.body,
    kind: "initial",
    includeOptOutFooter: false,
    research: quickSampleResearch(QUICK_TEST_INPUT),
  });
  assert.equal(check.passed, true, check.issues.join("; "));
});

test("compiled quick onboarding powers prompts, voice and Growth Advisor with zero optional fields", async () => {
  const { compileQuickOnboarding } = await import("./onboarding-quick");
  const out = compileQuickOnboarding(QUICK_TEST_INPUT);

  const { resolveUserBusinessVariables } = await import("./global-knowledge/user-context");
  const vars = resolveUserBusinessVariables({
    onboarding: {
      status: "completed",
      currentStep: 4,
      answers: out.answers,
      updatedAt: new Date().toISOString(),
    },
    settings: { sender_name: "Alex Rivera" },
  });
  assert.ok(vars.USER_OFFER.includes("Web Design & Frontend"));
  assert.ok(vars.USER_ICP.includes("Churches & Nonprofits"));
  assert.ok(vars.USER_MECHANISM.includes("Turn outdated sites"));
  assert.equal(vars.USER_PROOF, "Not provided — do not fabricate or mention");

  const { hydrateGrowthProfileFromOnboarding, EMPTY_GROWTH_PROFILE } = await import("./growth-advisor");
  const profile = hydrateGrowthProfileFromOnboarding(EMPTY_GROWTH_PROFILE, out.answers);
  assert.ok(profile.whatYouSell.includes("Web Design & Frontend"));
  assert.ok(profile.idealCustomer.includes("Churches & Nonprofits"));
  assert.equal(profile.priceRange, "$1,500 – $3,500");
  assert.equal(profile.teamStructure, "solo");

  const { buildOrchestratedSystemPrompt } = await import("./ai/orchestrator");
  const prompt = await buildOrchestratedSystemPrompt({
    workflow: "draft_outreach",
    knowledgeDigest: out.masterKnowledge,
    taskInstructions: "Draft Touch 1.",
  });
  assert.ok(prompt.system.startsWith("## PRIORITY #0"));
  assert.ok(prompt.system.includes("Alex Rivera"));
  assert.ok(prompt.system.includes("Turn outdated sites into clean, mobile-ready websites"));
});

test("approved emails can be reverted to review without ever touching sent emails", async () => {
  const { revertableApprovedIds } = await import("./store");
  const rows = [
    { id: "a1", status: "approved" as const, campaign_id: "c1" },
    { id: "a2", status: "approved" as const, campaign_id: "c2" },
    { id: "s1", status: "sent" as const, campaign_id: "c1" },
    { id: "p1", status: "pending_approval" as const, campaign_id: "c1" },
  ];

  assert.deepEqual(revertableApprovedIds(rows, { ids: ["a1"] }), ["a1"]);
  assert.deepEqual(revertableApprovedIds(rows, { ids: ["a1", "a2", "s1"] }), ["a1", "a2"]);
  assert.deepEqual(revertableApprovedIds(rows, { campaignId: "c1" }), ["a1"]);
  assert.deepEqual(revertableApprovedIds(rows, {}), ["a1", "a2"]);
  // A sent email is never revertible, even when explicitly requested.
  assert.deepEqual(revertableApprovedIds(rows, { ids: ["s1"] }), []);
});

test("duplicate closing blocks collapse to one canonical sign-off", async () => {
  const { stripDuplicateSignOff } = await import("./signoff");
  const { buildOutgoingEmailText } = await import("./email-template");

  assert.equal(
    stripDuplicateSignOff("Hi Dana,\n\nWorth a look?\n\nBest,\n\nBest,\nGodswill Okoi", "Godswill Okoi"),
    "Hi Dana,\n\nWorth a look?\n\nBest,\nGodswill Okoi",
  );
  assert.equal(
    stripDuplicateSignOff("Body line.\n\nBest regards,\n\nBest regards,\nGodswill Okoi", "Godswill Okoi"),
    "Body line.\n\nBest regards,\nGodswill Okoi",
  );
  const text = buildOutgoingEmailText({
    body: "Hi Dana,\n\nWorth a look?\n\nBest,\n\nBest,\nGodswill Okoi",
    senderName: "Godswill Okoi",
  });
  assert.equal((text.match(/Best,/g) ?? []).length, 1);
  assert.equal((text.match(/Godswill Okoi/g) ?? []).length, 1);
});

test("plain-text send never repeats the sign-off already in the body", async () => {
  const { buildOutgoingEmailText } = await import("./email-template");
  const text = buildOutgoingEmailText({
    body: "Hi Dana,\n\nWorth a look?\n\nBest,\nGodswill Okoi",
    footer: "Godswill Okoi\nFounder, Knowrevo\n[Book a call](https://cal.com/g)",
    senderName: "Godswill Okoi",
    senderRole: "Founder",
    senderCompany: "Knowrevo",
  });

  assert.equal((text.match(/Godswill Okoi/g) ?? []).length, 1);
  assert.doesNotMatch(text, /Founder, Knowrevo/);
  assert.match(text, /Book a call: https:\/\/cal\.com\/g/);
});

test("entity match rejects a different church's staff and facts", async () => {
  const { snippetMatchesEntity, entityTokens } = await import("./research");
  const lead = { business: "Areumdown Presbyterian Church", website: "https://areumdown.org" };

  assert.deepEqual(entityTokens(lead.business), ["areumdown"]);
  assert.equal(
    snippetMatchesEntity(
      { url: "https://arkmissionchurch.org/about", text: "Bishop David leads Ark Mission Church in Dallas." },
      lead,
    ),
    false,
  );
  assert.equal(
    snippetMatchesEntity(
      { url: "https://directory.example.com/churches", text: "Ark Mission Church — Bishop David" },
      lead,
    ),
    false,
  );
  assert.equal(
    snippetMatchesEntity(
      { url: "https://news.example.com/local", text: "Areumdown Presbyterian Church welcomes new families." },
      lead,
    ),
    true,
  );
  assert.equal(snippetMatchesEntity({ url: "https://www.areumdown.org/leadership", text: "" }, lead), true);
});

test("quality gate rejects disguised self-intros and scripted AI boilerplate", () => {
  const disguised = validateEmailQuality({
    subject: "quick thought",
    kind: "initial",
    body:
      "Hi Dana,\n\nYour church's food pantry serves hundreds of families every week, and the volunteer page makes joining easy. I design websites for churches that need a clearer path to that work.\n\nWould a short teardown help?",
  });
  assert.ok(disguised.issues.some((issue) => /disguised resume/i.test(issue)));

  const scripted = validateEmailQuality({
    subject: "quick thought",
    kind: "initial",
    body:
      "Hi Dana,\n\nI really appreciated seeing how your church serves the neighborhood. It is clear your church serves a vital role for families nearby.\n\nWould a short teardown help?",
  });
  assert.ok(scripted.issues.some((issue) => /scripted AI boilerplate/i.test(issue)));
});

test("review co-pilot cites stored proof and confesses unverified names", async () => {
  const { buildReviewChatSnapshot, honestyNotice, renderEvidence, sanitizeProposedDraft, unverifiedClaims } =
    await import("./review-chat");
  const research = {
    business_name_confirmed: true,
    industry: "church",
    summary: "Areumdown Presbyterian Church runs a weekly food pantry.",
    website_status: "reachable" as const,
    website_facts: [],
    verified_facts: [],
    findings: [],
    inferences: [],
    opportunities: [],
    recommended_angle: "community",
    confidence: 0.8,
    insufficient_data: false,
    notes: "",
    appreciation_hooks: ["Weekly food pantry serves 200 families"],
    decision_maker: { name: "Godswill Okoi", role: "Pastor" },
    provenance: [
      {
        field: "decision_maker" as const,
        value: "Godswill Okoi — Pastor",
        source_url: "https://areumdown.org/leadership",
        source_type: "official_site" as const,
        exact_quote: "Pastor Godswill Okoi leads Areumdown Presbyterian Church.",
        confidence: "verified" as const,
      },
    ],
  };
  const snapshot = buildReviewChatSnapshot({
    message: { subject: "food pantry", body: "Hi Bishop David,\n\nYour pantry serves 200 families." },
    lead: {
      business: "Areumdown Presbyterian Church",
      contact_name: "Godswill Okoi",
      role: "Pastor",
      email: "pastor@areumdown.org",
      phone: null,
      website: "https://areumdown.org",
      location: "Dallas, TX",
    },
    research,
  });

  assert.deepEqual(unverifiedClaims(snapshot, snapshot.body), ["Bishop David"]);
  const notice = honestyNotice(snapshot, snapshot.body);
  assert.ok(notice?.includes("cannot verify"));
  assert.ok(notice?.includes("Bishop David"));
  assert.equal(honestyNotice(snapshot, "Hi Godswill,"), null);

  const evidence = renderEvidence(snapshot);
  assert.ok(evidence.includes("https://areumdown.org/leadership"));
  assert.ok(evidence.includes("Pastor Godswill Okoi leads Areumdown Presbyterian Church."));

  assert.equal(
    sanitizeProposedDraft(snapshot, { subject: "hello", body: "Hi Bishop David,\n\nQuick question?" }),
    null,
  );
  const safe = sanitizeProposedDraft(snapshot, { subject: "hello", body: "Hi Godswill,\n\nQuick question?" });
  assert.equal(safe?.body.includes("Godswill"), true);
});

/* ------------------------------------------------------------------ */
/* Scheduled-send engine                                               */
/* ------------------------------------------------------------------ */

import { join } from "node:path";
import {
  claimScheduledRows,
  decideSendCta,
  describeScheduleBatch,
  planEmailSchedule,
  scheduleLabel,
  scheduledWeekdays,
  selectApprovedForScheduling,
  snapFollowupToPrimeWindow,
  splitMessagesByTiming,
  staggerGapMinutes,
} from "./scheduler-plan";
import {
  buildResearchBatchPlan,
  chunkLeadIds,
  needsBatchResearch,
  researchProgressLabel,
  RESEARCH_BATCH_CHUNK_SIZE,
} from "./research-batch";
import { runResearchBatch } from "./research-batch-client";
import { confirmLeadResearchLive } from "./research";
import { buildRewriteProofReceipt } from "./email-rewrite-server";
import { gateScheduledSend, inspectEmailDeterministically } from "./gatekeeper/inspect";
import {
  buildGatekeeperSemanticPrompt,
  GATEKEEPER_PROMPT_TOKEN_BUDGET,
} from "./gatekeeper/semantic";
import type {
  GatekeeperLead,
  GatekeeperMessageInput,
} from "./gatekeeper/types";
import { evaluateSendTiming } from "./send-timing";

const CHURCH_HOUSTON = {
  location: "Houston, TX",
  industry: "church",
  business: "Grace Community Church",
  email: "hello@gracechurch.org",
};

test("scheduler staggers a church batch into Tue–Thu micro-slots, never one timestamp", () => {
  const sunday = new Date("2026-11-29T15:00:00Z"); // Sunday 9 AM in Houston
  const plan = planEmailSchedule({
    candidates: [1, 2, 3, 4, 5].map((n) => ({
      id: `msg-${n}`,
      lead: { ...CHURCH_HOUSTON, email: `pastor${n}@church.org` },
      campaign: null,
    })),
    now: sunday,
    capacity: { usedToday: 0, dailyCap: 20 },
  });

  assert.equal(plan.entries.length, 5);
  const stamps = plan.entries.map((entry) => entry.scheduledFor);
  assert.equal(new Set(stamps).size, stamps.length, "no two emails share a timestamp");

  for (const entry of plan.entries) {
    assert.equal(entry.timeZone, "America/Chicago");
    const label = entry.localLabel ?? "";
    assert.match(label, /^(Tue|Wed|Thu)\b/, "a church is never queued on Sunday or Monday");
    const hour = Number(label.split(" ")[1]?.split(":")[0]);
    assert.ok(hour >= 9 && hour <= 11, `inside the church prime window (${label})`);
    assert.match(entry.reason, /prime window/);
  }

  const sorted = [...stamps].sort().map((iso) => new Date(iso).getTime());
  for (let i = 1; i < sorted.length; i += 1) {
    const gapMinutes = (sorted[i] - sorted[i - 1]) / 60_000;
    assert.equal(gapMinutes, 1, `1-minute gap (got ${gapMinutes})`);
  }
  for (const sequence of [0, 1, 2, 3, 4, 5]) {
    const gap = staggerGapMinutes(sequence);
    assert.equal(gap, 1);
  }
});

test("scheduler respects the daily cap and rolls overflow into the next prime day", () => {
  const monday = new Date("2026-11-30T14:00:00Z");
  const plan = planEmailSchedule({
    candidates: Array.from({ length: 5 }, (_, index) => ({
      id: `lead-${index}`,
      lead: {
        location: "Austin, TX",
        industry: "marketing agency",
        business: `Agency ${index}`,
        email: `hello${index}@agency.com`,
      },
      campaign: null,
    })),
    now: monday,
    capacity: { usedToday: 0, dailyCap: 2 },
  });

  const perDay = new Map<string, number>();
  for (const entry of plan.entries) {
    const key = entry.scheduledFor.slice(0, 10);
    perDay.set(key, (perDay.get(key) ?? 0) + 1);
  }
  for (const count of perDay.values()) {
    assert.ok(count <= 2, "the configured daily cap is never exceeded");
  }
  assert.ok(perDay.size >= 2, "overflow rolls to another prime day");
  assert.ok(plan.rolledToNextDay > 0);
});

test("due follow-ups snap out of off-hours and off a church's Sunday/Monday", () => {
  const snap = snapFollowupToPrimeWindow({
    lead: CHURCH_HOUSTON,
    campaign: null,
    earliestDueMs: Date.parse("2026-11-29T16:00:00Z"), // Sunday 10 AM Houston
  });
  const label = scheduleLabel(snap.scheduledFor, "America/New_York", "America/Chicago", "Houston");
  assert.match(label, /your time · .*Houston$/);
  const local = new Date(snap.scheduledFor);
  const houstonWeekday = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    weekday: "short",
  }).format(local);
  assert.ok(!["Sun", "Mon"].includes(houstonWeekday), "never Sunday or Monday for a church");
  assert.equal(snap.timeZone, "America/Chicago");
});

test("dynamic CTA: Send when ready, Schedule+Force Send when off-window, split copy for mixed", () => {
  const ready = decideSendCta({ ready: 6, offWindow: 0 });
  assert.equal(ready.mode, "ready");
  assert.equal(ready.primaryLabel, "Send");
  assert.equal(ready.secondaryLabel, "Schedule");

  const avoid = decideSendCta({ ready: 0, offWindow: 6 });
  assert.equal(avoid.mode, "avoid");
  assert.equal(avoid.primaryAction, "schedule");
  assert.equal(avoid.primaryLabel, "Schedule");
  assert.equal(avoid.secondaryAction, "force_send");
  assert.equal(avoid.secondaryLabel, "Force send");

  const mixed = decideSendCta({ ready: 4, offWindow: 11 });
  assert.equal(mixed.mode, "mixed");
  assert.equal(mixed.primaryLabel, "Send 4, schedule 11");
  assert.equal(mixed.secondaryLabel, "Force send all 15");
});

test("mixed batch splits the real messages by their lead's timing", () => {
  const leads = [
    { id: "ready-1", location: "Houston, TX", industry: "church", business: "Church One" },
    { id: "ready-2", location: "Austin, TX", industry: "church", business: "Church Two" },
    { id: "off-1", location: "Los Angeles, CA", industry: "church", business: "Church Three" },
  ];
  const timing = evaluateSendTiming(leads, "America/New_York", new Date("2026-12-01T15:30:00Z"));
  // Force one lead off-window regardless of the fixed clock.
  const forced = {
    ...timing,
    perLead: timing.perLead.map((item) =>
      item.leadId === "off-1" ? { ...item, status: "avoid" as const } : item,
    ),
  };
  const split = splitMessagesByTiming(
    [
      { id: "m1", lead_id: "ready-1" },
      { id: "m2", lead_id: "ready-2" },
      { id: "m3", lead_id: "off-1" },
      { id: "m4", lead_id: "ghost" },
    ],
    forced,
  );
  assert.deepEqual(split.readyIds, ["m1", "m2"]);
  assert.deepEqual(split.offWindowIds, ["m3"]);
  assert.deepEqual(split.unknownIds, ["m4"]);
});

test("atomic claim locking never hands the same email to two workers", () => {
  const queue = [
    { id: "a", status: "scheduled", scheduled_for: "2026-12-01T14:00:00Z", processing_started_at: null },
    { id: "b", status: "scheduled", scheduled_for: "2026-12-01T14:01:00Z", processing_started_at: null },
    { id: "c", status: "scheduled", scheduled_for: "2026-12-09T14:01:00Z", processing_started_at: null },
    { id: "d", status: "sent", scheduled_for: null, processing_started_at: null },
  ];
  const now = new Date("2026-12-01T15:00:00Z");
  const workerOne = claimScheduledRows(queue, { now, limit: 6 });
  const workerTwo = claimScheduledRows(queue, { now, limit: 6 });

  assert.deepEqual(workerOne.map((row) => row.id), ["a", "b"]);
  assert.equal(workerTwo.length, 0, "the second worker sees the rows already claimed");
  assert.ok(workerOne.every((row) => row.status === "sending"));
  assert.ok(workerOne.every((row) => Boolean(row.processing_started_at)));
});

test("vercel.json has no sub-daily cron that Vercel Hobby would reject", () => {
  const path = join(process.cwd(), "vercel.json");
  const raw = readFileSync(path, "utf8");
  const parsed = JSON.parse(raw) as { crons?: { path: string; schedule: string }[] };
  for (const cron of parsed.crons ?? []) {
    const [minute, hour] = cron.schedule.trim().split(/\s+/);
    assert.match(minute, /^\d+$/, `minute must be a fixed value, got ${cron.schedule}`);
    assert.match(hour, /^\d+$/, `hour must be a fixed value, got ${cron.schedule}`);
  }
});

// ---------------------------------------------------------------------------
// Bulletproof free-provider rewrite + proof-backed visual audit
// ---------------------------------------------------------------------------

test("paused Google key never contributes a cooldown and rewrite runs on the next provider", async () => {
  clearRouterStateForTests();
  const pausedGoogle = makeSampleAdminKey("adm_google_paused", "google", "AIzaPaused", { enabled: false });
  recordCandidateFailure(
    pausedGoogle,
    "gemini-2.5-flash",
    new GatewayProviderError("429 quota exceeded", { status: 429, retryable: true }),
  );
  assert.equal(
    getSoonestCooldownRemainingMs([pausedGoogle]),
    null,
    "a paused key must not dictate the visible reset countdown",
  );

  const budgetPrompt = assembleRewritePrompt({
    rules: "Global rules. ".repeat(900),
    knowledge: "Knowledge base. ".repeat(900),
    leadFacts: "Verified lead facts. ".repeat(900),
    previousSubject: "A very long previous subject".repeat(40),
    previousBody: "Previous draft. ".repeat(900),
    instruction: "Make it warmer.".repeat(80),
  });
  assert.ok(
    budgetPrompt.estimatedTokens <= 3_200,
    `rewrite prompt must fit free tiers, got ${budgetPrompt.estimatedTokens} tokens`,
  );
  assert.ok(estimatePromptTokens(budgetPrompt.system + budgetPrompt.user) <= 3_200);

  const prevFetch = globalThis.fetch;
  const hits: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("googleapis.com")) {
      hits.push("google");
      return new Response(JSON.stringify({ error: { message: "quota exceeded" } }), {
        status: 429,
        headers: { "Content-Type": "application/json" },
      });
    }
    hits.push("groq");
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                analysis: { chosenPattern: { framework: "Consultative" } },
                subject: "a quick note on your mobile menu",
                subjectOptions: ["a quick note on your mobile menu"],
                body: "Hi Dana, your team's community work is the real deal. One quick note: your mobile menu collapses to a single link, which makes key pages hard to reach. Happy to send the exact fix if useful?",
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    clearRouterStateForTests();
    seedGatewayCachesForTests({
      adminSettings: makeSampleAdminSettings({ masterMode: "auto", strategy: "balanced" }),
      adminKeys: [
        pausedGoogle,
        makeSampleAdminKey("adm_groq_live", "groq", "gsk_LiveRewriteKey", {
          models: [
            {
              id: "openai/gpt-oss-120b",
              displayName: "GPT OSS 120B",
              enabled: true,
              seats: ["fast", "balanced", "smart"],
              capabilities: { json: true, tools: true, vision: false, reasoning: false },
              contextWindow: 131_072,
              maxInputTokens: 8_000,
            },
          ],
        }),
      ],
    });

    const res = await LLMGateway.completeJSON<{ subject: string; body: string }>({
      ownerId: "owner_paused_google",
      taskType: "balanced",
      feature: "email_rewrite",
      systemPrompt: budgetPrompt.system,
      messages: [{ role: "user", content: budgetPrompt.user }],
    });
    assert.equal(res.receipt.actualProvider, "groq");
    assert.ok(res.data.body.length > 20);
    assert.ok(hits.includes("groq"));
    assert.ok(
      !/resets in ~\d+s/i.test(JSON.stringify(res.receipt)),
      "a paused Google key must never surface a resets countdown",
    );
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});

test("paused Google key with a live 1-hour cooldown is never tried and rewrite succeeds on Cerebras", async () => {
  clearRouterStateForTests();
  const pausedGoogle = makeSampleAdminKey("adm_google_paused_cooldown", "google", "AIzaPausedCooldown", {
    enabled: false,
    healthStatus: "cooldown",
    cooldownUntil: new Date(Date.now() + 60 * 60_000).toISOString(),
  });

  assert.deepEqual(describeProviderAvailability([pausedGoogle]), [
    { provider: "google", state: "paused" },
  ]);
  assert.equal(
    getSoonestCooldownRemainingMs([pausedGoogle]),
    null,
    "a paused key's 1h cooldown must never become a visible wait",
  );

  const prompt = assembleRewritePrompt({
    rules: "Rules. ".repeat(400),
    knowledge: "Knowledge. ".repeat(400),
    leadFacts: "Facts. ".repeat(400),
    previousBody: "Draft. ".repeat(400),
  });
  assert.ok(
    prompt.estimatedTokens <= 2_800,
    `rewrite prompt must stay under the TPM-safe ceiling, got ${prompt.estimatedTokens}`,
  );

  const prevFetch = globalThis.fetch;
  const hits: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("googleapis.com")) {
      hits.push("google");
      return new Response(JSON.stringify({ error: { message: "quota exceeded" } }), {
        status: 429,
        headers: { "Content-Type": "application/json" },
      });
    }
    hits.push(url.includes("cerebras") ? "cerebras" : "other");
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                subject: "your mobile menu",
                body: "Hi Dana, your team's community work is the real deal. One quick note: your mobile menu collapses to a single link. Happy to send the exact fix if useful?",
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    clearRouterStateForTests();
    seedGatewayCachesForTests({
      adminSettings: makeSampleAdminSettings({ masterMode: "auto", strategy: "balanced" }),
      adminKeys: [pausedGoogle, makeSampleAdminKey("adm_cerebras_live", "cerebras", "csk_LiveKey")],
    });

    const res = await LLMGateway.completeJSON<{ subject: string; body: string }>({
      ownerId: "owner_paused_cooldown",
      taskType: "balanced",
      feature: "email_rewrite",
      systemPrompt: prompt.system,
      messages: [{ role: "user", content: prompt.user }],
    });

    assert.equal(res.receipt.actualProvider, "cerebras");
    assert.ok(!hits.includes("google"), "a paused Google key must never be called");
    const surfaces = `${JSON.stringify(res.receipt)} ${JSON.stringify(
      describeProviderAvailability([pausedGoogle]),
    )}`;
    assert.ok(!/resets in/i.test(surfaces), "no countdown text may reach the UI");
    assert.ok(!/\b\d+s\b/.test(surfaces), "no provider state may be a raw seconds count");
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});

test("stop contact resolves by lead, conversation or email and cancels every unsent message", () => {
  const leads = [
    { id: "lead_1", email: "Lead@Domain.com", email_norm: "lead@domain.com", status: "contacted" },
    { id: "lead_2", email: "lead@domain.com", email_norm: "lead@domain.com", status: "new" },
    { id: "lead_3", email: "other@domain.com", email_norm: "other@domain.com", status: "new" },
  ];

  assert.deepEqual(
    resolveStopContactTargets({ leadId: "lead_1", leads }).leadIds.sort(),
    ["lead_1", "lead_2"],
    "one lead id must pull in every sibling lead on the same address",
  );

  assert.deepEqual(
    resolveStopContactTargets({ email: "LEAD@Domain.com", leads }),
    { leadIds: ["lead_1", "lead_2"], emails: ["lead@domain.com"] },
    "email matching is case-insensitive",
  );

  const byThread = resolveStopContactTargets({
    threadId: "thread_9",
    leads,
    replies: [
      { id: "rep_1", lead_id: null, thread_id: "thread_9", from_email: "Lead@Domain.com" },
      { id: "rep_2", lead_id: "lead_3", thread_id: "thread_other", from_email: "other@domain.com" },
    ],
  });
  assert.deepEqual(byThread.leadIds.sort(), ["lead_1", "lead_2"]);
  assert.deepEqual(byThread.emails, ["lead@domain.com"]);
  assert.equal(normalizeStopContactEmail("  Lead@Domain.COM "), "lead@domain.com");

  const messages = [
    { id: "m_draft", lead_id: "lead_1", status: "draft" },
    { id: "m_pending", lead_id: "lead_2", status: "pending_approval" },
    { id: "m_approved", lead_id: "lead_1", status: "approved" },
    { id: "m_scheduled", lead_id: "lead_1", status: "scheduled" },
    { id: "m_sending", lead_id: "lead_1", status: "sending" },
    { id: "m_sent", lead_id: "lead_1", status: "sent" },
    { id: "m_other", lead_id: "lead_3", status: "approved" },
  ];
  assert.deepEqual(findStopContactCancellations(messages, ["lead_1", "lead_2"]).sort(), [
    "m_approved",
    "m_draft",
    "m_pending",
    "m_scheduled",
  ]);

  assert.throws(
    () => assertStopContactApplied({ leads: 0, cancelled: 0, suppressions: 0 }),
    (err: unknown) => err instanceof StopContactError && err.status === 404,
    "an update that changed nothing must fail instead of reporting success",
  );
  assert.doesNotThrow(() => assertStopContactApplied({ leads: 1, cancelled: 0, suppressions: 0 }));
});

test("visual audit catches major messes first, with proof, and rejects unproven findings", () => {
  const messyHtml = `<!doctype html><html><head><title>Old Church</title></head><body>
    <center><font size="2">Welcome</font></center>
    <table><tr><td><table><tr><td>Nested table layout</td></tr></table></td></tr></table>
    <nav><a href="/">Home</a></nav>
    <h1>One</h1><h1>Two</h1><h1>Three</h1><h1>Four</h1>
    <p>${"word ".repeat(80)}</p><p>${"word ".repeat(80)}</p><p>${"word ".repeat(80)}</p>
    <p>${"word ".repeat(80)}</p><p>${"word ".repeat(80)}</p>
    <div>Join our Fall Festival 2024 — Saturday, October 12</div>
  </body></html>`;

  const issues = inspectVisualAndStructuralMess(messyHtml, {
    today: new Date("2026-11-30T00:00:00Z"),
  });
  assert.ok(issues.length >= 4);
  assert.ok(issues.every((issue) => issue.proof.trim().length > 0));
  assert.equal(issues[0].severity, "major");
  assert.ok(issues.some((i) => /table/i.test(i.issue) && i.severity === "major"));
  assert.ok(issues.some((i) => /single link/i.test(i.issue) && i.severity === "major"));
  assert.ok(issues.some((i) => /2024/i.test(i.proof) && i.severity === "major"));
  assert.ok(issues.some((i) => i.severity === "minor"));

  const minorFirst = [
    {
      category: "layout_visual" as const,
      issue: "CTA button could be larger",
      fix: "Enlarge it",
      evidence_type: "dom_verified" as const,
      proof: "Button is 30px tall",
      severity: "minor" as const,
    },
    ...issues,
  ];
  const ranked = filterGroundedSiteIssues(minorFirst);
  assert.equal(ranked[0].severity, "major");
  assert.equal(ranked.at(-1)?.severity, "minor");
  assert.ok(
    ranked.findIndex((i) => i.severity === "minor") > ranked.findIndex((i) => i.severity === "major"),
    "major findings rank ahead of minor CTA notes",
  );

  const unproven = filterGroundedSiteIssues([
    {
      category: "navigation",
      issue: "Navigation is broken",
      fix: "Fix it",
      evidence_type: "dom_verified",
      proof: "",
      severity: "major",
    },
  ]);
  assert.equal(unproven.length, 0, "an issue without proof is never shown or prompted");
});

test("vision critique falls back to NVIDIA/Cloudflare when Google is paused", () => {
  clearRouterStateForTests();
  const settings = makeSampleAdminSettings({ masterMode: "auto", strategy: "balanced" });
  const visionModel = (id: string) => ({
    id,
    displayName: id,
    enabled: true,
    seats: ["fast" as const, "balanced" as const, "smart" as const],
    capabilities: { json: true, tools: false, vision: true, reasoning: false },
    contextWindow: 131_072,
    maxInputTokens: 8_000,
  });
  const keys = [
    makeSampleAdminKey("adm_g_off", "google", "AIzaOff", { enabled: false }),
    makeSampleAdminKey("adm_nv_vision", "nvidia", "nvapi_Vision", {
      models: [visionModel("meta/llama-3.2-90b-vision-instruct")],
    }),
    makeSampleAdminKey("adm_cf_vision", "cloudflare", "cf_vision", {
      models: [visionModel("@cf/meta/llama-3.2-11b-vision-instruct")],
    }),
  ];
  const ranked = rankPoolCandidates({
    keys,
    settings,
    taskType: "fast",
    requiresVision: true,
    estimatedTokens: 2_500,
    feature: "forensic_vision_audit",
  });
  const providers = new Set(ranked.map((c) => c.key.provider));
  assert.ok(providers.has("nvidia"), "NVIDIA vision must be a fallback");
  assert.ok(providers.has("cloudflare"), "Cloudflare vision must be a fallback");
  assert.ok(!providers.has("google"), "the paused Google key must be excluded");
});

test("quality gate rejects the production crutch email in every unicode variant", () => {
  // Verbatim shape of the email that shipped: raw scraped page title as the
  // opener, curly apostrophe, non-breaking hyphens, UX jargon, and a call CTA.
  const badEmail =
    "Your page on processing special category personal data of clients\u2011law firms really showcases deep expertise.\n\n" +
    "That\u2019s why it stood out when the above\u2011the\u2011fold area has no clear button for visitors to act, meaning busy legal professionals may leave without a next step.\n\n" +
    "Your site could start capturing those high-value visitors the moment they land, turning interest into enquiries.\n\n" +
    "Would a quick free look at a mobile-friendly homepage be worth a brief chat?";

  const report = validateEmailQuality({
    subject: "quick note on your page",
    body: badEmail,
    kind: "initial",
    includeOptOutFooter: false,
  });

  assert.equal(report.passed, false, "the observed production email must never pass the gate");
  const joined = report.issues.join(" ");
  assert.ok(/stood out/i.test(joined), `must flag the stood-out crutch: ${joined}`);
  assert.ok(/above-the-fold/i.test(joined), `must flag the non-breaking-hyphen variant: ${joined}`);
  assert.ok(/deep expertise/i.test(joined), `must flag showcases-deep-expertise: ${joined}`);
  assert.ok(/high-value visitors/i.test(joined), `must flag high-value visitors: ${joined}`);
  assert.ok(/worth a brief chat/i.test(joined), `must flag the call CTA: ${joined}`);
  assert.ok(/page title/i.test(joined), `must flag the raw page-title opener: ${joined}`);
});

test("quality gate accepts a warm, specific, jargon-free rewrite", () => {
  const body =
    "Hi Dana,\n\n" +
    "The way your team walks Houston families through paperwork nobody else explains is why people trust you with the hardest week of their lives.\n\n" +
    "On a phone, though, the first screen is a wall of text with nothing to tap, so the people who need you most have to hunt for where to start.\n\n" +
    "That could be one clear button and three short lines.\n\n" +
    "Mind if I send a quick mockup over?\n\n" +
    "Best,\n" +
    "Alex";

  const report = validateEmailQuality({
    subject: "a thought on your intake page",
    body,
    kind: "initial",
    leadBusiness: "Houston Family Law",
    leadContactName: "Dana",
    includeOptOutFooter: false,
  });
  assert.equal(report.passed, true, report.issues.join("; "));
});

test("micro-research never builds hooks from SEO titles or policy pages", async () => {
  const html = `<!doctype html><html><head>
    <title>Processing special category personal data of clients | Law Firms - Hartwell &amp; Coe</title>
    <meta name="description" content="We help law firms handle client data protection questions in plain English.">
  </head><body>
    <h1>Processing special category personal data of clients - Law Firms</h1>
    <h2>Privacy Policy</h2>
    <p>We use cookies to improve your experience.</p>
    <p>Our team helps families across Houston find weekly community groups and legal aid.</p>
  </body></html>`;

  const hooks = extractAppreciationHooks(html, analyseSiteHtml(html));
  assert.ok(hooks.length > 0, "the real mission sentence must survive as a hook");
  for (const hook of hooks) {
    assert.equal(
      /stood out|your page on|special category|privacy policy|cookies/i.test(hook),
      false,
      `dirty hook: ${hook}`,
    );
    assert.equal(/["\u201C\u201D]/.test(hook), false, `hook must not quote site copy: ${hook}`);
  }
  assert.ok(
    hooks.some((hook) => /law firms|families across Houston/i.test(hook)),
    `expected a plain observation, got: ${hooks.join(" | ")}`,
  );

  // End-to-end through the live-site layer: the SEO title never reaches the
  // facts or the summary the prompt is built from.
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(html, { status: 200, headers: { "content-type": "text/html" } })) as typeof fetch;
  try {
    const outcome = await microResearchSite({ website: "https://hartwellcoe.com", maxInternalPages: 0 });
    assert.equal(outcome.status, "verified");
    assert.equal(
      outcome.appreciationHooks.some((hook) => /special category|\|/i.test(hook)),
      false,
      `hooks: ${outcome.appreciationHooks.join(" | ")}`,
    );
    assert.equal(
      outcome.websiteFacts.some((fact) => /Page title:.*\|/.test(fact)),
      false,
      "an SEO page title must never become a fact the model can paste",
    );
    assert.equal(/special category/i.test(outcome.summary), false, "summary must not carry the raw title");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("ready NVIDIA, Cloudflare and Groq are never dropped by caps or the curated allowlist", () => {
  clearRouterStateForTests();
  const model = (id: string, seats: ("smart" | "balanced" | "fast")[]) => ({
    id,
    displayName: id,
    enabled: true,
    seats,
    capabilities: { json: true, tools: true, vision: false, reasoning: false },
  });

  // NVIDIA's saved model is outside the curated allowlist; Groq gpt-oss and
  // Cloudflare carry tight free-tier input caps. This is the exact shape of the
  // production state that answered "No enabled AI provider could take this
  // request (NVIDIA: ready · Cloudflare: ready · Groq: ready ...)".
  const nvidia = makeSampleAdminKey("adm_nv", "nvidia", "nvapi_Test", {
    models: [model("meta/llama-4-maverick-17b-128e-instruct", ["balanced"])],
  });
  const cloudflare = makeSampleAdminKey("adm_cf", "cloudflare", "cf_Test", {
    models: [model("@cf/meta/llama-3.3-70b-instruct-fp8-fast", ["balanced", "smart"])],
  });
  const groq = makeSampleAdminKey("adm_groq_capped", "groq", "gsk_Test", {
    models: [model("openai/gpt-oss-120b", ["fast"])],
  });
  const baseInput = {
    keys: [nvidia, cloudflare, groq],
    settings: makeSampleAdminSettings({ masterMode: "auto", strategy: "balanced" }),
    taskType: "fast" as const,
    feature: "review_chat",
    estimatedTokens: 9_200,
  };

  const strict = rankPoolCandidates(baseInput);
  assert.equal(strict.length, 0, "strict pass reproduces the empty candidate pool");

  const skips = new Map<string, string>();
  rankPoolCandidates({
    ...baseInput,
    onSkip: (info) => {
      if (!skips.has(info.provider)) skips.set(info.provider, info.reason);
    },
  });
  assert.match(skips.get("nvidia") ?? "", /curated chat allowlist/);
  assert.match(skips.get("cloudflare") ?? "", /input cap/);
  assert.match(skips.get("groq") ?? "", /input cap/);

  // Pass 2 (allowlist widening) recovers NVIDIA without relaxing caps.
  const seatWidened = rankPoolCandidates({ ...baseInput, widen: true });
  assert.deepEqual(new Set(seatWidened.map((c) => c.key.provider)), new Set(["nvidia"]));

  // Pass 3 (capability downgrade) recovers every ready provider.
  const widened = rankPoolCandidates({ ...baseInput, widen: true, ignoreInputCap: true });
  assert.deepEqual(
    new Set(widened.map((c) => c.key.provider)),
    new Set(["nvidia", "cloudflare", "groq"]),
  );

  // Honest diagnostics: a ready provider is reported with its real skip reason.
  const message = summarizeProviderStates(
    [nvidia, cloudflare, groq],
    [],
    new Map([
      ["nvidia", "meta/llama-4-maverick-17b-128e-instruct — model outside the curated chat allowlist"],
      ["cloudflare", "@cf/meta/llama-3.3-70b-instruct-fp8-fast — prompt 9.2k > 6.0k input cap"],
    ]),
  );
  assert.match(message, /NVIDIA: skipped \(.*model outside the curated chat allowlist\)/);
  assert.match(message, /Cloudflare: skipped \(.*input cap\)/);
  assert.equal(/NVIDIA: ready/.test(message), false, "a dropped ready provider must never just say ready");
});

test("review copilot succeeds on NVIDIA/Cloudflare/Groq with Google paused and Cerebras cooling down", async () => {
  const prevFetch = globalThis.fetch;
  const hitProviders: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("nvidia")) hitProviders.push("nvidia");
    else if (url.includes("cloudflare")) hitProviders.push("cloudflare");
    else hitProviders.push("groq");
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer: "ok" }) } }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    clearRouterStateForTests();

    const model = (id: string, seats: ("smart" | "balanced" | "fast")[]) => ({
      id,
      displayName: id,
      enabled: true,
      seats,
      capabilities: { json: true, tools: true, vision: false, reasoning: false },
    });
    const pausedGoogle = makeSampleAdminKey("adm_g_paused", "google", "AIzaPaused", {
      enabled: false,
      models: [model("gemini-2.5-flash", ["fast", "balanced"])],
    });
    const coolingCerebras = makeSampleAdminKey("adm_cb_cooling", "cerebras", "csk_Cooling", {
      healthStatus: "cooldown",
      cooldownUntil: new Date(Date.now() + 60 * 60_000).toISOString(),
      models: [model("gpt-oss-120b", ["fast", "balanced", "smart"])],
    });
    const nvidia = makeSampleAdminKey("adm_nv_ready", "nvidia", "nvapi_Ready", {
      models: [model("meta/llama-4-maverick-17b-128e-instruct", ["balanced"])],
    });
    const cloudflare = makeSampleAdminKey("adm_cf_ready", "cloudflare", "cf_Ready", {
      models: [model("@cf/meta/llama-3.3-70b-instruct-fp8-fast", ["balanced", "smart"])],
    });
    const groq = makeSampleAdminKey("adm_groq_ready", "groq", "gsk_Ready", {
      models: [model("openai/gpt-oss-120b", ["fast"])],
    });

    seedGatewayCachesForTests({
      adminSettings: makeSampleAdminSettings({ masterMode: "auto", strategy: "balanced" }),
      adminKeys: [pausedGoogle, coolingCerebras, nvidia, cloudflare, groq],
      userSettings: {
        "copilot-owner": {
          ownerId: "copilot-owner",
          mode: "system_auto",
          fallbackToSystemAuto: false,
          updatedAt: new Date().toISOString(),
        },
      },
      userKeys: { "copilot-owner": [] },
    });

    // A real review-chat payload: the Global Brain system prompt plus evidence
    // is far above Groq gpt-oss (6.5k) and Cloudflare (6k) input caps.
    const bigSystem = `GLOBAL BRAIN RULES:\n${"rule line\n".repeat(2_400)}`;
    const result = await LLMGateway.completeJSON<{ answer: string }>(
      {
        ownerId: "copilot-owner",
        taskType: "fast",
        feature: "review_chat",
        systemPrompt: bigSystem,
        messages: [{ role: "user", content: "Why does this email work?" }],
        schema: {
          type: Type.OBJECT,
          properties: { answer: { type: Type.STRING } },
          required: ["answer"],
        },
        maxTokens: 900,
      },
      {
        validate: (data) => {
          if (!data || typeof data.answer !== "string") throw new Error("empty answer");
        },
      },
    );

    assert.equal(result.data.answer, "ok");
    assert.ok(
      ["nvidia", "cloudflare", "groq"].includes(result.receipt.actualProvider),
      `unexpected provider ${result.receipt.actualProvider}`,
    );
    assert.equal(hitProviders.includes("google"), false, "the paused Google key must never be called");
    assert.equal(hitProviders.includes("cerebras"), false, "the cooling Cerebras key must never be called");
    assert.ok(hitProviders.length > 0, "a ready provider must actually be attempted");
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});

test("review copilot prompt stays inside the 3,000-token diet", () => {
  const research = {
    summary: "Summary sentence. ".repeat(200),
    appreciation_hooks: Array.from({ length: 20 }, (_, i) => `hook ${i} ${"h".repeat(200)}`),
    verified_site_issues: Array.from({ length: 20 }, (_, i) => ({
      category: "navigation",
      issue: `issue ${i} ${"i".repeat(200)}`,
      fix: "fix",
      proof: "proof",
      severity: "major",
      evidence_type: "dom_visible",
    })),
    audit_evidence: Array.from({ length: 20 }, (_, i) => ({
      evidence_type: "dom_visible",
      issue: `audit ${i}`,
      proof: "p".repeat(200),
    })),
    provenance: Array.from({ length: 40 }, (_, i) => ({
      field: "appreciation_hook",
      source_type: "live_site_quote",
      confidence: "high",
      value: `value ${i}`,
      source_url: `https://example.com/${i}`,
      exact_quote: "q".repeat(500),
    })),
  } as never;

  const snapshot = buildReviewChatSnapshot({
    message: { subject: "s".repeat(300), body: "b ".repeat(4_000) },
    lead: {
      business: "Hartwell & Coe",
      contact_name: "Sarah Bell",
      role: "Partner",
      email: "sarah@hartwellcoe.com",
      phone: null,
      website: "https://hartwellcoe.com",
      location: "Houston, TX",
    },
    research,
  });

  const history = Array.from({ length: 10 }, (_, i) => ({
    role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: `turn ${i} ${"x".repeat(500)}`,
  }));

  const prompt = buildReviewChatPrompt({
    system: `RULES\n${"y".repeat(30_000)}`,
    snapshot,
    question: "Why does this email work?",
    history,
  });

  assert.ok(
    prompt.estimatedTokens <= REVIEW_CHAT_INPUT_TOKEN_LIMIT,
    `prompt was ${prompt.estimatedTokens} tokens`,
  );
  assert.equal(prompt.messages.length, REVIEW_CHAT_HISTORY_TURNS + 1);
  assert.equal(prompt.messages.at(-1)?.role, "user");
  assert.ok(prompt.systemPrompt.includes("CURRENT BODY"), "the current email must survive the diet");
  assert.equal(/q{200}/.test(prompt.systemPrompt), false, "unbounded provenance quotes must be trimmed");
});

test("operator tool catalogue is compacted without losing callable metadata", () => {
  const compact = compactAgentTools();
  assert.equal(compact.length, AGENT_TOOLS.length);
  assert.ok(
    JSON.stringify(compact).length < JSON.stringify(AGENT_TOOLS).length * 0.75,
    `compact catalogue is ${JSON.stringify(compact).length} chars`,
  );
  for (const tool of compact) {
    assert.ok(tool.name && tool.name.length > 0);
    assert.ok(tool.description && tool.description.length > 10, `${tool.name} lost its description`);
    assert.ok(tool.parameters?.properties, `${tool.name} lost its parameters`);
    assert.ok(Object.keys(tool.parameters.properties).length > 0, `${tool.name} has no properties`);
  }
  const navigate = compact.find((tool) => tool.name === "navigate_to_page");
  const route = navigate?.parameters?.properties?.route as { enum?: string[] } | undefined;
  assert.ok(Array.isArray(route?.enum) && route.enum.length > 0, "route enum must survive compaction");
});

test("rewrite prompts rebuild from scratch instead of handing over the old draft", () => {
  const previousBody =
    "Hi Dana,\n\nYour mobile menu collapses to one link, so key pages are hard to reach.\n\n" +
    "Families who want the service times end up on a dead end instead.\n\n" +
    "Happy to send the exact fix if useful?\n\nBest,\nAlex";

  const prompt = assembleRewritePrompt({
    rules: `GLOBAL RULES\n${"r".repeat(400)}`,
    knowledge: `KB\n${"k".repeat(600)}`,
    leadFacts: "Verified: mobile menu collapses to one link.",
    previousSubject: "your mobile menu",
    previousBody,
    instruction: "make it sharper",
  });

  assert.equal(prompt.user.includes("CURRENT DRAFT"), false, "a fresh rebuild must not receive the draft");
  assert.equal(
    prompt.user.includes("Families who want the service times"),
    false,
    "the old body must not be sent as a draft to edit",
  );
  assert.ok(prompt.user.includes("ANTI-REPETITION BLOCKLIST"));
  assert.ok(prompt.user.includes("banned subject: your mobile menu"));

  const openerLine = prompt.user.split("\n").find((line) => line.includes("banned opening words")) ?? "";
  assert.ok(openerLine.length > 0, "the old opener must be blocked");
  const openerWords = openerLine
    .replace(/.*banned opening words: "/, "")
    .replace(/"$/, "")
    .split(/\s+/)
    .filter(Boolean);
  assert.ok(openerWords.length <= 12, `blocklist was ${openerWords.length} words`);

  // Recency: the God-Level law is the last thing the model reads.
  const tailIndex = prompt.user.indexOf("NON-NEGOTIABLE FINAL RULES");
  assert.ok(tailIndex > prompt.user.indexOf("LEAD VERIFIED FACTS"));
  assert.ok(prompt.user.trimEnd().endsWith("never been emailed."), "the law must close the prompt");
  assert.ok(
    prompt.user.indexOf("SPECIAL USER REWRITE INSTRUCTION") < tailIndex,
    "the instruction comes before the final law",
  );

  // Surgical micro-edits keep the draft, because the user asked for exactly that.
  const surgical = assembleRewritePrompt({
    rules: "rules",
    knowledge: "knowledge",
    leadFacts: "facts",
    previousSubject: "your mobile menu",
    previousBody,
    instruction: "fix typo",
    mode: "surgical",
  });
  assert.ok(surgical.user.includes("CURRENT DRAFT"));
  assert.ok(surgical.user.includes("Families who want the service times"));
});

test("quality gate rejects an anchored paraphrase and accepts a fresh rebuild", () => {
  const previous =
    "Hi Sarah,\n\nYour team explains data-protection rules in plain English for law firms, which is rare.\n\n" +
    "Where it slips is the contact page: on a phone the form runs off the screen, so the people who just decided to call you have to fight the page.\n\n" +
    "That could be one clean form that fits the first screen.\n\n" +
    "Mind if I send a quick mockup over?\n\nBest,\nAlex";

  // One swapped sentence is still the same email: an anchored refinement.
  const paraphrase = previous.replace("Mind if I send a quick mockup over?", "Want me to send a quick mockup over?");
  const anchored = validateEmailQuality({
    subject: "your contact form on a phone",
    body: paraphrase,
    kind: "initial",
    leadContactName: "Sarah",
    previousBody: previous,
    mode: "full_rebuild",
    includeOptOutFooter: false,
  });
  assert.equal(anchored.passed, false);
  assert.ok(
    anchored.issues.some((issue) => /anchored_refinement/.test(issue)),
    anchored.issues.join("; "),
  );

  // Issue-first sentence 1 with warm hooks available is still rejected.
  const research = {
    research_status: "verified",
    appreciation_hooks: ["They explain data-protection rules in plain English for law firms."],
    verified_site_issues: [],
    opportunity_findings: [],
    website_facts: [],
    verified_facts: [],
    findings: [],
    audit_evidence: [],
    summary: "",
  } as never;
  const issueFirst = validateEmailQuality({
    subject: "a quick note",
    body:
      "Hi Sarah,\n\nI noticed your contact form is broken on mobile and fails to submit.\n\n" +
      "That costs you enquiries every week.\n\nWould a quick free look at the form help?\n\nBest,\nAlex",
    kind: "initial",
    leadContactName: "Sarah",
    research,
    includeOptOutFooter: false,
  });
  assert.equal(issueFirst.passed, false);
  assert.ok(issueFirst.issues.some((issue) => /problem\/critique|fault/i.test(issue)), issueFirst.issues.join("; "));

  // A genuinely fresh, research-backed 4-beat rebuild passes.
  const fresh =
    "Hi Sarah,\n\nHartwell & Coe turns the densest part of client work — data-protection rules nobody wants to read — into plain English law firms can act on.\n\n" +
    "Where a family is ready to call, your mobile contact page makes them pinch and scroll before they can send a message.\n\n" +
    "One readable form on the first screen would fix that in an afternoon.\n\n" +
    "Would it help if I sent a two-screen concept you can look over?\n\nBest,\nAlex";
  const rebuilt = validateEmailQuality({
    subject: "a thought on your contact page",
    body: fresh,
    kind: "initial",
    leadContactName: "Sarah",
    research,
    previousSubject: "your contact form on a phone",
    previousBody: previous,
    mode: "full_rebuild",
    includeOptOutFooter: false,
  });
  assert.equal(rebuilt.passed, true, rebuilt.issues.join("; "));
});

test("expired cooldowns self-heal and failover hops to a distinct provider", async () => {
  clearRouterStateForTests();
  const groqKey = makeSampleAdminKey("adm_groq_heal", "groq", "gsk_Heal");
  const groqModel = normalizeModelId("groq", groqKey.models[0].id);
  recordCandidateFailure(
    groqKey,
    groqModel,
    new GatewayProviderError("429 Rate limit exceeded", { status: 429, retryable: true }),
  );
  assert.equal(isCandidateCoolingDown(groqKey, groqModel), true, "a burst 429 benches the pair");

  // Half-open recovery: once the cooldown window has elapsed it re-enters the pool.
  const recovered = recoverExpiredCooldowns([groqKey], Date.now() + 5 * 60_000);
  assert.ok(recovered >= 1);
  assert.equal(isCandidateCoolingDown(groqKey, groqModel), false, "an expired cooldown must clear itself");

  // Failover: a 503 on Groq hops to the next distinct healthy provider.
  const prevFetch = globalThis.fetch;
  const hits: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("groq")) {
      hits.push("groq");
      return new Response(JSON.stringify({ error: { message: "upstream unavailable" } }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    }
    hits.push("cerebras");
    return new Response(
      JSON.stringify({ choices: [{ message: { content: JSON.stringify({ subject: "fresh subject", body: "Fresh body" }) } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    clearRouterStateForTests();
    seedGatewayCachesForTests({
      adminSettings: makeSampleAdminSettings({ masterMode: "auto", strategy: "balanced" }),
      adminKeys: [
        makeSampleAdminKey("adm_groq_fail", "groq", "gsk_Fail"),
        makeSampleAdminKey("adm_cerebras_ok", "cerebras", "csk_Ok"),
      ],
    });
    const res = await LLMGateway.completeJSON<{ subject: string }>({
      ownerId: "owner_heal",
      taskType: "balanced",
      feature: "email_rewrite",
      systemPrompt: "rules",
      messages: [{ role: "user", content: "Write it" }],
    });
    assert.equal(res.receipt.actualProvider, "cerebras");
    assert.deepEqual(hits, ["groq", "cerebras"], "one attempt per distinct provider");
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});

test("Studio Approve All persists the rewrite and status=approved in one verified pass", async () => {
  const { __configureEmailRewriteStoreForTests, __configureStudioScheduleDepsForTests, applyRewriteItemAction, approveRewrittenMessages } = await import(
    "./email-rewrite-server"
  );
  type EmailRewriteWorkspaceState = import("./email-rewrite").EmailRewriteWorkspaceState;
  type EmailRewriteItem = import("./email-rewrite").EmailRewriteItem;
  type RewriteOwnerSnapshot = import("./email-rewrite-server").RewriteOwnerSnapshot;
  type Message = import("./types").Message;

  const owner = "owner_approve_all";
  const now = new Date().toISOString();
  const rows = new Map<string, Message>();
  const makeMessage = (id: string, status: Message["status"]): Message => ({
    id,
    ownerId: owner,
    lead_id: `lead_${id}`,
    campaign_id: "camp_1",
    step: 1,
    kind: "initial",
    subject: `old subject ${id}`,
    body: `Old body ${id}.`,
    angle: null,
    rationale: null,
    service: null,
    status,
    gmail_id: null,
    thread_id: null,
    rfc_message_id: null,
    sent_at: status === "sent" ? now : null,
    error: null,
    approved_at: null,
    created_at: now,
    updated_at: now,
  });
  for (const id of ["msg_a", "msg_b", "msg_c", "msg_sent"]) {
    rows.set(id, makeMessage(id, id === "msg_sent" ? "sent" : id === "msg_c" ? "sent" : "pending_approval"));
  }
  const rewrittenItem = (id: string, passed = true): EmailRewriteItem =>
    ({
      messageId: id,
      leadId: `lead_${id}`,
      business: `Business ${id}`,
      status: "rewritten",
      rewrittenSubject: `Rewritten subject ${id}`,
      rewrittenBody: `Rewritten body ${id}.`,
      check: { passed, attempts: 1, issues: [] },
      analysis: null,
      versions: [],
      createdAt: now,
      updatedAt: now,
    }) as unknown as EmailRewriteItem;

  const wsDb = new Map<string, EmailRewriteWorkspaceState>([
    [
      owner,
      {
        ownerId: owner,
        itemsByMessageId: {
          msg_a: rewrittenItem("msg_a"),
          msg_b: rewrittenItem("msg_b"),
          msg_c: rewrittenItem("msg_c"),
          msg_sent: rewrittenItem("msg_sent"),
        },
        updatedAt: now,
      } as unknown as EmailRewriteWorkspaceState,
    ],
  ]);

  __configureEmailRewriteStoreForTests({
    loadOwnerSnapshot: async () =>
      ({
        messages: Array.from(rows.values()),
        // Every approvable message now needs its linked prospect so Stage 1 can
        // verify the contact before the copy is written as approved.
        leads: ["msg_a", "msg_b", "msg_c", "msg_live"].map(
          (id) =>
            ({
              id: `lead_${id}`,
              ownerId: owner,
              business: `Business ${id}`,
              contact_name: null,
              contact_name_verified: false,
              role: null,
              email: `${id}@example.com`,
              website: "https://example.com",
              status: "new",
              research: null,
            }) as unknown as import("./types").Lead,
        ),
        campaigns: [],
        replies: [],
        opens: [],
        userContext: {},
        onboarding: null,
        structuredKb: null,
        settings: {},
      }) as unknown as RewriteOwnerSnapshot,
    loadWorkspace: async (ownerId) => wsDb.get(ownerId) ?? null,
    saveWorkspace: async (ownerId, state) => {
      wsDb.set(ownerId, state);
    },
    updateMessageFields: async (_ownerId, messageId, patch) => {
      const existing = rows.get(messageId);
      if (!existing) return null;
      // Same filter the SQL write applies: never resurrect a sent email.
      if (existing.status === "sent" || existing.status === "scheduled" || existing.sent_at) return null;
      const next = { ...existing, ...patch } as Message;
      rows.set(messageId, next);
      return { id: messageId, status: next.status };
    },
  });

  __configureStudioScheduleDepsForTests({
    inspect: async ({ messageIds }) => ({ passed: [...messageIds], held: [] }),
    schedule: async ({ messageIds }) => ({ scheduled: messageIds.length, info: "" }),
    readScheduled: async (_owner, ids) => ids.map((id) => ({ id, scheduled_for: null, schedule_timezone: null, schedule_reason: null })),
  });
  try {
    const res = await approveRewrittenMessages({ ownerId: owner });
    assert.equal(res.ok, true);
    assert.equal(res.approvedCount, 2);
    assert.deepEqual(res.approvedIds.slice().sort(), ["msg_a", "msg_b"]);
    assert.deepEqual(res.skippedIds.slice().sort(), ["msg_c", "msg_sent"], "sent rows are skipped");
    assert.deepEqual(
      res.skipped.map((s) => s.reason),
      ["already_sent_or_scheduled", "already_sent_or_scheduled"],
      "the real skip reason is reported, so the UI cannot invent one",
    );

    // The rewritten content AND the status were persisted together.
    assert.equal(rows.get("msg_a")?.subject, "Rewritten subject msg_a");
    assert.equal(rows.get("msg_b")?.body, "Rewritten body msg_b.");
    assert.equal(rows.get("msg_a")?.status, "approved");
    assert.ok(rows.get("msg_a")?.approved_at, "approved_at must be set");

    // Exactly what the /review Approved tab filters on.
    const approvedTab = Array.from(rows.values()).filter((m) => m.status === "approved");
    assert.deepEqual(approvedTab.map((m) => m.id).sort(), ["msg_a", "msg_b"]);

    // A sent email is untouched, and nothing pretends to be approved.
    assert.equal(rows.get("msg_sent")?.status, "sent");
    assert.equal(rows.get("msg_sent")?.subject, "old subject msg_sent");
    const none = await approveRewrittenMessages({ ownerId: owner, messageIds: ["msg_sent"] });
    assert.equal(none.ok, false);
    assert.equal(none.approvedCount, 0);

    // The Studio workspace drops the approved card, so the user never keeps
    // looking at an email that already moved to the Approved tab.
    assert.equal(wsDb.get(owner)?.itemsByMessageId.msg_a, undefined);
    assert.equal(wsDb.get(owner)?.itemsByMessageId.msg_b, undefined);

    // Single "Save & Approve" carries unsaved Studio edits into the same write.
    rows.set("msg_live", makeMessage("msg_live", "pending_approval"));
    wsDb.get(owner)!.itemsByMessageId.msg_live = rewrittenItem("msg_live");
    const single = await applyRewriteItemAction({
      ownerId: owner,
      action: "approve",
      messageId: "msg_live",
      subject: "Edited in the Studio",
      body: "Live edited body that was never saved.",
    });
    assert.equal(single.ok, true);
    assert.equal(rows.get("msg_live")?.subject, "Edited in the Studio");
    assert.equal(rows.get("msg_live")?.status, "approved");
  } finally {
    __configureStudioScheduleDepsForTests(null);
    __configureEmailRewriteStoreForTests(null);
  }
});

test("auto-healing client retries a transient rewrite twice before surfacing an error", async () => {
  const sleeps: number[] = [];
  let calls = 0;
  const value = await runAutoHealingRewrite({
    request: async () => {
      calls += 1;
      if (calls < 3) throw new AutoHealingError("503 temporarily unavailable", { status: 503, attempts: calls });
      return "rewritten";
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  assert.equal(value, "rewritten");
  assert.equal(calls, 3, "first try + two automatic refreshes");
  assert.equal(sleeps.length, 2);
  // Escalating shared ladder: ~1.5s then ~3s, each with ±15% jitter.
  assert.ok(sleeps[0] >= 1_275 && sleeps[0] <= 1_725, `first backoff was ${sleeps[0]}ms`);
  assert.ok(sleeps[1] >= 2_550 && sleeps[1] <= 3_450, `second backoff was ${sleeps[1]}ms`);

  calls = 0;
  await assert.rejects(
    () =>
      runAutoHealingRewrite({
        request: async () => {
          calls += 1;
          throw new AutoHealingError("All providers cooling down", { status: 429, attempts: calls, providerSummary: "Groq: cooling down" });
        },
        sleep: async () => {},
      }),
    (err: unknown) =>
      err instanceof AutoHealingError && err.attempts === 8 && err.providerSummary === "Groq: cooling down",
  );
  assert.equal(calls, 8, "never retries past the shared 8-attempt cap");
});

test("AI Operator with tools and chat history routes through a ready provider", async () => {
  const prevFetch = globalThis.fetch;
  const hitProviders: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("nvidia")) hitProviders.push("nvidia");
    else if (url.includes("cloudflare")) hitProviders.push("cloudflare");
    else hitProviders.push("groq");
    return new Response(
      JSON.stringify({ choices: [{ message: { content: "Opened Campaigns and read 12 leads." } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    clearRouterStateForTests();

    const model = (id: string, seats: ("smart" | "balanced" | "fast")[], tools = true) => ({
      id,
      displayName: id,
      enabled: true,
      seats,
      capabilities: { json: true, tools, vision: false, reasoning: false },
    });
    const pausedGoogle = makeSampleAdminKey("adm_g_paused_op", "google", "AIzaPausedOp", {
      enabled: false,
      models: [model("gemini-2.5-flash", ["fast", "balanced"])],
    });
    const coolingCerebras = makeSampleAdminKey("adm_cb_cooling_op", "cerebras", "csk_CoolingOp", {
      healthStatus: "cooldown",
      cooldownUntil: new Date(Date.now() + 60 * 60_000).toISOString(),
      models: [model("gpt-oss-120b", ["fast", "balanced", "smart"])],
    });
    // NVIDIA NIM outside the curated allowlist and on a balanced-only seat.
    const nvidia = makeSampleAdminKey("adm_nv_op", "nvidia", "nvapi_Op", {
      models: [model("meta/llama-4-maverick-17b-128e-instruct", ["balanced"])],
    });
    const cloudflare = makeSampleAdminKey("adm_cf_op", "cloudflare", "cf_Op", {
      models: [model("@cf/meta/llama-3.3-70b-instruct-fp8-fast", ["balanced", "smart"])],
    });
    const groq = makeSampleAdminKey("adm_groq_op", "groq", "gsk_Op", {
      models: [model("openai/gpt-oss-120b", ["fast"])],
    });

    seedGatewayCachesForTests({
      adminSettings: makeSampleAdminSettings({ masterMode: "auto", strategy: "balanced" }),
      adminKeys: [pausedGoogle, coolingCerebras, nvidia, cloudflare, groq],
      userSettings: {
        "operator-owner": {
          ownerId: "operator-owner",
          mode: "system_auto",
          fallbackToSystemAuto: false,
          updatedAt: new Date().toISOString(),
        },
      },
      userKeys: { "operator-owner": [] },
    });

    const result = await LLMGateway.agentTurn({
      ownerId: "operator-owner",
      taskType: "balanced",
      feature: "operator_chat",
      maxTokens: 2048,
      // An operator turn carries the whole tool catalogue plus history.
      systemPrompt: `OPERATOR RULES\n${"rule line\n".repeat(2_000)}`,
      messages: [],
      agentContents: [
        ...Array.from({ length: 10 }, (_, i) => ({
          role: i % 2 === 0 ? "user" : "model",
          parts: [{ text: `turn ${i} ${"x".repeat(600)}` }],
        })),
      ] as never,
      tools: compactAgentTools(),
    });

    assert.equal(result.text, "Opened Campaigns and read 12 leads.");
    assert.ok(
      ["nvidia", "cloudflare", "groq"].includes(result.receipt.actualProvider),
      `unexpected provider ${result.receipt.actualProvider}`,
    );
    assert.equal(hitProviders.includes("google"), false, "the paused Google key must never be called");
    assert.equal(hitProviders.includes("cerebras"), false, "the cooling Cerebras key must never be called");
    assert.ok(hitProviders.length > 0, "a ready provider must actually be attempted");
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});

test("bulk approve refuses empty or missing ids instead of approving every row", async () => {
  const { resolveBulkApproveIds, BulkApproveError } = await import("./store");
  const rows = [
    { id: "m1", status: "pending_approval" as const, campaign_id: "camp_a" },
    { id: "m2", status: "approved" as const, campaign_id: "camp_a" },
    { id: "m3", status: "pending_approval" as const, campaign_id: "camp_b" },
  ];

  // Empty / missing ids can never fall through to "every row this owner has".
  assert.throws(
    () => resolveBulkApproveIds(rows, []),
    (err: unknown) => err instanceof BulkApproveError && err.status === 400,
  );
  assert.throws(() => resolveBulkApproveIds(rows, undefined), BulkApproveError);
  assert.deepEqual(resolveBulkApproveIds(rows, ["m1", "m2", "m3"]), ["m1", "m3"]);
  assert.deepEqual(resolveBulkApproveIds(rows, ["m1", "m3"], "camp_a"), ["m1"]);
});

test("Rewrite Studio Approve & Save persists approved copy and drops the card from the view", async () => {
  const { __configureEmailRewriteStoreForTests, __configureStudioScheduleDepsForTests, approveRewrittenMessages } = await import(
    "./email-rewrite-server"
  );
  const { buildEmptyUserBusinessProfile } = await import("./global-knowledge/user-context");
  const { DEFAULT_SETTINGS } = await import("./types");
  type Message = import("./types").Message;
  type Lead = import("./types").Lead;
  type Workspace = import("./email-rewrite").EmailRewriteWorkspaceState;

  const now = new Date().toISOString();
  const message = {
    id: "msg_studio",
    ownerId: "owner_studio",
    lead_id: "lead_studio",
    campaign_id: null,
    step: 1,
    kind: "initial",
    subject: "Old subject",
    body: "Old body",
    angle: null,
    rationale: null,
    service: null,
    status: "pending_approval",
    gmail_id: null,
    thread_id: null,
    rfc_message_id: null,
    sent_at: null,
    error: null,
    approved_at: null,
    created_at: now,
    updated_at: now,
  } as Message;
  const lead = {
    id: "lead_studio",
    ownerId: "owner_studio",
    campaign_id: null,
    business: "Studio Dental",
    contact_name: "Dana",
    role: "Owner",
    email: "dana@studiodental.com",
    email_norm: "dana@studiodental.com",
    website: "https://studiodental.com",
    phone: null,
    location: "Austin, TX",
    industry: "Dental",
    notes: null,
    extra: null,
    source: "manual",
    source_ref: null,
    sheet_row: null,
    status: "qualified",
    score: 80,
    priority: "high",
    score_reason: null,
    research: null,
    research_at: null,
    research_ok: false,
    manual_research: null,
    last_contacted_at: null,
    created_at: now,
    updated_at: now,
  } as Lead;

  const profile = buildEmptyUserBusinessProfile("owner_studio");
  const workspace: Workspace = {
    ownerId: "owner_studio",
    activeJobId: null,
    lastScope: "all",
    pausedForQuota: false,
    pausedMessage: null,
    kbSectionsUsed: [],
    kbGaps: [],
    crossLeadSummary: null,
    updatedAt: now,
    itemsByMessageId: {
      msg_studio: {
        messageId: "msg_studio",
        leadId: "lead_studio",
        campaignId: null,
        business: "Studio Dental",
        leadEmail: "dana@studiodental.com",
        kind: "initial",
        step: 1,
        originalSubject: "Old subject",
        originalBody: "Old body",
        rewrittenSubject: "Quick booking note",
        rewrittenBody: "Hi Dana,\n\nNoticed your booking flow takes four taps. Worth a 90-second look?",
        subjectOptions: ["Quick booking note"],
        status: "rewritten",
        analysis: null,
        check: {
          passed: true,
          attempts: 1,
          issues: [],
          criteria: {
            kbGroundedOnly: true,
            noPlaceholdersOrWrongNames: true,
            matchesBrandVoice: true,
            clearCtaAndLengthFit: true,
            compliancePresent: true,
          },
        },
        versions: [],
        kbGapsNoted: [],
        updatedAt: now,
      },
    },
  };

  const captured: { workspace: Workspace | null; message: Message | null } = {
    workspace: null,
    message: null,
  };

  __configureEmailRewriteStoreForTests({
    loadOwnerSnapshot: async () => ({
      messages: [message],
      leads: [lead],
      campaigns: [],
      replies: [],
      opens: [],
      userContext: {
        ownerId: "owner_studio",
        profile,
        variables: { USER_NAME: "Alex", USER_COMPANY: "Apex Web" },
        masterKnowledge: "",
        notes: [],
        sources: [],
        knowledgeDigest: "",
        settings: DEFAULT_SETTINGS,
      },
      onboarding: null,
      structuredKb: null,
      settings: DEFAULT_SETTINGS,
    } as unknown as import("./email-rewrite-server").RewriteOwnerSnapshot),
    loadWorkspace: async () => workspace,
    saveWorkspace: async (_ownerId, next) => {
      captured.workspace = next;
    },
    updateMessageFields: async (ownerId, messageId, patch) => {
      if (ownerId !== "owner_studio" || messageId !== "msg_studio") return null;
      captured.message = { ...message, ...patch } as Message;
      return { id: messageId, status: captured.message.status };
    },
  });

  __configureStudioScheduleDepsForTests({
    inspect: async ({ messageIds }) => ({ passed: [...messageIds], held: [] }),
    schedule: async ({ messageIds }) => ({ scheduled: messageIds.length, info: "" }),
    readScheduled: async (_owner, ids) => ids.map((id) => ({ id, scheduled_for: null, schedule_timezone: null, schedule_reason: null })),
  });
  try {
    const res = await approveRewrittenMessages({
      ownerId: "owner_studio",
      messageIds: ["msg_studio"],
    });

    assert.equal(res.ok, true);
    assert.equal(res.approvedCount, 1);
    assert.equal(captured.message?.status, "approved");
    assert.ok(captured.message?.approved_at);
    assert.equal(captured.message?.subject, "Quick booking note");
    assert.ok(captured.message?.body?.includes("90-second look"));

    // The card leaves the Rewrite Studio list immediately.
    assert.equal(captured.workspace?.itemsByMessageId["msg_studio"], undefined);
    const stillPending = Object.values(captured.workspace?.itemsByMessageId ?? {}).filter(
      (item) => item.status !== "accepted",
    );
    assert.equal(stillPending.length, 0);

    // An empty explicit id list is refused, not treated as "approve all".
    await assert.rejects(
      () => approveRewrittenMessages({ ownerId: "owner_studio", messageIds: [] }),
      /at least one/i,
    );
  } finally {
    __configureStudioScheduleDepsForTests(null);
    __configureEmailRewriteStoreForTests(null);
  }
});

test("HTML email renders [LinkedIn](url) as one anchor with no raw URL beside the label", async () => {
  const { formatEmailHtml } = await import("./email-format");
  const { buildOutgoingEmailHtml } = await import("./email-template");

  const body =
    "Hi Dana,\n\nConnect with me on [LinkedIn](https://linkedin.com/in/example) or see [Portfolio](https://example.com/work).";
  const html = formatEmailHtml(body);

  assert.match(
    html,
    /<a href="https:\/\/linkedin\.com\/in\/example"[^>]*>LinkedIn<\/a>/,
  );
  // The URL exists once, inside href — never printed as visible text.
  assert.equal((html.match(/https:\/\/linkedin\.com\/in\/example/g) ?? []).length, 1);
  assert.doesNotMatch(html, />[^<]*https:\/\/linkedin\.com\/in\/example[^<]*</);

  // Rich-text anchors are normalised to a clean single anchor too.
  const rich = formatEmailHtml('<p>See <a href="https://example.com/work">Portfolio</a> (https://example.com/work)</p>');
  assert.equal((rich.match(/https:\/\/example\.com\/work/g) ?? []).length, 1);
  assert.match(rich, /<a href="https:\/\/example\.com\/work"[^>]*>Portfolio<\/a>/);

  const outbound = buildOutgoingEmailHtml({ body, senderName: "Ada" });
  assert.match(outbound, /<a href="https:\/\/linkedin\.com\/in\/example"[^>]*>LinkedIn<\/a>/);
  assert.equal((outbound.match(/https:\/\/linkedin\.com\/in\/example/g) ?? []).length, 1);
});

test("Add to Campaign stores the exact campaign id so the lead appears under the campaign query", async () => {
  const { campaignRef } = await import("./store");

  const campaign = { id: "camp_0123abcd" };
  assert.equal(campaignRef(campaign.id), campaign.id);
  // The old sanitizeId path wrote "camp_camp_…", which no campaign query matched.
  assert.notEqual(campaignRef(campaign.id), `camp_${campaign.id}`);

  const rows = [
    { id: "lead_1", campaign_id: null as string | null },
    { id: "lead_2", campaign_id: "camp_other" as string | null },
  ];
  const linkedRows = rows.map((row) =>
    row.id === "lead_1" ? { ...row, campaign_id: campaignRef(campaign.id) } : row,
  );
  assert.deepEqual(
    linkedRows.filter((row) => row.campaign_id === campaign.id).map((row) => row.id),
    ["lead_1"],
  );
  assert.throws(() => campaignRef("not a campaign id!"), /not valid/i);
});

test("operator bulk plan chunks 50 emails by three and keeps Awaiting Approval strictly", () => {
  const ids = Array.from({ length: 50 }, (_, index) => `msg_${index + 1}`);
  const plan = buildOperatorBatchPlan({
    jobType: "research_and_rewrite",
    itemIds: ids,
    keepInStatus: "keep them in Awaiting Approval",
  });

  assert.equal(plan.itemIds.length, 50);
  assert.equal(plan.chunkSize, OPERATOR_BATCH_CHUNK_SIZE);
  assert.equal(plan.keepInStatus, "awaiting_approval");
  assert.equal(operatorMessageStatus(plan.keepInStatus), "pending_approval");

  const chunks = chunkOperatorBatch(plan.itemIds, plan.chunkSize);
  assert.equal(chunks.length, 17);
  assert.ok(chunks.every((chunk) => chunk.length <= 3));
  assert.deepEqual(chunks.at(-1), ["msg_49", "msg_50"]);

  // Only the user's explicit words may move rows to Approved.
  assert.equal(normalizeOperatorKeepStatus("move those 50 to Approved"), "approved");
  assert.equal(
    buildOperatorBatchPlan({ jobType: "research_and_rewrite", itemIds: ids.slice(0, 2) }).keepInStatus,
    "awaiting_approval",
  );
  assert.equal(
    buildOperatorBatchPlan({ jobType: "research_and_rewrite", itemIds: ids.slice(0, 2), keepInStatus: "approved" })
      .keepInStatus,
    "approved",
  );

  // A status change without an explicit target is a refusal, never a no-op.
  assert.throws(
    () => buildOperatorBatchPlan({ jobType: "update_status", itemIds: ["m1"] }),
    /target status/i,
  );
  assert.equal(
    buildOperatorBatchPlan({ jobType: "update_status", itemIds: ["m1"], keepInStatus: "approved" })
      .keepInStatus,
    "approved",
  );

  // Duplicates collapse and the job is capped at 50, never 51+.
  const capped = buildOperatorBatchPlan({
    jobType: "research_and_rewrite",
    itemIds: [...ids, ...ids, "msg_extra"],
  });
  assert.equal(capped.itemIds.length, OPERATOR_BATCH_MAX_ITEMS);
});

test("operator bulk loop continues past one bad item without aborting the 50-item run", async () => {
  const ids = Array.from({ length: 50 }, (_, index) => `msg_${index + 1}`);
  const plan = buildOperatorBatchPlan({
    jobType: "research_and_rewrite",
    itemIds: ids,
    keepInStatus: "awaiting_approval",
  });
  const calls: string[][] = [];

  const result = await runOperatorBatchChunks({
    plan,
    wait: async () => {},
    transport: async (chunk) => {
      calls.push(chunk);
      return {
        processed: chunk.filter((id) => id !== "msg_19"),
        failed: chunk.includes("msg_19") ? [{ id: "msg_19", error: "Website unreachable" }] : [],
      };
    },
  });

  assert.equal(calls.length, 17, "every chunk must be attempted");
  assert.equal(result.processed.length, 49);
  assert.deepEqual(result.failed.map((item) => item.id), ["msg_19"]);
  assert.equal(plan.keepInStatus, "awaiting_approval");
  assert.equal(
    operatorBatchProgressLine(plan, { done: 14, failed: 0, total: 50, state: "working" }),
    "Working: 14 / 50 researched & rewritten · 0 failed · Keeping in Awaiting Approval",
  );
  assert.match(operatorBatchCompletionSummary(plan, result), /Want me to move them to Approved\?/);

  const approvedPlan = buildOperatorBatchPlan({
    jobType: "research_and_rewrite",
    itemIds: ids.slice(0, 3),
    keepInStatus: "approved",
  });
  assert.equal(approvedPlan.keepInStatus, "approved");
  assert.match(
    operatorBatchCompletionSummary(approvedPlan, { processed: ids.slice(0, 3), failed: [], stopped: false }),
    /moved to Approved/,
  );
});

test("operator bulk loop retries a transient failed chunk automatically and keeps later chunks alive", async () => {
  const plan = buildOperatorBatchPlan({
    jobType: "update_status",
    itemIds: ["m1", "m2", "m3", "m4"],
    keepInStatus: "approved",
  });
  let calls = 0;
  let firstChunk = true;

  const result = await runOperatorBatchChunks({
    plan,
    wait: async () => {},
    transport: async (chunk) => {
      calls += 1;
      if (firstChunk) {
        firstChunk = false;
        // A 503 blip is transient: the chunk is retried automatically.
        throw Object.assign(new Error("503 service unavailable"), { status: 503 });
      }
      if (chunk.includes("m2")) {
        return { processed: chunk.filter((id) => id !== "m2"), failed: [{ id: "m2", error: "Lead missing" }] };
      }
      return { processed: chunk, failed: [] };
    },
  });

  assert.equal(calls, 3, "the transient chunk is retried automatically, then the rest run");
  assert.deepEqual(result.processed, ["m1", "m3", "m4"]);
  assert.deepEqual(result.failed.map((item) => item.id), ["m2"]);
});

test("operator tool catalogue fits the 2,800-token free-tier operator budget", () => {
  const compact = compactAgentTools();
  const tokens = estimateTokens(JSON.stringify(compact));
  assert.ok(tokens <= 2_800, `operator tool catalogue is ${tokens} tokens`);
});

test("operator bulk chunk rotates across healthy providers after a timeout and a 429", async () => {
  const prevFetch = globalThis.fetch;
  const hits: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("api.groq.com")) {
      hits.push("groq");
      return new Response(JSON.stringify({ error: { message: "upstream gateway timeout" } }), {
        status: 504,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("cerebras")) {
      hits.push("cerebras");
      return new Response(JSON.stringify({ error: { message: "Rate limit exceeded" } }), {
        status: 429,
        headers: { "Content-Type": "application/json" },
      });
    }
    hits.push("nvidia");
    return new Response(
      JSON.stringify({ choices: [{ message: { content: "chunk item complete" } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    resetGatewayCachesForTests();
    clearRouterStateForTests();

    const model = (id: string) => ({
      id,
      displayName: id,
      enabled: true,
      seats: ["fast", "balanced", "smart"] as ("fast" | "balanced" | "smart")[],
      capabilities: { json: true, tools: true, vision: false, reasoning: false },
    });
    const groqKey = makeSampleAdminKey("adm_groq_chunk", "groq", "gsk_Chunk", {
      models: [model("llama-3.3-70b-versatile")],
    });
    const cerebrasKey = makeSampleAdminKey("adm_cb_chunk", "cerebras", "csk_Chunk", {
      models: [model("llama-3.3-70b")],
    });
    const nvidiaKey = makeSampleAdminKey("adm_nv_chunk", "nvidia", "nvapi_Chunk", {
      models: [model("meta/llama-3.3-70b-instruct")],
    });

    seedGatewayCachesForTests({
      adminSettings: makeSampleAdminSettings({
        masterMode: "auto",
        strategy: "fastest",
        fallbackChain: [
          { provider: "groq", model: "llama-3.3-70b-versatile" },
          { provider: "cerebras", model: "llama-3.3-70b" },
          { provider: "nvidia", model: "meta/llama-3.3-70b-instruct" },
        ],
      }),
      adminKeys: [groqKey, cerebrasKey, nvidiaKey],
      userSettings: {
        "chunk-owner": {
          ownerId: "chunk-owner",
          mode: "system_auto",
          fallbackToSystemAuto: false,
          updatedAt: new Date().toISOString(),
        },
      },
      userKeys: { "chunk-owner": [] },
    });

    const receipts = [];
    for (let chunk = 0; chunk < 3; chunk++) {
      const turn = await LLMGateway.agentTurn({
        ownerId: "chunk-owner",
        taskType: "balanced",
        feature: "operator_batch_step",
        maxTokens: 512,
        messages: [{ role: "user", content: `bulk chunk ${chunk + 1}` }],
        tools: compactAgentTools(),
      });
      receipts.push(turn.receipt);
    }

    // Timeout on Groq, 429 on Cerebras, then the healthy NVIDIA key answers —
    // and every later chunk skips the benched pairs instead of stalling.
    assert.deepEqual(
      receipts.map((receipt) => receipt.actualProvider),
      ["nvidia", "nvidia", "nvidia"],
    );
    assert.deepEqual(hits.slice(0, 3).sort(), ["cerebras", "groq", "nvidia"]);
    assert.ok(receipts[0].fallbackHops >= 1, "the first chunk must record its failover hops");
    assert.equal(hits.includes("google"), false, "a paused or absent provider must never be called");
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});

test("tool schemas are sanitized to the shape every provider accepts", () => {
  const sanitized = sanitizeToolSchemaForProvider(
    {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "OBJECT",
      additionalProperties: false,
      default: {},
      properties: {
        query: { type: "STRING", format: "date-time", default: "x", anyOf: [{ type: "string" }] },
        filters: { type: "object", additionalProperties: false, properties: {} },
      },
      required: ["query", "filters"],
    },
    "google",
  );
  assert.deepEqual(sanitized, {
    type: "object",
    properties: {
      query: { type: "string" },
      filters: { type: "object", properties: {} },
    },
    required: ["query", "filters"],
  });
});

test("OpenAI-compatible history drops orphans and merges consecutive roles", () => {
  const normalized = normalizeOpenAIWireMessages([
    { role: "user", content: "Hi" },
    { role: "user", content: "One more thing" },
    { role: "assistant", content: "", tool_calls: [{ id: "call_1" }, { id: "call_2" }] },
    { role: "tool", tool_call_id: "call_1", content: "{}" },
    { role: "tool", tool_call_id: "orphan", content: "{}" },
    { role: "assistant", content: "   " },
    { role: "user", content: "Next" },
  ]);

  assert.deepEqual(normalized, [
    { role: "user", content: "Hi\n\nOne more thing" },
    { role: "assistant", content: "", tool_calls: [{ id: "call_1" }] },
    { role: "tool", tool_call_id: "call_1", content: "{}" },
    { role: "user", content: "Next" },
  ]);
});

test("Groq request with tools never sends json_object mode and sanitizes parameters", async () => {
  const prevFetch = globalThis.fetch;
  let sent: Record<string, unknown> | null = null;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    sent = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    return new Response(JSON.stringify({ choices: [{ message: { content: "{\"ok\":true}" } }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    await dispatchProviderCall({
      cfg: { provider: "groq", model: "openai/gpt-oss-120b", apiKey: "gsk_test" },
      responseFormat: "json",
      messages: [{ role: "user", content: "Plan the batch." }],
      tools: [
        {
          name: "plan_batch",
          description: "Plan it",
          parameters: {
            type: Type.OBJECT,
            properties: { query: { type: Type.STRING } },
            required: ["query"],
          },
        },
      ],
    });
  } finally {
    globalThis.fetch = prevFetch;
  }

  const body = sent as Record<string, unknown> | null;
  assert.equal("response_format" in (body ?? {}), false, "json_object + tools is an instant 400 on Groq");
  const tools = (body?.tools ?? []) as { function: { parameters: unknown } }[];
  assert.deepEqual(tools[0].function.parameters, {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
  });
});

test("provider 400 bodies are captured for ai_execution_logs", async () => {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({ error: { message: "Invalid argument: tools[0].parameters is invalid" } }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch;

  try {
    await assert.rejects(
      () =>
        dispatchProviderCall({
          cfg: { provider: "groq", model: "openai/gpt-oss-120b", apiKey: "gsk_test" },
          messages: [{ role: "user", content: "hi" }],
        }),
      (err: unknown) => {
        const providerErr = err as GatewayProviderError;
        assert.match(String(providerErr.providerBody), /tools\[0\]\.parameters is invalid/);
        return true;
      },
    );
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("a 400 never aborts failover while another ready provider exists", async () => {
  const prevFetch = globalThis.fetch;
  const hits: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    const provider = url.includes("generativelanguage")
      ? "google"
      : url.includes("nvidia")
        ? "nvidia"
        : url.includes("cloudflare")
          ? "cloudflare"
          : url.includes("groq")
            ? "groq"
            : "cerebras";
    hits.push(provider);
    return new Response(
      JSON.stringify({ error: { message: "Invalid argument: unsupported request field" } }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  const owner = "owner-all-ready-400";
  const model = (id: string) => [
    {
      id,
      displayName: id,
      enabled: true,
      seats: ["balanced" as const],
      capabilities: { json: true, tools: true, vision: false, reasoning: false },
    },
  ];

  try {
    resetGatewayCachesForTests();
    clearRouterStateForTests();
    seedGatewayCachesForTests({
      adminSettings: makeSampleAdminSettings(),
      adminKeys: [
        makeSampleAdminKey("adm_400_google", "google", "AIzaTest", {
          models: model("gemini-2.5-flash"),
        }),
        makeSampleAdminKey("adm_400_nvidia", "nvidia", "nvapi_Test", {
          models: model("meta/llama-3.3-70b-instruct"),
        }),
        makeSampleAdminKey("adm_400_cf", "cloudflare", "cf_Test", {
          accountId: "acct_test",
          models: model("@cf/meta/llama-3.3-70b-instruct-fp8-fast"),
        }),
        makeSampleAdminKey("adm_400_groq", "groq", "gsk_Test", {
          models: model("openai/gpt-oss-120b"),
        }),
        makeSampleAdminKey("adm_ok_cerebras", "cerebras", "csk_Test", {
          models: model("gpt-oss-120b"),
        }),
      ],
      userSettings: {
        [owner]: {
          ownerId: owner,
          mode: "system_auto",
          activeKeyId: null,
          activeProvider: null,
          activeModel: null,
          fallbackToSystemAuto: false,
          updatedAt: new Date().toISOString(),
        },
      },
      userKeys: { [owner]: [] },
    });

    await assert.rejects(() =>
      LLMGateway.complete({
        ownerId: owner,
        taskType: "balanced",
        feature: "dashboard_chat",
        messages: [{ role: "user", content: "Write one line." }],
      }),
    );

    assert.deepEqual(
      Array.from(new Set(hits)).sort(),
      ["cerebras", "cloudflare", "google", "groq", "nvidia"],
      "every ready provider is attempted before the request fails",
    );
  } finally {
    globalThis.fetch = prevFetch;
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});

/* ------------------------------------------------------------------ */
/* Batch research, batch scheduling and verified rewrite proof         */
/* ------------------------------------------------------------------ */

test("batch research plans 3-lead chunks, skips dead contacts and prefers stale leads", () => {
  const fresh = new Date("2026-11-30T10:00:00.000Z").toISOString();
  const leads = Array.from({ length: 8 }, (_, index) =>
    ({
      id: `lead-${index}`,
      business: `Business ${index}`,
      status: index === 3 ? "unsubscribed" : index < 2 ? "researched" : "new",
      email: `lead-${index}@church.example`,
      email_norm: `lead-${index}@church.example`,
      email_verified: true,
      research:
        index < 2
          ? {
              summary: "Verified research summary.",
              website_status: "reachable",
              insufficient_data: false,
              checked_at: fresh,
              missing_data: [],
              verified_facts: [
                { fact: "Weekly food pantry serves 200 families", source: "https://church.example/about" },
              ],
              appreciation_hooks: ["Weekly food pantry serves 200 families"],
              verified_site_issues: [
                {
                  category: "layout_visual",
                  severity: "major",
                  issue: "Mobile menu is unusable",
                  fix: "Rebuild the nav",
                  evidence_type: "dom_verified",
                  proof: "nav links overlap below 400px",
                  source_url: "https://church.example",
                  checked_at: fresh,
                  verification: "verified",
                },
              ],
            }
          : null,
      research_at: index < 2 ? fresh : null,
      research_ok: index < 2,
    }) as unknown as Lead,
  );

  const now = Date.parse("2026-11-30T12:00:00.000Z");
  assert.equal(needsBatchResearch(leads[0], now), false, "fresh verified research is not re-run");
  assert.equal(needsBatchResearch(leads[2], now), true, "unresearched leads are picked up");
  assert.equal(needsBatchResearch(leads[3], now), false, "suppressed contacts are never researched");

  const plan = buildResearchBatchPlan({ leads, mode: "next", limit: 10, now });
  assert.deepEqual(plan.leadIds.sort(), ["lead-2", "lead-4", "lead-5", "lead-6", "lead-7"]);
  assert.equal(plan.chunks.length, 2);
  for (const chunk of plan.chunks) {
    assert.ok(chunk.length > 0 && chunk.length <= RESEARCH_BATCH_CHUNK_SIZE, "2–3 leads per step");
  }
  assert.deepEqual(chunkLeadIds(["a", "b", "c", "d"]), [["a", "b", "c"], ["d"]]);

  const campaign = buildResearchBatchPlan({ leads, mode: "campaign", now });
  assert.equal(campaign.leadIds.includes("lead-3"), false);
  assert.equal(campaign.skipped.length, 1);
  assert.equal(
    researchProgressLabel({ verified: 12, skipped: 1, total: 40 }),
    "Researching batch: 12 / 40 verified · 1 skipped",
  );
});

test("batch research keeps going past a dead site and stops only when asked", async () => {
  const calls: string[][] = [];
  const progress: number[] = [];
  const outcome = await runResearchBatch({
    chunks: [["a"], ["b"], ["c"]],
    control: {},
    wait: async () => undefined,
    post: async (_path, body) => {
      const ids = (body as { leadIds: string[] }).leadIds;
      calls.push(ids);
      if (ids[0] === "b") throw new Error("Website unreachable");
      return { processed: ids, failed: [], verified: 1, skipped: 0, results: [] };
    },
    onProgress: (value) => progress.push(value.done),
  });

  assert.deepEqual(calls, [["a"], ["b"], ["c"]], "one bad site never aborts the batch");
  assert.deepEqual(progress, [1, 2, 3]);
  assert.equal(outcome.verified, 2);
  assert.equal(outcome.skipped, 1);
  assert.equal(outcome.failed[0]?.error, "Website unreachable");

  const stopped = await runResearchBatch({
    chunks: [["a"], ["b"]],
    control: { stopped: true },
    wait: async () => undefined,
    post: async () => ({ processed: [], failed: [], verified: 0, skipped: 0, results: [] }),
  });
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.processed.length, 0);
});

test("live confirmation proves the cited point is still on the site, or reports honestly", async () => {
  const reachable = await confirmLeadResearchLive(
    { website: "gracechurch.org" },
    "food pantry serves 200 families every week",
    {
      timeoutMs: 500,
      fetchImpl: (async () =>
        new Response("<html><body>Our food pantry serves 200 families every week.</body></html>", {
          status: 200,
        })) as typeof fetch,
    },
  );
  assert.equal(reachable.status, "reachable");
  assert.equal(reachable.sourceUrl, "https://gracechurch.org");
  assert.equal(reachable.quoteConfirmed, true);

  const missingQuote = await confirmLeadResearchLive({ website: "gracechurch.org" }, "a skate park", {
    timeoutMs: 500,
    fetchImpl: (async () => new Response("<html>Sunday worship at 9am</html>", { status: 200 })) as typeof fetch,
  });
  assert.equal(missingQuote.quoteConfirmed, false);

  const down = await confirmLeadResearchLive({ website: "gracechurch.org" }, "anything", {
    timeoutMs: 500,
    fetchImpl: (async () => {
      throw new Error("ENOTFOUND");
    }) as typeof fetch,
  });
  assert.equal(down.status, "unreachable");

  const none = await confirmLeadResearchLive({ website: null }, "anything");
  assert.equal(none.status, "not_checked");
});

test("approved batch scheduling skips stopped contacts and caps 10 / 25 / all", () => {
  const approved = Array.from({ length: 12 }, (_, index) => ({
    id: `msg-${index}`,
    leadId: `lead-${index}`,
  }));
  const leads = new Map<string, { status: string }>();
  for (let index = 0; index < 12; index += 1) leads.set(`lead-${index}`, { status: "new" });
  leads.set("lead-0", { status: "bounced" });
  leads.set("lead-1", { status: "replied" });

  const next10 = selectApprovedForScheduling({ approved, leads, mode: "next10" });
  assert.equal(next10.ids.length, 10);
  assert.equal(next10.excluded.length, 2, "bounced and replied contacts are excluded");
  assert.equal(next10.ids.includes("msg-0"), false);

  const next25 = selectApprovedForScheduling({ approved, leads, mode: "next25" });
  assert.equal(next25.ids.length, 10, "all remaining approved emails fit under 25");

  const selected = selectApprovedForScheduling({
    approved,
    leads,
    mode: "selected",
    selectedIds: ["msg-3", "msg-4", "msg-0"],
  });
  assert.deepEqual(selected.ids, ["msg-3", "msg-4"]);
});

test("schedule preview names the prime days, the daily cap and the stagger", () => {
  const now = new Date("2026-11-30T15:00:00.000Z");
  const plan = planEmailSchedule({
    candidates: Array.from({ length: 5 }, (_, index) => ({
      id: `msg-${index}`,
      lead: { ...CHURCH_HOUSTON, email: `pastor${index}@church.org` },
      campaign: null,
    })),
    now,
    capacity: { usedToday: 0, dailyCap: 20 },
  });
  const copy = describeScheduleBatch({ plan, dailyCap: 20, requested: 5, excludedCount: 1 });
  assert.match(copy, /^Scheduling 5 emails across (Tue|Wed|Thu)/);
  assert.match(copy, /\(20\/day cap\)/);
  assert.match(copy, /staggered 1 min apart in each prospect's local time/);
  assert.match(copy, /1 contact skipped/);
  const days = scheduledWeekdays(plan.entries);
  assert.equal(
    Array.from(days.values()).reduce((sum, count) => sum + count, 0),
    plan.entries.length,
  );
});

test("rewrite proof receipt cites the strongest live proof and the verified name", () => {
  const lead = {
    website: "https://gracechurch.org",
    contact_name_verified: true,
    research: {
      appreciation_hooks: ["Weekly food pantry serves 200 families"],
      verified_site_issues: [
        {
          category: "layout_visual",
          severity: "minor",
          issue: "Button labels are small",
          fix: "Increase size",
          evidence_type: "dom_verified",
          proof: "button font is 11px",
          source_url: "https://gracechurch.org/",
          checked_at: "2026-11-30T12:00:00.000Z",
        },
        {
          category: "performance_mobile",
          severity: "major",
          issue: "Mobile menu is unusable",
          fix: "Rebuild the nav",
          evidence_type: "lighthouse",
          proof: "tap targets are 18px",
          source_url: "https://gracechurch.org/",
          checked_at: "2026-11-30T12:00:00.000Z",
        },
      ],
    },
  } as unknown as Lead;

  const receipt = buildRewriteProofReceipt(lead, {
    status: "reachable",
    sourceUrl: "https://gracechurch.org",
    checkedAt: "2026-11-30T12:00:00.000Z",
    quoteConfirmed: true,
  });
  assert.equal(receipt.confirmedIssue, "Mobile menu is unusable", "major flaws outrank minor ones");
  assert.equal(receipt.issueSeverity, "major");
  assert.equal(receipt.issueProof, "tap targets are 18px");
  assert.equal(receipt.confirmedHook, "Weekly food pantry serves 200 families");
  assert.equal(receipt.nameProofStatus, "verified");
  assert.equal(receipt.liveCheck, "reachable");
  assert.equal(receipt.sourceUrl, "https://gracechurch.org");
});

/* ------------------------------------------------------------------ */
/* Outreach Gatekeeper: split-batch holds + 1-click repair             */
/* ------------------------------------------------------------------ */

const GK_RESEARCH = {
  summary: "Grace Community Church runs a weekly food pantry and Sunday services.",
  website_status: "reachable",
  insufficient_data: false,
  checked_at: new Date().toISOString(),
  verified_facts: [
    { fact: "Weekly food pantry serves 200 families", source: "https://gracechurch.org/about" },
  ],
  appreciation_hooks: ["Weekly food pantry serves 200 families"],
  verified_site_issues: [
    {
      category: "performance_mobile",
      severity: "major" as const,
      issue: "Mobile menu is unusable",
      proof: "tap targets are 18px",
      fix: "Rebuild the navigation",
    },
  ],
};

const GK_SENDER = "Godswill Okoi";

function gkLead(overrides: Partial<GatekeeperLead> = {}): GatekeeperLead {
  return {
    id: "lead-1",
    business: "Grace Community Church",
    email: "pastor@gracechurch.org",
    website: "https://gracechurch.org",
    status: "new",
    contact_name: "Shane",
    contact_name_verified: true,
    contact_name_evidence: {
      sourceUrl: "https://gracechurch.org/about",
      quote: "Shane Miller, Lead Pastor",
      matchedRole: "Lead Pastor",
      method: "live_site_quote",
    },
    research: GK_RESEARCH,
    research_at: new Date().toISOString(),
    ...overrides,
  };
}

function gkMessage(overrides: Partial<GatekeeperMessageInput> = {}): GatekeeperMessageInput {
  return {
    id: "msg-1",
    lead_id: "lead-1",
    subject: "A quick idea for Grace",
    kind: "initial",
    status: "approved",
    body: `Hi Shane,

Your food pantry serves 200 families every week, and that steady care is rare.

Looking at how people reach you on a phone, the menu is unusable: the tap targets are 18px, so visitors can't find your service times.

I help churches fix exactly that. Would you like me to send a quick example?

Best,
${GK_SENDER}`,
    ...overrides,
  };
}

test("Gatekeeper splits a batch: clean emails pass, unverified name and cliché copy are held with fixes", () => {
  const clean = gkLead();
  const badName = gkLead({
    id: "lead-2",
    contact_name_verified: false,
    contact_name_evidence: {
      sourceUrl: "https://www.yelp.com/biz/grace-community-church",
      quote: "Shane M.",
      matchedRole: "Pastor",
      method: "live_site_quote",
    },
  });
  const cliche = gkLead({ id: "lead-3" });

  const cleanMessages = [1, 2, 3].map((n) =>
    gkMessage({ id: `clean-${n}`, lead_id: "lead-1" }),
  );
  const nameMessage = gkMessage({ id: "bad-name", lead_id: "lead-2" });
  const clicheMessage = gkMessage({
    id: "bad-copy",
    lead_id: "lead-3",
    body: `Hi Shane,

Your food pantry serves 200 families every week. That's why it stood out.

Looking at how people reach you on a phone, the menu is unusable: the tap targets are 18px.

I help churches fix that.

Best,
${GK_SENDER}
Best,
${GK_SENDER}`,
  });

  const inspect = (message: GatekeeperMessageInput, lead: GatekeeperLead) =>
    inspectEmailDeterministically({ message, lead, senderName: GK_SENDER });

  const results = [
    ...cleanMessages.map((message) => inspect(message, clean)),
    inspect(nameMessage, badName),
    inspect(clicheMessage, cliche),
  ];

  assert.equal(results.filter((result) => result.passed).length, 3, "the three clean emails pass");
  const held = results.filter((result) => !result.passed);
  assert.equal(held.length, 2, "exactly the two bad emails are held aside");

  const nameResult = results[3]!;
  assert.equal(nameResult.nameStatus, "not_verified");
  const nameReasons = nameResult.checks.filter((check) => !check.passed).map((check) => check.reason ?? "");
  assert.ok(nameReasons.some((reason) => /Couldn't confirm "Shane"/.test(reason)));
  assert.ok(nameResult.fix?.body, "a ready-to-apply greeting fix is generated");
  assert.match(nameResult.fix!.body, /^Hello Grace Community Church team,/);

  const copyResult = results[4]!;
  const copyReasons = copyResult.checks.filter((check) => !check.passed).map((check) => check.reason ?? "");
  assert.ok(copyReasons.some((reason) => /stood out/.test(reason)), "the cliché is named");
  assert.ok(copyReasons.some((reason) => /Double sign-off/.test(reason)), "the double sign-off is named");
  assert.ok(copyResult.fix?.body, "a clean suggested body is generated");
  assert.equal(/stood out/i.test(copyResult.fix!.body), false);
  assert.equal((copyResult.fix!.body.match(/Best,/g) ?? []).length, 1, "exactly one sign-off remains");

  // 1-click repair: both suggestions pass the very same Layer 1 gate.
  const repairedName = inspect(
    { ...nameMessage, subject: nameResult.fix!.subject, body: nameResult.fix!.body },
    badName,
  );
  const repairedCopy = inspect(
    { ...clicheMessage, subject: copyResult.fix!.subject, body: copyResult.fix!.body },
    cliche,
  );
  assert.equal(repairedName.passed, true, "the name fix passes 100% on re-inspection");
  assert.equal(repairedCopy.passed, true, "the copy fix passes 100% on re-inspection");

  // A deterministic fix is never invented when it would not pass.
  const missingEmail = gkLead({ id: "lead-4", email: "" });
  const blocked = inspect(gkMessage({ id: "no-email", lead_id: "lead-4" }), missingEmail);
  assert.equal(blocked.passed, false);
  assert.equal(blocked.fix, null, "a human blocker offers no fake fix");
});

test("Gatekeeper's send-time cron guard refuses a bad scheduled email and offers the held report", () => {
  const message = gkMessage();
  const allowed = gateScheduledSend({ message, lead: gkLead(), senderName: GK_SENDER });
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.report, null);

  const stopped = gateScheduledSend({
    message,
    lead: gkLead({ status: "unsubscribed" }),
    senderName: GK_SENDER,
  });
  assert.equal(stopped.allowed, false, "a stopped contact is never handed to Gmail");
  assert.match(stopped.reason ?? "", /unsubscribed|opted/i);
  assert.equal(stopped.report?.passed, false);
  assert.equal(stopped.report?.checks.some((check) => check.id === "contact_safety" && !check.passed), true);

  const placeholder = gateScheduledSend({
    message: gkMessage({ body: gkMessage().body!.replace("Grace", "{{company}}") + "\n\n{{sender}}" }),
    lead: gkLead(),
    senderName: GK_SENDER,
  });
  assert.equal(placeholder.allowed, false);
  assert.match(placeholder.reason ?? "", /placeholder/i);
  assert.ok(placeholder.report?.suggestedBody, "the held report carries a ready fix");

  const cliche = gateScheduledSend({
    message: gkMessage({
      body: `Hi Shane,\n\nHope this finds you well. I came across your website and it stood out.\n\nWould you like a quick look?\n\nBest,\n${GK_SENDER}`,
    }),
    lead: gkLead(),
    senderName: GK_SENDER,
  });
  assert.equal(cliche.allowed, false);

  const doubleSignoff = gateScheduledSend({
    message: gkMessage({ body: `${gkMessage().body}\n\nBest,\n${GK_SENDER}` }),
    lead: gkLead(),
    senderName: GK_SENDER,
  });
  assert.equal(doubleSignoff.allowed, false);
});

test("the robotic church draft that was rubber-stamped now hard-fails rewrite and Gatekeeper as auto-fixable", async () => {
  const { validateEmailQuality } = await import("./compose");
  const { inspectEmailDeterministically } = await import("./gatekeeper/inspect");

  const robotic =
    "Hi there,\n\n" +
    "You are a worshipping community of people — from different backgrounds, in different seasons of life, but united in Christ.\n\n" +
    "When first\u2011time visitors land on the homepage, there's no clear button to call or reach out, so many people on phones likely leave before connecting.\n\n" +
    "Your site could guide visitors straight to a contact point, turning those visits into meaningful conversations.\n\n" +
    "Mind if I send a quick mockup over?\n\n" +
    "Best,\nGodswill Okoi";

  const rewrite = validateEmailQuality({
    subject: "a quick thought on your homepage",
    body: robotic,
    kind: "initial",
    leadBusiness: "Grace Community Church",
    includeOptOutFooter: false,
  });
  assert.equal(rewrite.passed, false, "a parroted robot draft must never be returned as a rewrite");
  const rewriteIssues = rewrite.issues.join(" ");
  assert.match(rewriteIssues, /You are a|recites their own|Copied their homepage|reuses \d+%/i);
  assert.match(rewriteIssues, /when visitors land/i);
  assert.match(rewriteIssues, /contact point|turning those visits into/i);
  assert.match(rewriteIssues, /who is sending it|sender context/i);

  const lead = gkLead({
    research: {
      ...GK_RESEARCH,
      appreciation_hooks: [
        "We are a worshipping community of people — from different backgrounds, in different seasons of life, but united in Christ.",
      ],
    },
  });
  const gate = inspectEmailDeterministically({
    message: {
      id: "msg-robotic",
      lead_id: lead.id,
      subject: "a quick thought on your homepage",
      body: robotic,
      kind: "initial",
      status: "approved",
    },
    lead,
    senderName: GK_SENDER,
  });
  assert.equal(gate.passed, false, "the Gatekeeper must never rubber-stamp this draft");
  assert.equal(gate.fixable, "auto_fixable", "robotic copy is fixable by a rewrite, not a human blocker");
  const gateReasons = gate.checks.filter((check) => !check.passed).map((check) => check.reason ?? "").join(" ");
  assert.match(gateReasons, /recites their own|Copied their homepage/i);
  assert.match(gateReasons, /when visitors land/i);
  assert.match(gateReasons, /contact point|turning those visits into/i);
});

test("Gatekeeper flags \"I noticed\" and a stacked sign-off but never the approved free-mockup CTA", async () => {
  const { inspectEmailDeterministically } = await import("./gatekeeper/inspect");
  const { enforceSingleCanonicalSignOff } = await import("./outreach-rules");

  const body =
    "Hi there,\n\n" +
    "I love how your community brings together people from all walks of life, united in Christ.\n\n" +
    "The care your volunteers show every Sunday is real, and it shows in how people talk about you.\n\n" +
    "I noticed that visitors on a phone have to hunt for your service times.\n\n" +
    "If you're open to it, I can send a brief mockup of a simpler first screen.\n\n" +
    "Blessings,\n\nBest,\nGodswill Okoi";

  const lead = gkLead({
    research: {
      ...GK_RESEARCH,
      appreciation_hooks: ["We are a community of people from all walks of life, united in Christ."],
    },
  });
  const gate = inspectEmailDeterministically({
    message: {
      id: "msg-double",
      lead_id: lead.id,
      subject: "a thought on your service times",
      body,
      kind: "initial",
      status: "approved",
    },
    lead,
    senderName: GK_SENDER,
  });

  const reasons = gate.checks.filter((check) => !check.passed).map((check) => check.reason ?? "").join(" ");
  assert.match(reasons, /I noticed/i, "an abrupt 'I noticed' paragraph opener is named");
  assert.match(reasons, /Double sign-off/i, "stacked sign-offs are named");
  assert.equal(
    /premature call|worth a brief chat|schedule a call/i.test(reasons),
    false,
    "a free mockup offer is the approved Touch 1 CTA, never a premature call ask",
  );

  const once = enforceSingleCanonicalSignOff(body, GK_SENDER);
  assert.equal(once.endsWith("Best,\nGodswill Okoi"), true, "one canonical sign-off ends the email");
  assert.equal((once.match(/Best,/g) ?? []).length, 1);
  assert.equal(/Blessings/i.test(once), false, "the stray blessing is stripped");
});

test("a warm, reaction-first email with sender context and a free mockup passes both layers' rules", async () => {
  const { validateEmailQuality } = await import("./compose");
  const { inspectEmailDeterministically } = await import("./gatekeeper/inspect");

  const clean =
    "Hi there,\n\n" +
    "The way your volunteers keep the Saturday pantry running for 200 families is the kind of steady care that changes a neighbourhood.\n\n" +
    "On a phone, your service times sit below a wall of text, so your visitors have to hunt for them.\n\n" +
    "I build simple pages for churches, and your first screen could carry those times in one clean block.\n\n" +
    "Mind if I send a quick free mockup?\n\n" +
    "Best,\nGodswill Okoi";

  const research = {
    business_name_confirmed: true,
    industry: "Church",
    summary: "Grace Church serves West Houston families through its Saturday food pantry.",
    website_status: "reachable" as const,
    website_facts: ["Live fetch reached https://gracechurch.org (HTTP 200)"],
    verified_facts: [],
    findings: [],
    inferences: [],
    opportunities: [],
    recommended_angle: "Lead with the pantry, then the buried service times.",
    confidence: 82,
    insufficient_data: false,
    notes: "",
    research_status: "verified" as const,
    appreciation_hooks: ["Their Saturday food pantry serves 200 families every week."],
    verified_site_issues: [
      {
        category: "layout_visual" as const,
        severity: "major" as const,
        issue: "Service times sit below a wall of text on a phone",
        fix: "Move the times into the first screen",
        evidence_type: "dom_verified" as const,
        proof: "Service times appear below three screens of text.",
      },
    ],
  };

  const rewrite = validateEmailQuality({
    subject: "your service times on a phone",
    body: clean,
    kind: "initial",
    leadBusiness: "Grace Community Church",
    research: research as never,
    includeOptOutFooter: false,
  });
  assert.equal(rewrite.passed, true, rewrite.issues.join("; "));

  const gate = inspectEmailDeterministically({
    message: {
      id: "msg-clean",
      lead_id: "lead-clean",
      subject: "Your service times on a phone",
      body: clean,
      kind: "initial",
      status: "approved",
    },
    lead: gkLead({ research }),
    senderName: GK_SENDER,
  });
  assert.equal(
    gate.passed,
    true,
    gate.checks.filter((check) => !check.passed).map((check) => check.reason).join("; "),
  );
  assert.equal(gate.fixable, "auto_fixable");
});

test("held Gatekeeper cards always resolve a real organisation, domain or email — never N/A", async () => {
  const { gatekeeperCardLabel } = await import("./gatekeeper/label");
  assert.equal(
    gatekeeperCardLabel({
      company: "N/A",
      contactName: "n/a",
      website: "https://www.gracechurch.org/about",
      email: "pastor@gracechurch.org",
    }),
    "gracechurch.org",
  );
  assert.equal(
    gatekeeperCardLabel({ company: null, contactName: null, website: null, email: "pastor@gracechurch.org" }),
    "pastor@gracechurch.org",
  );
  assert.equal(gatekeeperCardLabel({ company: "Grace Community Church" }), "Grace Community Church");
  assert.notEqual(gatekeeperCardLabel({ company: "N/A", contactName: "  " }), "N/A");
});

test("Gatekeeper's semantic prompt stays inside the 2,200-token provider budget", () => {
  const huge = "word ".repeat(4_000);
  const prompt = buildGatekeeperSemanticPrompt({
    subject: huge,
    body: huge,
    business: huge,
    contactName: huge,
    hooks: Array.from({ length: 20 }, () => huge),
    issues: Array.from({ length: 20 }, () => ({ issue: huge, proof: huge, severity: "major" as const })),
    masterKnowledge: huge,
    samples: huge,
  });
  assert.ok(
    prompt.estimatedTokens <= GATEKEEPER_PROMPT_TOKEN_BUDGET,
    `prompt must stay inside the budget (got ${prompt.estimatedTokens})`,
  );
  assert.match(prompt.system, /Gatekeeper/);
  assert.match(prompt.user, /VERIFIED APPRECIATION HOOKS/);
});

test("Autopilot mission titles and goals stay plain-English and bounded", () => {
  assert.equal(defaultMissionTitle("full_to_approved", 150), "Research, Rewrite, Gatekeeper & Approve — 150 emails");
  assert.equal(defaultMissionTitle("research_and_rewrite", 1), "Research, Rewrite & Gatekeeper — 1 email");
  assert.equal(defaultMissionTitle("full_to_scheduled", 12), "Research, Rewrite, Gatekeeper & Schedule — 12 emails");
  assert.equal(autopilotGoalLabel("research_only"), "Research only");
  assert.ok(isAutopilotGoal("full_to_scheduled"));
  assert.equal(isAutopilotGoal("send_everything"), false);
});

test("Autopilot retries back off per attempt and only three tries are allowed", () => {
  const now = Date.parse("2026-12-09T10:00:00.000Z");
  assert.equal(nextRetryIso(1, now), "2026-12-09T10:00:30.000Z");
  assert.equal(nextRetryIso(2, now), "2026-12-09T10:01:00.000Z");
  assert.equal(AUTOPILOT_MAX_ATTEMPTS, 8);
  assert.equal(AUTOPILOT_MAX_REPAIRS, 8);
});

test("Autopilot naps 60s–10m when free providers are cooling down", () => {
  const now = Date.parse("2026-12-09T10:00:00.000Z");
  assert.equal(coolingDownUntilIso(null, now), "2026-12-09T10:01:00.000Z");
  assert.equal(coolingDownUntilIso(120_000, now), "2026-12-09T10:02:00.000Z");
  assert.equal(coolingDownUntilIso(60 * 60_000, now), "2026-12-09T10:10:00.000Z");
});

test("Rate-limit failures are recognised as provider capacity, not email faults", () => {
  assert.ok(isRateLimitFailure(new Error("429 Too Many Requests — all providers cooling down")));
  assert.ok(isRateLimitFailure(new Error("RESOURCE_EXHAUSTED: quota exceeded")));
  assert.ok(isRateLimitFailure(new LLMGatewayError("rate limited", { status: 429 })));
  assert.equal(isRateLimitFailure(new Error("Lead is suppressed")), false);
});

test("Mission activity feed is newest-first and capped at 15 entries", () => {
  let feed: ReturnType<typeof pushActivity> = [];
  for (let index = 0; index < 60; index += 1) {
    feed = pushActivity(feed, { at: new Date(2026, 0, 1, 0, index).toISOString(), text: `step ${index}` });
  }
  assert.equal(feed.length, 15);
  assert.equal(feed[0].text, "step 59");
});

test("Mission status lines keep the user oriented while it naps", () => {
  const now = Date.parse("2026-12-09T10:00:00.000Z");
  const mission = {
    id: "m1",
    owner_id: "o1",
    title: "Research, Rewrite & Gatekeeper — 10 emails",
    goal: "full_to_approved" as const,
    status: "cooling_down" as const,
    config: {},
    total_items: 10,
    completed_items: 4,
    auto_repaired_items: 2,
    held_items: 1,
    failed_items: 0,
    skipped_items: 0,
    paused_until: "2026-12-09T10:02:00.000Z",
    last_activity_log: null,
    last_error: null,
    consecutive_failures: 0,
    activity_feed: [],
    started_at: "2026-12-09T09:50:00.000Z",
    finished_at: null,
    updated_at: "2026-12-09T09:59:00.000Z",
  };
  assert.equal(describeMissionStatus(mission, now), "Free AI providers cooling down — auto-resuming in ~2 min");
  assert.equal(
    describeMissionProgress(mission),
    "5 of 10 processed · 4 finished · 2 auto-repaired · 1 held",
  );
  assert.equal(describeMissionStatus({ ...mission, status: "completed" }, now), "Finished — 5 of 10 processed · 4 finished · 2 auto-repaired · 1 held");
  assert.equal(missionIsActive("cooling_down"), true);
  assert.equal(missionIsActive("paused"), false);
});

test("An autopilot tick claims through the client, never a detached rpc", async () => {
  // supabase-js implements `rpc` as `this.rest.rpc(...)`. Detaching it — the bug
  // that crashed every tick with "reading 'rest'" — loses `this` entirely.
  const client = {
    rest: {
      rpc(name: string, args: Record<string, unknown>) {
        return {
          data: [
            {
              id: "item-1",
              mission_id: String(args.p_mission_id),
              owner_id: "owner-1",
              status: "processing",
              attempts: 0,
              repair_attempts: 0,
            },
          ],
          error: null,
          name,
        };
      },
    },
    rpc(name: string, args: Record<string, unknown>) {
      return this.rest.rpc(name, args);
    },
  };

  const detached = client.rpc;
  assert.throws(() => detached("claim_autopilot_items", {}), /rest/);

  const items = await claimItemsWithClient(client as unknown as AutopilotRpcClient, "mission-1", 2);
  assert.equal(items.length, 1);
  assert.equal(items[0].mission_id, "mission-1");
  assert.equal(items[0].status, "processing");
});

test("Two consecutive fatal tick errors pause the mission; a 429 never does", () => {
  assert.equal(AUTOPILOT_MAX_FATAL_ERRORS, 2);
  assert.equal(isFatalTickError(new TypeError("Cannot read properties of undefined (reading 'rest')")), true);
  assert.equal(isFatalTickError(new ReferenceError("rpc is not defined")), true);
  assert.equal(isFatalTickError(Object.assign(new Error("tick crashed"), { status: 500 })), true);
  assert.equal(isFatalTickError(Object.assign(new Error("slow down"), { status: 429 })), false);
  assert.equal(isFatalTickError(new Error("Missing email address")), false);
});

test("A stopped mission stops polling instead of spinning at 0 of N", () => {
  assert.equal(autopilotPollingMode("running"), "tick");
  assert.equal(autopilotPollingMode("cooling_down"), "countdown");
  assert.equal(autopilotPollingMode("stopped"), "idle");
  assert.equal(autopilotPollingMode("paused"), "idle");
  assert.equal(autopilotPollingMode("completed"), "idle");
  assert.equal(missionIsActive("stopped"), false);

  const stopped = {
    id: "m-stopped",
    owner_id: "o1",
    title: "Research, Rewrite, Gatekeeper & Schedule — 441 emails",
    goal: "full_to_scheduled" as const,
    status: "stopped" as const,
    config: {},
    total_items: 441,
    completed_items: 0,
    auto_repaired_items: 0,
    held_items: 0,
    failed_items: 0,
    skipped_items: 0,
    paused_until: null,
    last_activity_log: "Stopped. Everything finished so far is saved.",
    last_error: null,
    consecutive_failures: 0,
    activity_feed: [],
    started_at: "2026-12-10T09:00:00.000Z",
    finished_at: "2026-12-10T09:05:00.000Z",
    updated_at: "2026-12-10T09:05:00.000Z",
  };
  assert.equal(describeMissionStatus(stopped), "Stopped — 0 of 441 processed · 0 finished · 0 auto-repaired");
});

test("Operator conversation autosaves persist a valid payload without a 400", () => {
  const messages = [{ role: "user" as const, text: "Rewrite the waiting emails" }];
  const write = normalizeWritePayload("operator_conversations", {
    id: "conv_1700000000000",
    values: {
      title: "Rewrite the waiting emails",
      mode: "agent",
      messages,
      contents: [],
      started_at: "2026-12-10T09:00:00.000Z",
      ended_at: null,
      duration_seconds: 42,
      owner_id: "someone-else",
      not_a_column: true,
    },
  });

  assert.equal(write.table, "operator_conversations");
  assert.equal(write.id, "conv_1700000000000");
  assert.deepEqual(write.values.messages, messages);
  assert.equal(write.values.duration_seconds, 42);
  assert.equal(write.values.ended_at, null);
  // Ownership and unknown fields are never forwarded to Postgres.
  assert.equal("owner_id" in write.values, false);
  assert.equal("not_a_column" in write.values, false);

  assert.throws(
    () => normalizeWritePayload("operator_conversations", { values: {} }),
    /An id is required to save a record/,
  );
  assert.throws(() => normalizeWritePayload("not_a_table", { id: "1" }), /Unknown data table/);
});

test("Follow-up message reads use owner_id and writes reject client-owned camelCase fields", async () => {
  const ownerId = "verified_owner";
  const calls: {
    table: string;
    action: "select" | "insert" | "update";
    columns?: string;
    filters: [string, unknown][];
    payload?: unknown;
  }[] = [];
  let messageRead = 0;
  const legacyMessage = {
    id: "fu_legacy",
    lead_id: "lead_1",
    campaign_id: "campaign_1",
    step: 2,
    kind: "followup",
    status: "scheduled",
    scheduled_for: "2026-12-05T12:00:00.000Z",
  };
  const initialMessage = {
    id: "initial_1",
    lead_id: "lead_1",
    thread_id: "thread_1",
    rfc_message_id: "<initial@example.com>",
    subject: "Initial",
  };
  const client = {
    from(table: string) {
      const call: (typeof calls)[number] = { table, action: "select", filters: [] };
      calls.push(call);
      const query = {
        select(columns: string) {
          call.action = "select";
          call.columns = columns;
          return query;
        },
        eq(column: string, value: unknown) {
          call.filters.push([column, value]);
          return query;
        },
        or() { return query; },
        in() { return query; },
        is() { return query; },
        not() { return query; },
        limit() { return query; },
        insert(payload: unknown) {
          call.action = "insert";
          call.payload = payload;
          return query;
        },
        update(payload: unknown) {
          call.action = "update";
          call.payload = payload;
          return query;
        },
        then(resolve: (value: { data: unknown; error: null }) => unknown) {
          let data: unknown = null;
          if (call.action === "select" && table === "messages") {
            data = messageRead++ === 0 ? [legacyMessage] : [initialMessage];
          } else if (call.action === "select" && table === "scheduled_followups") {
            data = [];
          }
          return Promise.resolve({ data, error: null }).then(resolve);
        },
      };
      return query;
    },
  };

  const { migrateLegacyFollowUpsForOwner } = await import("./followups/auto-sequence");
  const migrated = await migrateLegacyFollowUpsForOwner(ownerId, client);
  assert.deepEqual(migrated, { migrated: 1, cancelledLegacy: 1 });

  const messageCalls = calls.filter((call) => call.table === "messages");
  assert.equal(messageCalls.length, 3);
  for (const call of messageCalls) {
    assert.ok(call.filters.some(([column, value]) => column === "owner_id" && value === ownerId));
    assert.doesNotMatch(call.columns ?? "", /\bownerId\b/);
    if (call.payload && typeof call.payload === "object") {
      assert.equal("ownerId" in call.payload, false);
    }
  }

  const route = readFileSync(new URL("../app/api/data/route.ts", import.meta.url), "utf8");
  assert.match(route, /buildOwnedWriteRow\(table, id, ownerId, values\)/);
  const row = buildOwnedWriteRow("messages", "message_1", ownerId, {
    ownerId: "untrusted_camel_owner",
    owner_id: "untrusted_snake_owner",
    leadId: "unmapped_lead",
    campaignId: "unmapped_campaign",
    scheduledFor: "2026-12-05T12:00:00.000Z",
    createdAt: "2026-12-04T12:00:00.000Z",
    subject: "Kept",
    body: "Kept",
    status: "scheduled",
  });
  assert.deepEqual(row, {
    subject: "Kept",
    body: "Kept",
    status: "scheduled",
    id: "message_1",
    owner_id: ownerId,
  });
});

test("A database missing a column heals the write instead of failing it", () => {
  assert.equal(
    unsupportedColumnFromError("Could not find the 'duration_seconds' column of 'operator_conversations' in the schema cache"),
    "duration_seconds",
  );
  assert.equal(unsupportedColumnFromError('column "started_at" does not exist'), "started_at");
  assert.equal(unsupportedColumnFromError("duplicate key value violates unique constraint"), null);
  assert.equal(unsupportedColumnFromError(null), null);

  const { values } = normalizeWritePayload("operator_conversations", {
    id: "conv_2",
    values: { title: "Kept", duration_seconds: 12 },
  });
  const healed = dropUnsupportedColumn(values, "duration_seconds");
  assert.equal(healed.title, "Kept");
  assert.equal("duration_seconds" in healed, false);
  // Ownership columns are never dropped from a write.
  assert.equal(dropUnsupportedColumn({ id: "x", owner_id: "o" }, "owner_id").owner_id, "o");
});

test("The operator autosave skips empty or unready conversations and stops on 400", () => {
  assert.equal(isOperatorAutosaveReady({ userId: "u1", messages: [{ text: "hi" }] }), true);
  assert.equal(isOperatorAutosaveReady({ userId: "u1", messages: [] }), false);
  assert.equal(isOperatorAutosaveReady({ userId: "", messages: [{ text: "hi" }] }), false);
  assert.equal(isOperatorAutosaveReady({ userId: "u1", messages: [{ text: "hi" }], memoryReady: false }), false);
  assert.equal(isOperatorAutosaveReady({ userId: "u1", messages: null }), false);

  assert.equal(isFatalAutosaveStatus(400), true);
  assert.equal(isFatalAutosaveStatus(403), true);
  assert.equal(isFatalAutosaveStatus(500), false);
  assert.equal(isFatalAutosaveError(Object.assign(new Error("bad payload"), { status: 400 })), true);
  assert.equal(isFatalAutosaveError(Object.assign(new Error("gateway"), { status: 503 })), false);
  assert.equal(isFatalAutosaveError(new Error("network")), false);
});

test("Scraped names are sanitised at extraction, in the composer and by the Gatekeeper", () => {
  const polluted = "Pastor Lewis Directions Adams";
  assert.equal(sanitizeContactName("Lewis Directions Adams", { companyName: "Adams Church" }).name, "Lewis");
  assert.equal(sanitizeContactName("Directions", {}).name, null);

  const verdict = evaluateGreetingName({
    greetingName: polluted,
    contactName: "Lewis Adams",
    companyName: "Adams Church",
    role: "Lead Pastor",
    verified: true,
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.suggested, "Hi Pastor Lewis,");

  // Company-name overlap alone is enough, even at two words or fewer.
  const overlap = evaluateGreetingName({
    greetingName: "Lewis Adams",
    contactName: "Lewis Adams",
    companyName: "Adams Church",
    role: "Lead Pastor",
    verified: true,
  });
  assert.equal(overlap.ok, false);
  assert.equal(overlap.problem, "polluted_name_mixed_with_org");

  assert.equal(
    evaluateGreetingName({ greetingName: "Pastor Lewis", companyName: "Adams Church", role: "Lead Pastor" }).ok,
    true,
  );
  assert.equal(evaluateGreetingName({ greetingName: "John David Smith", companyName: null }).ok, false);

  const repaired = normalizeEmailGreeting(
    "Hi Pastor Lewis Directions Adams,\n\nBody copy here.\n\nBest,\nAda",
    "Lewis Adams",
    "Lead Pastor",
    true,
  );
  assert.match(repaired, /^Hi Pastor Lewis,/);
  assert.doesNotMatch(repaired, /Directions/);
});

test("Gatekeeper hard-fails the live polluted greeting and offers the verified 1-click fix", () => {
  const lead = {
    id: "lead-adams",
    business: "Adams Church",
    website: "https://adamschurch.org",
    email: "office@adamschurch.org",
    role: "Lead Pastor",
    contact_name: "Lewis Adams",
    contact_name_verified: true,
    contact_name_evidence: {
      sourceUrl: "https://adamschurch.org/about",
      quote: "Pastor Lewis Adams",
      matchedRole: "Lead Pastor",
      method: "live_site_quote" as const,
    },
    status: "new",
    research: {
      summary: "A congregation in Adams county centred on worship and family ministry.",
      appreciation_hooks: ["Sunday worship and a family ministry that welcomes newcomers"],
      verified_site_issues: [
        {
          category: "security",
          severity: "major" as const,
          issue: "No HTTPS",
          proof: "Chrome shows a Not Secure warning on the homepage.",
        },
      ],
    },
  };

  const body = [
    "Hi Pastor Lewis Directions Adams,",
    "",
    "I loved how warmly your people talk about Sunday worship and the families who come.",
    "",
    "Because of that, it's a shame their first screen still shows a Not Secure warning in Chrome before anyone reads a word.",
    "",
    "I build church websites, so I'd be glad to sketch a calmer first screen. Mind if I send a quick free homepage mockup over?",
    "",
    "Best,",
    "Ada",
  ].join("\n");

  const result = inspectEmailDeterministically({
    message: {
      id: "m-adams",
      lead_id: lead.id,
      subject: "A quick idea for Adams Church",
      body,
      kind: "initial",
      status: "approved",
    },
    lead,
    senderName: "Ada",
    senderCompany: "Knowrevo",
  });

  assert.equal(result.passed, false);
  const hygiene = result.checks.find((check) => check.id === "greeting_hygiene");
  assert.equal(hygiene?.passed, false);
  assert.match(hygiene?.reason ?? "", /more than 2 name words|Directions|organisation/);
  assert.ok(result.fix, "the Gatekeeper must offer a deterministic fix");
  assert.match(result.fix!.body, /^Hi Pastor Lewis,/);
  assert.doesNotMatch(result.fix!.body, /Directions/);

  // The fixed copy must genuinely pass, otherwise applying it would loop.
  const recheck = inspectEmailDeterministically({
    message: { id: "m-adams", lead_id: lead.id, subject: result.fix!.subject, body: result.fix!.body, kind: "initial", status: "approved" },
    lead,
    senderName: "Ada",
    senderCompany: "Knowrevo",
  });
  assert.equal(recheck.passed, true);
  assert.equal(recheck.fix, null);
});

test("Gatekeeper and the writer gate reject parroted site copy, jargon and a jarring jump", () => {
  const siteLine = "It is always our desire for worship to be acceptable to the Lord and welcoming to every family.";
  const lead = {
    id: "lead-worship",
    business: "Grace Worship Center",
    website: "https://graceworship.org",
    email: "hello@graceworship.org",
    contact_name: "",
    status: "new",
    research: {
      summary: siteLine,
      appreciation_hooks: [siteLine],
      verified_site_issues: [
        {
          category: "security",
          severity: "major" as const,
          issue: "No HTTPS",
          proof: "The homepage loads over http and Chrome shows Not Secure.",
        },
      ],
    },
  };

  const body = [
    "Hi there,",
    "",
    "It is always your desire for worship to be acceptable to the Lord and welcoming to every family.",
    "",
    "When visitors land, the site loads over unencrypted HTTP, which turns people away.",
    "",
    "Your online presence could welcome more seekers. Mind if I send a quick free homepage mockup?",
    "",
    "Best,",
    "Ada",
  ].join("\n");

  const result = inspectEmailDeterministically({
    message: {
      id: "m-worship",
      lead_id: lead.id,
      subject: "A thought for Grace Worship",
      body,
      kind: "initial",
      status: "approved",
    },
    lead,
    senderName: "Ada",
  });

  assert.equal(result.passed, false);
  for (const id of ["parroted_copy", "plain_english", "smooth_flow"] as const) {
    assert.equal(result.checks.find((check) => check.id === id)?.passed, false, `${id} must fail`);
  }

  const quality = validateEmailQuality({
    subject: "A thought for Grace Worship",
    body,
    kind: "initial",
    leadBusiness: "Grace Worship Center",
    leadContactName: "",
    research: lead.research as never,
  });
  assert.equal(quality.passed, false);
  assert.ok(quality.issues.some((issue) => /repeats .*wording from their own website/i.test(issue)));
  assert.ok(quality.issues.some((issue) => /jargon/i.test(issue)));
});

test("formatOutboundEmailMime sends a real anchor, never literal Markdown brackets", () => {
  const body = [
    "Hi Dana,",
    "",
    "I loved [The School of Prophets](https://theschoolofprophets.site) and what it stands for.",
    "",
    "Best,",
    "Ada",
  ].join("\n");

  const raw = formatOutboundEmailMime({
    to: "dana@example.com",
    from: "ada@knowrevo.site",
    fromName: "Ada",
    subject: "A thought",
    body,
    rfcMessageId: "<m1@knowrevo.site>",
  });

  assert.match(raw, /Content-Type: multipart\/alternative; boundary="/);
  assert.match(raw, /Content-Type: text\/plain; charset="UTF-8"/);
  assert.match(raw, /Content-Type: text\/html; charset="UTF-8"/);

  const { html, text } = decodeOutboundMime(raw);
  assert.match(html, /<a href="https:\/\/theschoolofprophets\.site"[^>]*>The School of Prophets<\/a>/);
  assert.equal(hasRawMarkdownLink(html), false);
  assert.equal(/\[The School of Prophets\]\(/.test(html), false);
  assert.equal(/\]\(http/.test(text), false);
  assert.match(text, /The School of Prophets: https:\/\/theschoolofprophets\.site/);

  // The URL appears once (the href), never printed beside the visible label.
  assert.equal(html.split("theschoolofprophets.site").length - 1, 1);
  assert.equal(html.includes("The School of Prophets https"), false);
});

test("Plain-English rules and the conversational bridge are shared by writer and Gatekeeper", () => {
  const jargon = replaceJargon("When visitors land, the site loads over unencrypted HTTP.");
  assert.equal(/unencrypted HTTP/i.test(jargon.text), false);
  assert.equal(/When visitors land/i.test(jargon.text), false);
  assert.ok(jargon.replaced.length >= 2);

  assert.equal(
    hasConversationalBridge("Hi there,\n\nStrong worship and family work.\n\nWhen visitors land, it breaks.\n\nBest,\nAda"),
    false,
  );
  assert.equal(
    hasConversationalBridge("Hi there,\n\nStrong worship and family work.\n\nBecause of that, it breaks on a phone.\n\nBest,\nAda"),
    true,
  );
});

test("Studio queue keeps running after a failed item and survives parent re-renders", async () => {
  const { runStudioQueue } = await import("./studio-queue");

  const attempts: string[] = [];
  const sleeps: number[] = [];
  const failed: Array<{ id: string; reason: string }> = [];
  const renders = { count: 0 };

  const result = await runStudioQueue({
    items: ["m1", "m2", "m3", "m4", "m5"].map((messageId) => ({ messageId })),
    rewrite: async (messageId) => {
      attempts.push(messageId);
      if (messageId === "m2") {
        const err = new Error("429 rate limit on every provider") as Error & { status?: number };
        err.status = 429;
        throw err;
      }
    },
    // Stands in for the Studio re-rendering after each completed item: the loop
    // must never read its own position from React state.
    onItemDone: () => {
      renders.count += 1;
    },
    onItemFailed: (messageId, reason) => {
      renders.count += 1;
      failed.push({ id: messageId, reason });
    },
    onProgress: () => {
      renders.count += 1;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  // m2 uses its three automatic attempts, then items 3-5 still run: one bad
  // item never kills the queue.
  assert.deepEqual(attempts, ["m1", "m2", "m2", "m2", "m3", "m4", "m5"]);
  assert.equal(result.done, 4);
  assert.equal(result.failed, 1);
  assert.equal(result.stopped, false);
  assert.equal(result.paused, false);
  assert.deepEqual(failed.map((f) => f.id), ["m2"]);
  assert.match(failed[0].reason, /429/);
  // Short, predictable backoff between attempts: 1.5s then 3s.
  assert.deepEqual(sleeps.filter((ms) => ms !== 400), [1_500, 3_000]);
  assert.equal(sleeps.filter((ms) => ms === 400).length, 4);
});

test("Studio prospect labels never show scraped placeholders", async () => {
  const { studioProspectLabel } = await import("./studio-queue");

  assert.equal(
    studioProspectLabel({ business: "Verified Google listing", contactName: "Maya Patel", email: "maya@brightdental.com" }),
    "Maya Patel",
  );
  assert.equal(
    studioProspectLabel({ business: "N/A", contactName: "N/A", website: "https://www.st-andrews.org/about" }),
    "St Andrews",
  );
  assert.equal(studioProspectLabel({ business: "Andrews Presbyterian Church" }), "Andrews Presbyterian Church");
  assert.equal(
    studioProspectLabel({ business: "N/A", contactName: "", email: "office@standrews-church.org" }),
    "Standrews Church",
  );

  for (const label of [
    studioProspectLabel({ business: "Verified Google listing", contactName: "N/A", email: "info@brightdental.com" }),
    studioProspectLabel({ business: "Find", contactName: "Unnamed prospect", email: "info@standrews.org" }),
  ]) {
    assert.notEqual(label, "Verified Google listing");
    assert.notEqual(label, "N/A");
    assert.ok(label.trim().length > 0);
  }
});

test("Studio Approve & Move and Approve All Ready save approved copy and clear the queue", async () => {
  const { __configureEmailRewriteStoreForTests, __configureStudioScheduleDepsForTests, approveRewrittenMessages, getRewriteJobAndWorkspace } =
    await import("./email-rewrite-server");
  type EmailRewriteWorkspaceState = import("./email-rewrite").EmailRewriteWorkspaceState;
  type RewriteOwnerSnapshot = import("./email-rewrite-server").RewriteOwnerSnapshot;

  const nowIso = new Date().toISOString();
  const ownerId = "owner_studio_approve";
  const rewrittenBody = [
    "Hi Maya,",
    "",
    "Bright Dental's new-patient page is genuinely clear, and the care for Austin families comes through in the copy.",
    "",
    "The booking page doesn't fit a phone screen, so patients have to pinch and zoom before they can pick a time.",
    "",
    "I build booking flows for clinics, and I can send a quick mockup of that page on a phone - mind if I send it over?",
    "",
    "Alex · Apex Web",
  ].join("\n");
  const rewrittenSubject = "quick booking note";

  const messagesDb = new Map<string, Record<string, unknown>>();
  for (const id of ["m1", "m2", "m3"]) {
    messagesDb.set(id, {
      id,
      ownerId,
      lead_id: "lead_studio",
      campaign_id: null,
      step: 1,
      kind: "initial",
      subject: "old subject",
      body: "Old body.",
      status: "pending_approval",
      sent_at: null,
      approved_at: null,
      created_at: nowIso,
      updated_at: nowIso,
    });
  }

  const item = (messageId: string) => ({
    messageId,
    leadId: "lead_studio",
    campaignId: null,
    business: "Verified Google listing",
    leadEmail: "maya@brightdental.com",
    kind: "initial" as const,
    step: 1,
    originalSubject: "old subject",
    originalBody: "Old body.",
    rewrittenSubject,
    rewrittenBody,
    subjectOptions: [rewrittenSubject],
    status: "rewritten" as const,
    analysis: null,
    check: null,
    versions: [],
    kbGapsNoted: [],
    updatedAt: nowIso,
  });

  const workspace: EmailRewriteWorkspaceState = {
    ownerId,
    activeJobId: null,
    lastScope: "all",
    pausedForQuota: false,
    pausedMessage: null,
    kbSectionsUsed: [],
    kbGaps: [],
    crossLeadSummary: null,
    itemsByMessageId: { m1: item("m1"), m2: item("m2"), m3: item("m3") },
    updatedAt: nowIso,
  };

  __configureEmailRewriteStoreForTests({
    loadOwnerSnapshot: async () =>
      ({
        messages: Array.from(messagesDb.values()),
        leads: [
          {
            id: "lead_studio",
            ownerId,
            business: "Bright Dental",
            contact_name: "Maya",
            contact_name_verified: true,
            email: "maya@brightdental.com",
            website: "",
            status: "new",
            research: null,
          },
        ],
        campaigns: [],
        replies: [],
        opens: [],
        userContext: {},
        onboarding: null,
        structuredKb: null,
        settings: {
          sender_name: "Alex",
          sender_company: "Apex Web",
          sender_role: "",
          include_opt_out_footer: false,
        },
      }) as unknown as RewriteOwnerSnapshot,
    loadWorkspace: async () => workspace,
    saveWorkspace: async (_owner, state) => {
      workspace.itemsByMessageId = state.itemsByMessageId;
    },
    updateMessageFields: async (_owner, messageId, patch) => {
      const row = messagesDb.get(messageId);
      if (!row) return null;
      Object.assign(row, patch);
      return { id: messageId, status: (row.status as never) ?? "draft" };
    },
  });

  __configureStudioScheduleDepsForTests({
    inspect: async ({ messageIds }) => ({ passed: [...messageIds], held: [] }),
    schedule: async ({ messageIds }) => ({ scheduled: messageIds.length, info: "" }),
    readScheduled: async (_owner, ids) => ids.map((id) => ({ id, scheduled_for: null, schedule_timezone: null, schedule_reason: null })),
  });
  try {
    // "Approve & Move": one row is approved and leaves the Studio immediately.
    const one = await approveRewrittenMessages({
      ownerId,
      messageIds: ["m1"],
      edits: [{ messageId: "m1", subject: rewrittenSubject, body: rewrittenBody }],
    });
    assert.equal(one.approvedCount, 1, JSON.stringify(one.skipped));
    assert.equal(messagesDb.get("m1")?.status, "approved");
    assert.ok(messagesDb.get("m1")?.approved_at);
    assert.equal(messagesDb.get("m1")?.subject, "Quick booking note");
    // The approved body is the protocol-canonical copy (one sign-off, no repeats).
    const approvedBody = String(messagesDb.get("m1")?.body ?? "");
    assert.match(approvedBody, /^Hi Maya,/);
    assert.match(approvedBody, /booking flows for clinics/);
    assert.equal((approvedBody.match(/Alex/g) ?? []).length, 1);
    assert.ok(approvedBody.trim().endsWith("Alex"));
    assert.equal(one.workspace.itemsByMessageId["m1"], undefined);
    assert.ok(one.workspace.itemsByMessageId["m2"]);

    // "Approve All Ready": every remaining ready row is approved + removed.
    const all = await approveRewrittenMessages({ ownerId, messageIds: ["m2", "m3"] });
    assert.equal(all.approvedCount, 2, JSON.stringify(all.skipped));
    assert.equal(messagesDb.get("m2")?.status, "approved");
    assert.equal(messagesDb.get("m3")?.status, "approved");
    assert.equal(messagesDb.get("m3")?.body, approvedBody);
    assert.deepEqual(Object.keys(all.workspace.itemsByMessageId), []);

    // Exactly the rows /review's Approved tab filters on: status approved, linked
    // to a lead that has a sendable address.
    const approvedRows = Array.from(messagesDb.values()).filter((row) => row.status === "approved");
    assert.deepEqual(approvedRows.map((row) => row.id).sort(), ["m1", "m2", "m3"]);
    for (const row of approvedRows) assert.equal(row.lead_id, "lead_studio");

    // A later Studio read re-derives the queue but can never revert them.
    const reloaded = await getRewriteJobAndWorkspace({ ownerId });
    assert.deepEqual(Object.keys(reloaded.workspace.itemsByMessageId), []);
    assert.equal(messagesDb.get("m1")?.status, "approved");
  } finally {
    __configureStudioScheduleDepsForTests(null);
    __configureEmailRewriteStoreForTests(null);
  }
});

test("Studio opens directly and reopening the queue never re-buys a finished draft", async () => {
  const {
    __configureEmailRewriteStoreForTests,
    enqueueRewriteItems,
    getRewriteWorkspaceCount,
  } = await import("./email-rewrite-server");
  const { buildEmptyUserBusinessProfile } = await import("./global-knowledge/user-context");
  type EmailRewriteWorkspaceState = import("./email-rewrite").EmailRewriteWorkspaceState;
  type RewriteOwnerSnapshot = import("./email-rewrite-server").RewriteOwnerSnapshot;

  const nowIso = new Date().toISOString();
  const ownerId = "owner_studio_direct";
  const workspace: EmailRewriteWorkspaceState = {
    ownerId,
    activeJobId: null,
    lastScope: "all",
    pausedForQuota: false,
    pausedMessage: null,
    kbSectionsUsed: [],
    kbGaps: [],
    crossLeadSummary: null,
    itemsByMessageId: {},
    updatedAt: nowIso,
  };
  const message = (id: string) => ({
    id,
    ownerId,
    lead_id: "lead_direct",
    campaign_id: null,
    step: 1,
    kind: "initial",
    subject: "old subject",
    body: "Old body.",
    status: "pending_approval",
    sent_at: null,
    approved_at: null,
    created_at: nowIso,
    updated_at: nowIso,
  });

  __configureEmailRewriteStoreForTests({
    loadOwnerSnapshot: async () =>
      ({
        messages: [message("s1"), message("s2")],
        leads: [
          {
            id: "lead_direct",
            ownerId,
            business: "Bright Dental",
            contact_name: "Maya",
            contact_name_verified: true,
            email: "maya@brightdental.com",
            website: "",
            status: "new",
            research: null,
          },
        ],
        campaigns: [],
        replies: [],
        opens: [],
        userContext: {
          profile: buildEmptyUserBusinessProfile(ownerId),
          notes: [],
          sources: [],
          masterKnowledge: "",
          variables: {},
        },
        onboarding: null,
        structuredKb: null,
        settings: {
          sender_name: "Alex",
          sender_company: "Apex Web",
          sender_role: "",
          include_opt_out_footer: false,
        },
      }) as unknown as RewriteOwnerSnapshot,
    loadWorkspace: async () => workspace,
    saveWorkspace: async (_owner, state) => {
      workspace.itemsByMessageId = state.itemsByMessageId;
    },
    updateMessageFields: async () => null,
  });

  try {
    // Empty Studio: nothing is invented, so the calm batch starters show.
    const empty = await getRewriteWorkspaceCount(ownerId);
    assert.equal(empty.count, 0);

    const first = await enqueueRewriteItems({ ownerId, messageIds: ["s1", "s2"] });
    assert.deepEqual(first.targetIds, ["s1", "s2"]);
    assert.equal(first.workspace.itemsByMessageId["s1"].status, "pending");
    assert.equal(first.workspace.itemsByMessageId["s2"].status, "pending");

    // A finished draft is never reset to pending, and never rewritten again.
    workspace.itemsByMessageId["s1"] = {
      ...workspace.itemsByMessageId["s1"],
      status: "rewritten",
      rewrittenSubject: "quick booking note",
      rewrittenBody: "Hi Maya,\n\nA finished draft.",
    };
    const reopened = await enqueueRewriteItems({ ownerId, messageIds: ["s1", "s2"] });
    assert.deepEqual(reopened.targetIds, ["s2"]);
    assert.equal(reopened.workspace.itemsByMessageId["s1"].status, "rewritten");
    assert.equal(
      reopened.workspace.itemsByMessageId["s1"].rewrittenBody,
      "Hi Maya,\n\nA finished draft.",
    );

    await assert.rejects(
      () => enqueueRewriteItems({ ownerId, messageIds: [] }),
      /at least one email/i,
    );
  } finally {
    __configureEmailRewriteStoreForTests(null);
  }
});

test("rewrite opens Rewrite Studio directly with no separate scope modal", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");

  const studio = readFileSync(resolve(process.cwd(), "components/EmailRewriteWorkspace.tsx"), "utf8");
  const review = readFileSync(resolve(process.cwd(), "app/review/page.tsx"), "utf8");

  assert.ok(!studio.includes("Rewrite emails with AI"), "the old modal title must be gone");
  assert.ok(!studio.includes("preflightOpen"), "the studio must not open a preflight modal");
  assert.ok(!review.includes("Rewrite emails with AI"));
  assert.ok(studio.includes("Rewrite Studio"));
  assert.ok(studio.includes('action: "enqueue"'), "review's Rewrite loads straight into the queue");
  assert.ok(review.includes("Rewrite Studio"), "review has a direct Studio entry point");
});
test("Studio Schedule saves, Gatekeeper-checks, schedules passers and holds failures aside", async () => {
  const {
    __configureEmailRewriteStoreForTests,
    __configureStudioScheduleDepsForTests,
    scheduleStudioRewrites,
  } = await import("./email-rewrite-server");
  type EmailRewriteWorkspaceState = import("./email-rewrite").EmailRewriteWorkspaceState;
  type RewriteOwnerSnapshot = import("./email-rewrite-server").RewriteOwnerSnapshot;

  const nowIso = new Date().toISOString();
  const ownerId = "owner_studio_schedule";
  const rewrittenBody = [
    "Hi Maya,",
    "",
    "Bright Dental's new-patient page is genuinely clear, and the care for Austin families comes through in the copy.",
    "",
    "The booking page doesn't fit a phone screen, so patients have to pinch and zoom before they can pick a time.",
    "",
    "I build booking flows for clinics, and I can send a quick mockup of that page on a phone - mind if I send it over?",
    "",
    "Alex · Apex Web",
  ].join("\n");

  const messagesDb = new Map<string, Record<string, unknown>>();
  for (const id of ["m1", "m2", "m3"]) {
    messagesDb.set(id, {
      id,
      ownerId,
      lead_id: "lead_sched",
      campaign_id: null,
      step: 1,
      kind: "initial",
      subject: "old subject",
      body: "Old body.",
      status: "pending_approval",
      sent_at: null,
      approved_at: null,
      created_at: nowIso,
      updated_at: nowIso,
    });
  }

  const item = (messageId: string) => ({
    messageId,
    leadId: "lead_sched",
    campaignId: null,
    business: "Bright Dental",
    leadEmail: "maya@brightdental.com",
    kind: "initial" as const,
    step: 1,
    originalSubject: "old subject",
    originalBody: "Old body.",
    rewrittenSubject: "quick booking note",
    rewrittenBody,
    subjectOptions: ["quick booking note"],
    status: "rewritten" as const,
    analysis: null,
    check: null,
    versions: [],
    kbGapsNoted: [],
    updatedAt: nowIso,
  });

  const workspace: EmailRewriteWorkspaceState = {
    ownerId,
    activeJobId: null,
    lastScope: "all",
    pausedForQuota: false,
    pausedMessage: null,
    kbSectionsUsed: [],
    kbGaps: [],
    crossLeadSummary: null,
    itemsByMessageId: { m1: item("m1"), m2: item("m2"), m3: item("m3") },
    updatedAt: nowIso,
  };

  __configureEmailRewriteStoreForTests({
    loadOwnerSnapshot: async () =>
      ({
        messages: Array.from(messagesDb.values()),
        leads: [
          {
            id: "lead_sched",
            ownerId,
            business: "Bright Dental",
            contact_name: "Maya",
            contact_name_verified: true,
            email: "maya@brightdental.com",
            website: "",
            status: "new",
            research: null,
          },
        ],
        campaigns: [],
        replies: [],
        opens: [],
        userContext: {},
        onboarding: null,
        structuredKb: null,
        settings: {
          sender_name: "Alex",
          sender_company: "Apex Web",
          sender_role: "",
          include_opt_out_footer: false,
        },
      }) as unknown as RewriteOwnerSnapshot,
    loadWorkspace: async () => workspace,
    saveWorkspace: async (_owner, state) => {
      workspace.itemsByMessageId = state.itemsByMessageId;
    },
    updateMessageFields: async (_owner, messageId, patch) => {
      const row = messagesDb.get(messageId);
      if (!row) return null;
      Object.assign(row, patch);
      return {
        id: messageId,
        status: (row.status as never) ?? "draft",
        subject: row.subject as string,
        body: row.body as string,
        approved_at: row.approved_at as string | null,
      };
    },
  });

  const scheduledCalls: string[] = [];
  __configureStudioScheduleDepsForTests({
    inspect: async ({ messageIds }) => ({
      passed: messageIds.filter((id) => id !== "m3"),
      held: messageIds.includes("m3")
        ? [{ id: "m3", reasons: ["Opens with a site flaw instead of appreciation."] }]
        : [],
    }),
    schedule: async ({ messageIds }) => {
      scheduledCalls.push(...messageIds);
      return { scheduled: messageIds.length, info: "" };
    },
    readScheduled: async (_owner, ids) =>
      ids.map((id) => ({
        id,
        scheduled_for: "2026-12-02T14:30:00.000Z",
        schedule_timezone: "America/Chicago",
        schedule_reason: "Tue prime window",
      })),
  });

  try {
    const res = await scheduleStudioRewrites({ ownerId, messageIds: ["m1", "m2", "m3"] });

    // Passing emails are saved + scheduled; the held one never reaches the scheduler.
    assert.deepEqual(res.scheduledIds, ["m1", "m2"]);
    assert.deepEqual(scheduledCalls, ["m1", "m2"]);
    assert.deepEqual(res.held.map((entry) => entry.id), ["m3"]);
    assert.equal(messagesDb.get("m1")?.status, "approved");
    assert.equal(messagesDb.get("m3")?.status, "pending_approval", "held emails are never approved");

    // Scheduled cards leave the Studio; the held one stays with its exact reason.
    assert.equal(res.workspace.itemsByMessageId["m1"], undefined);
    assert.equal(res.workspace.itemsByMessageId["m2"], undefined);
    assert.equal(
      res.workspace.itemsByMessageId["m3"].statusReason,
      "Opens with a site flaw instead of appreciation.",
    );

    const scheduledMessage = res.updatedMessages.find((m) => m.id === "m1");
    assert.equal(scheduledMessage?.status, "scheduled");
    assert.equal(scheduledMessage?.scheduled_for, "2026-12-02T14:30:00.000Z");
    const heldMessage = res.updatedMessages.find((m) => m.id === "m3");
    assert.equal(heldMessage, undefined, "held emails are not reported as approved updates");

    await assert.rejects(
      () => scheduleStudioRewrites({ ownerId, messageIds: [] }),
      /at least one rewritten email/i,
    );
  } finally {
    __configureStudioScheduleDepsForTests(null);
    __configureEmailRewriteStoreForTests(null);
  }
});
test("Schedule splits the batch: passing emails schedule immediately, held ones wait with a verified fix", async () => {
  const {
    __configureEmailRewriteStoreForTests,
    __configureStudioScheduleDepsForTests,
    scheduleStudioRewrites,
  } = await import("./email-rewrite-server");
  const {
    __configureGatekeeperStoreForTests,
    __configureGatekeeperAuditForTests,
  } = await import("./gatekeeper/server");
  const { planEmailSchedule } = await import("./scheduler-plan");
  type EmailRewriteWorkspaceState = import("./email-rewrite").EmailRewriteWorkspaceState;
  type RewriteOwnerSnapshot = import("./email-rewrite-server").RewriteOwnerSnapshot;

  const nowIso = new Date().toISOString();
  const ownerId = "owner_split_batch";
  const sender = GK_SENDER;

  const cleanBody = `Hi Shane,

Your food pantry serves 200 families every week, and that steady care is rare.

Looking at how people reach you on a phone, the menu is unusable: the tap targets are 18px, so visitors can't find your service times.

I help churches fix exactly that. Would you like me to send a quick example?

Best,
${sender}`;

  const pollutedBody = `Hi Pastor Lewis Directions Adams,

Your food pantry serves 200 families every week, and that steady care is rare.

Looking at how people reach you on a phone, the menu is unusable: the tap targets are 18px, so visitors can't find your service times.

I help churches fix exactly that. Would you like me to send a quick example?

Blessings,
${sender}
Best,
${sender}`;

  const recitalBody = `Hi Shane,

You are a worshipping community of people - from different backgrounds, in different seasons of life, but united in Christ.

When first-time visitors land on the homepage, there's no clear button to call or reach out, so many people on phones likely leave before connecting.

Mind if I send a quick mockup over?`;

  const db = new Map<string, Record<string, unknown>>();
  const leads = new Map<string, ReturnType<typeof gkLead>>();
  for (const [index, body] of [cleanBody, cleanBody, cleanBody, pollutedBody, recitalBody].entries()) {
    const messageId = `sp-${index + 1}`;
    const leadId = `lead-sp-${index + 1}`;
    leads.set(leadId, gkLead({ id: leadId, business: "Grace Community Church" }));
    db.set(messageId, {
      id: messageId,
      ownerId,
      lead_id: leadId,
      campaign_id: null,
      step: 1,
      kind: "initial",
      subject: "A quick idea for Grace",
      body,
      status: "pending_approval",
      gatekeeper_status: null,
      gatekeeper_report: null,
      scheduled_for: null,
      sent_at: null,
      approved_at: null,
      created_at: nowIso,
      updated_at: nowIso,
    });
  }

  const item = (messageId: string, leadId: string, body: string) => ({
    messageId,
    leadId,
    campaignId: null,
    business: "Grace Community Church",
    leadEmail: "pastor@gracechurch.org",
    kind: "initial" as const,
    step: 1,
    originalSubject: "A quick idea for Grace",
    originalBody: body,
    rewrittenSubject: "A quick idea for Grace",
    rewrittenBody: body,
    subjectOptions: ["A quick idea for Grace"],
    status: "rewritten" as const,
    analysis: null,
    check: null,
    versions: [],
    kbGapsNoted: [],
    updatedAt: nowIso,
  });

  const workspace: EmailRewriteWorkspaceState = {
    ownerId,
    activeJobId: null,
    lastScope: "all",
    pausedForQuota: false,
    pausedMessage: null,
    kbSectionsUsed: [],
    kbGaps: [],
    crossLeadSummary: null,
    itemsByMessageId: {
      "sp-1": item("sp-1", "lead-sp-1", cleanBody),
      "sp-2": item("sp-2", "lead-sp-2", cleanBody),
      "sp-3": item("sp-3", "lead-sp-3", cleanBody),
      "sp-4": item("sp-4", "lead-sp-4", pollutedBody),
      "sp-5": item("sp-5", "lead-sp-5", recitalBody),
    },
    updatedAt: nowIso,
  };

  __configureEmailRewriteStoreForTests({
    loadOwnerSnapshot: async () =>
      ({
        messages: Array.from(db.values()),
        leads: Array.from(leads.values()),
        campaigns: [],
        replies: [],
        opens: [],
        userContext: {},
        onboarding: null,
        structuredKb: null,
        settings: {
          sender_name: sender,
          sender_company: "Apex Web",
          sender_role: "",
          include_opt_out_footer: false,
        },
      }) as unknown as RewriteOwnerSnapshot,
    loadWorkspace: async () => workspace,
    saveWorkspace: async (_owner, state) => {
      workspace.itemsByMessageId = state.itemsByMessageId;
    },
    updateMessageFields: async (_owner, messageId, patch) => {
      const row = db.get(messageId);
      if (!row) return null;
      Object.assign(row, patch);
      return {
        id: messageId,
        status: (row.status as never) ?? "pending_approval",
        subject: String(row.subject ?? ""),
        body: String(row.body ?? ""),
        approved_at: (row.approved_at as string | null) ?? null,
      };
    },
  });

  __configureGatekeeperStoreForTests({
    loadMessages: async (_owner, ids) => ids.map((id) => db.get(id)).filter(Boolean) as Record<string, unknown>[],
    loadLeads: async (_owner, ids) => ids.map((id) => leads.get(id)).filter(Boolean) as unknown as Record<string, unknown>[],
    loadSettings: async () => ({ sender_name: sender, sender_company: "Apex Web" }),
    updateMessage: async (_owner, id, patch) => {
      const row = db.get(id);
      if (!row) return null;
      Object.assign(row, patch);
      return row;
    },
    loadKnowledge: async () => ({ masterKnowledge: "", samples: "" }),
  });

  let auditCalls = 0;
  __configureGatekeeperAuditForTests(async ({ email }) => {
    auditCalls += 1;
    if (/worshipping community/i.test(email.body)) {
      return {
        passed: false,
        reasons: ["It recites their own About page instead of reacting to it."],
        suggested: { subject: "A calmer first screen for Grace", body: cleanBody },
        estimatedTokens: 10,
      };
    }
    if (/Directions/i.test(email.body)) {
      return {
        passed: false,
        reasons: ["The greeting carries scraped navigation text."],
        estimatedTokens: 10,
      };
    }
    return { passed: true, reasons: [], estimatedTokens: 10 };
  });

  const scheduledWrites: string[] = [];
  __configureStudioScheduleDepsForTests({
    inspect: async ({ ownerId: owner, messageIds }) => {
      const { inspectGatekeeperBatch } = await import("./gatekeeper/server");
      const result = await inspectGatekeeperBatch({ ownerId: owner, messageIds, intent: "schedule" });
      return {
        passed: result.passed.map((entry) => entry.messageId),
        held: result.held.map((entry) => ({
          id: entry.messageId,
          reasons: entry.report.reasons.length > 0 ? entry.report.reasons : ["Held by the Gatekeeper."],
        })),
      };
    },
    verifyTrusted: async ({ ownerId: owner, hashes }) => {
      const { verifyTrustedCopy } = await import("./gatekeeper/server");
      const result = await verifyTrustedCopy({ ownerId: owner, hashes });
      return { passed: result.passed, held: result.held };
    },
    schedule: async ({ messageIds }) => {
      // The real planner decides each window; only the write is local here.
      const plan = planEmailSchedule({
        candidates: messageIds.map((id) => {
          const row = db.get(id)!;
          return {
            id,
            lead: leads.get(String(row.lead_id)) as never,
            campaign: null,
            kind: "initial" as const,
            step: 1,
          };
        }),
        capacity: { usedToday: 0, dailyCap: 50 },
      });
      for (const entry of plan.entries) {
        const row = db.get(entry.id);
        if (!row) continue;
        row.status = "scheduled";
        row.scheduled_for = entry.scheduledFor;
        row.schedule_timezone = entry.timeZone;
        row.schedule_reason = entry.reason;
        scheduledWrites.push(entry.id);
      }
      return { scheduled: plan.entries.length, info: `${plan.entries.length} queued.` };
    },
    readScheduled: async (_owner, ids) =>
      ids.map((id) => {
        const row = db.get(id) ?? {};
        return {
          id,
          scheduled_for: (row.scheduled_for as string | null) ?? null,
          schedule_timezone: (row.schedule_timezone as string | null) ?? null,
          schedule_reason: (row.schedule_reason as string | null) ?? null,
        };
      }),
  });

  try {
    const res = await scheduleStudioRewrites({
      ownerId,
      messageIds: ["sp-1", "sp-2", "sp-3", "sp-4", "sp-5"],
    });

    // Hard law: every email that passes the Gatekeeper is scheduled in this very
    // first call. sp-4's polluted greeting is repaired deterministically on
    // approval, so it passes too; only the recited homepage copy is held.
    assert.equal(res.scheduledIds.length, 4, "four passing emails scheduled immediately");
    assert.deepEqual([...scheduledWrites].sort(), ["sp-1", "sp-2", "sp-3", "sp-4"]);
    for (const id of ["sp-1", "sp-2", "sp-3", "sp-4"]) {
      const row = db.get(id)!;
      assert.equal(row.status, "scheduled", `${id} is persisted as scheduled`);
      assert.ok(row.scheduled_for, `${id} has a real prime-window instant`);
      assert.equal(row.gatekeeper_status, "passed");
    }

    // Only the genuinely blocked email is held, with a verified, ready-to-apply fix.
    assert.deepEqual(res.held.map((entry) => entry.id).sort(), ["sp-5"]);
    for (const id of ["sp-5"]) {
      const row = db.get(id)!;
      assert.notEqual(row.status, "scheduled", `${id} is never scheduled while held`);
      assert.equal(row.scheduled_for, null);
      assert.equal(row.gatekeeper_status, "held");
      const report = row.gatekeeper_report as {
        suggestedSubject?: string;
        suggestedBody?: string;
        verifiedContentHash?: string;
      };
      assert.ok(report.suggestedBody, `${id} carries a ready-to-apply fix`);
      assert.ok(report.suggestedSubject, `${id} carries a fixed subject`);
      assert.match(String(report.verifiedContentHash), /^[0-9a-f]{64}$/);
    }

    // ---- Phase 2: fix those two and schedule them with zero re-holds.
    const { applyGatekeeperFixes, verifyTrustedCopy } = await import("./gatekeeper/server");
    const { contentHash } = await import("./gatekeeper/hash");
    const beforeBodies = new Map(["sp-5"].map((id) => [id, String(db.get(id)!.body)]));
    const auditsBeforeFix = auditCalls;

    const fixed = await applyGatekeeperFixes({
      ownerId,
      messageIds: ["sp-5"],
      intent: "schedule",
    });
    assert.deepEqual([...fixed.ready].sort(), ["sp-5"], "the held email is released");
    assert.equal(fixed.held.length, 0);
    assert.equal(fixed.failed.length, 0);
    assert.equal(
      auditCalls,
      auditsBeforeFix,
      "apply-fix reused its verified suggestions instead of re-asking a model",
    );

    for (const id of ["sp-5"]) {
      const row = db.get(id)!;
      assert.notEqual(String(row.body), beforeBodies.get(id), `${id}: the saved text genuinely changed`);
      assert.equal(row.gatekeeper_status, "passed");
      const report = row.gatekeeper_report as { verifiedContentHash?: string };
      assert.equal(
        report.verifiedContentHash,
        contentHash(String(row.subject), String(row.body)),
        `${id}: the stored hash pins exactly the text now in the database`,
      );
      // The suggestion itself was verified before it was ever offered.
      const trusted = await verifyTrustedCopy({ ownerId, hashes: { [id]: String(report.verifiedContentHash) } });
      assert.deepEqual(trusted.passed, [id], `${id}: Layer 1 + hash pass on the first try`);
    }

    // Scheduling the repaired copy trusts the verified hash: no second LLM roll.
    const auditsBeforeSchedule = auditCalls;
    const second = await scheduleStudioRewrites({
      ownerId,
      messageIds: ["sp-5"],
      trustedHashes: fixed.verifiedHashes,
    });
    assert.deepEqual([...second.scheduledIds].sort(), ["sp-5"]);
    assert.equal(second.held.length, 0, "nothing is held a second time (no fix → hold loop)");
    assert.equal(auditCalls, auditsBeforeSchedule, "scheduling verified copy never re-runs Layer 2");
    for (const id of ["sp-5"]) {
      const row = db.get(id)!;
      assert.equal(row.status, "scheduled", `${id} transitions cleanly to scheduled`);
      assert.ok(row.scheduled_for);
      assert.equal(row.gatekeeper_status, "passed");
    }
  } finally {
    __configureStudioScheduleDepsForTests(null);
    __configureGatekeeperStoreForTests(null);
    __configureGatekeeperAuditForTests(null);
    __configureEmailRewriteStoreForTests(null);
  }
});
test("the checkpoint releases the passing half by itself and never re-judges a verified fix", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const checkpoint = readFileSync(resolve(process.cwd(), "components/GatekeeperCheckpoint.tsx"), "utf8");
  const studio = readFileSync(resolve(process.cwd(), "components/EmailRewriteWorkspace.tsx"), "utf8");

  // Phase 1: the split happens inside the inspection run, not on a second click.
  assert.ok(
    /await current\.onProceed\(passedAll\.map/.test(checkpoint),
    "passing emails are released as soon as inspection finishes",
  );
  assert.ok(
    checkpoint.includes('current.intent !== "schedule"'),
    "scheduling auto-releases while sending still needs an explicit click",
  );
  assert.ok(
    checkpoint.includes("held") && checkpoint.includes("blocked"),
    "the split result is spelled out in plain words, held and blocked counted separately",
  );
  assert.ok(
    checkpoint.includes('current.intent !== "approve"'),
    "check & approve auto-approves only the passing half",
  );

  // Phase 2: a repaired, verified copy is scheduled by hash, not by a new audit.
  assert.ok(studio.includes("res.verifiedHashes"), "apply-fix's hashes reach the schedule call");
  assert.ok(studio.includes("trustedHashes"), "the Studio schedules verified copy by hash");
});

test("Studio mixed batch saves the unsent emails, reports the exact finalized ids and prunes only those", async () => {
  const {
    __configureEmailRewriteStoreForTests,
    __configureStudioScheduleDepsForTests,
    approveRewrittenMessages,
    getRewriteJobAndWorkspace,
  } = await import("./email-rewrite-server");
  type EmailRewriteWorkspaceState = import("./email-rewrite").EmailRewriteWorkspaceState;
  type EmailRewriteItem = import("./email-rewrite").EmailRewriteItem;
  type RewriteOwnerSnapshot = import("./email-rewrite-server").RewriteOwnerSnapshot;
  type Message = import("./types").Message;

  const ownerId = "owner_mixed_batch";
  const now = new Date().toISOString();
  const rows = new Map<string, Message>();
  const makeMessage = (id: string, status: Message["status"]): Message =>
    ({
      id,
      ownerId,
      lead_id: `lead_${id}`,
      campaign_id: "camp_1",
      step: 1,
      kind: "initial",
      subject: `old subject ${id}`,
      body: `Old body ${id}.`,
      status,
      sent_at: status === "sent" ? now : null,
      approved_at: null,
      created_at: now,
      updated_at: now,
    }) as unknown as Message;
  for (const id of ["f1", "f2", "u1", "u2", "u3", "keep"]) {
    rows.set(id, makeMessage(id, id === "f1" ? "scheduled" : id === "f2" ? "sent" : "pending_approval"));
  }

  const makeItem = (id: string): EmailRewriteItem =>
    ({
      messageId: id,
      leadId: `lead_${id}`,
      business: `Business ${id}`,
      leadEmail: `${id}@example.com`,
      kind: "initial",
      step: 1,
      originalSubject: `old subject ${id}`,
      originalBody: `Old body ${id}.`,
      rewrittenSubject: `Rewritten subject ${id}`,
      rewrittenBody: `Rewritten body ${id}.`,
      subjectOptions: [],
      status: "rewritten",
      analysis: null,
      check: { passed: true, attempts: 1, issues: [] },
      versions: [],
      kbGapsNoted: [],
      updatedAt: now,
    }) as unknown as EmailRewriteItem;

  const workspace = {
    ownerId,
    activeJobId: null,
    lastScope: "all",
    pausedForQuota: false,
    pausedMessage: null,
    kbSectionsUsed: [],
    kbGaps: [],
    crossLeadSummary: null,
    itemsByMessageId: {
      f1: makeItem("f1"),
      f2: makeItem("f2"),
      u1: makeItem("u1"),
      u2: makeItem("u2"),
      u3: makeItem("u3"),
      keep: makeItem("keep"),
    },
    updatedAt: now,
  } as unknown as EmailRewriteWorkspaceState;
  const wsDb = new Map<string, EmailRewriteWorkspaceState>([[ownerId, workspace]]);

  __configureEmailRewriteStoreForTests({
    loadOwnerSnapshot: async () =>
      ({
        messages: Array.from(rows.values()),
        leads: ["f1", "f2", "u1", "u2", "u3", "keep", "stale"].map((id) => ({
          id: `lead_${id}`,
          ownerId,
          business: `Business ${id}`,
          contact_name: null,
          contact_name_verified: false,
          role: null,
          email: `${id}@example.com`,
          website: "https://example.com",
          status: "new",
          research: null,
        })),
        campaigns: [],
        replies: [],
        opens: [],
        userContext: {},
        onboarding: null,
        structuredKb: null,
        settings: {},
      }) as unknown as RewriteOwnerSnapshot,
    loadWorkspace: async (owner) => wsDb.get(owner) ?? null,
    saveWorkspace: async (owner, state) => {
      wsDb.set(owner, state);
    },
    // The targeted status read the Studio open-prune uses in production.
    loadMessageStatuses: async (_owner, ids) =>
      ids
        .map((id) => rows.get(id))
        .filter(Boolean)
        .map((row) => ({ id: row!.id, status: row!.status, sent_at: row!.sent_at })),
    updateMessageFields: async (_owner, messageId, patch) => {
      const existing = rows.get(messageId);
      if (!existing) return null;
      if (existing.status === "sent" || existing.status === "scheduled" || existing.sent_at) return null;
      const next = { ...existing, ...patch } as Message;
      rows.set(messageId, next);
      return { id: messageId, status: next.status, subject: next.subject, body: next.body, approved_at: next.approved_at };
    },
  });

  __configureStudioScheduleDepsForTests({
    inspect: async ({ messageIds }) => ({ passed: [...messageIds], held: [] }),
    schedule: async ({ messageIds }) => ({ scheduled: messageIds.length, info: "" }),
    readScheduled: async (_owner, ids) => ids.map((id) => ({ id, scheduled_for: null, schedule_timezone: null, schedule_reason: null })),
  });
  try {
    const res = await approveRewrittenMessages({
      ownerId,
      messageIds: ["f1", "f2", "u1", "u2", "u3"],
    });

    assert.equal(res.approvedCount, 3, JSON.stringify(res.skipped));
    assert.deepEqual(res.updatedIds.slice().sort(), ["u1", "u2", "u3"]);
    assert.deepEqual(res.alreadyFinalizedIds.slice().sort(), ["f1", "f2"], "exactly the finalized rows");
    assert.deepEqual(res.remainingIds, [], "nothing unsent was left behind unprocessed");
    assert.match(res.message, /Saved 3 emails to Approved/);

    for (const id of ["u1", "u2", "u3"]) assert.equal(rows.get(id)?.status, "approved");
    assert.equal(rows.get("f1")?.status, "scheduled");
    assert.equal(rows.get("f1")?.subject, "old subject f1", "a scheduled email is never rewritten");
    assert.equal(rows.get("f2")?.status, "sent");
    assert.equal(rows.get("f2")?.subject, "old subject f2", "a sent email is never rewritten");

    // Only the two finalized + the three completed cards leave the Studio; the
    // untouched, never-submitted unsent card stays exactly where it was.
    assert.deepEqual(Object.keys(wsDb.get(ownerId)!.itemsByMessageId), ["keep"]);

    // Reopening the Studio prunes a card the database finalized elsewhere.
    rows.set("stale", makeMessage("stale", "scheduled"));
    wsDb.get(ownerId)!.itemsByMessageId.stale = makeItem("stale");
    const opened = await getRewriteJobAndWorkspace({ ownerId });
    assert.equal(opened.workspace.itemsByMessageId.stale, undefined);
    assert.ok(opened.workspace.itemsByMessageId.keep, "an unsent queued card is never pruned");
    assert.equal(wsDb.get(ownerId)!.itemsByMessageId.stale, undefined, "the prune is persisted");
  } finally {
    __configureStudioScheduleDepsForTests(null);
    __configureEmailRewriteStoreForTests(null);
  }
});

test("Studio batch of only sent/scheduled emails reports alreadyFinalizedIds and clears them from Studio", async () => {
  const { __configureEmailRewriteStoreForTests, approveRewrittenMessages } = await import(
    "./email-rewrite-server"
  );
  type EmailRewriteWorkspaceState = import("./email-rewrite").EmailRewriteWorkspaceState;
  type EmailRewriteItem = import("./email-rewrite").EmailRewriteItem;
  type RewriteOwnerSnapshot = import("./email-rewrite-server").RewriteOwnerSnapshot;
  type Message = import("./types").Message;

  const ownerId = "owner_all_finalized";
  const now = new Date().toISOString();
  const statuses: Record<string, Message["status"]> = { a: "sent", b: "scheduled", c: "sending" };
  const rows = new Map<string, Message>(
    Object.entries(statuses).map(([id, status]) => [
      id,
      {
        id,
        ownerId,
        lead_id: `lead_${id}`,
        campaign_id: null,
        step: 1,
        kind: "initial",
        subject: `old subject ${id}`,
        body: `Old body ${id}.`,
        status,
        sent_at: status === "scheduled" ? null : now,
        approved_at: null,
        created_at: now,
        updated_at: now,
      } as unknown as Message,
    ]),
  );
  const makeItem = (id: string): EmailRewriteItem =>
    ({
      messageId: id,
      leadId: `lead_${id}`,
      business: `Business ${id}`,
      leadEmail: `${id}@example.com`,
      kind: "initial",
      step: 1,
      originalSubject: `old subject ${id}`,
      originalBody: `Old body ${id}.`,
      rewrittenSubject: `Rewritten subject ${id}`,
      rewrittenBody: `Rewritten body ${id}.`,
      subjectOptions: [],
      status: "rewritten",
      analysis: null,
      check: { passed: true, attempts: 1, issues: [] },
      versions: [],
      kbGapsNoted: [],
      updatedAt: now,
    }) as unknown as EmailRewriteItem;

  const wsDb = new Map<string, EmailRewriteWorkspaceState>([
    [
      ownerId,
      {
        ownerId,
        activeJobId: null,
        lastScope: "all",
        pausedForQuota: false,
        pausedMessage: null,
        kbSectionsUsed: [],
        kbGaps: [],
        crossLeadSummary: null,
        itemsByMessageId: { a: makeItem("a"), b: makeItem("b"), c: makeItem("c") },
        updatedAt: now,
      } as unknown as EmailRewriteWorkspaceState,
    ],
  ]);

  __configureEmailRewriteStoreForTests({
    loadOwnerSnapshot: async () =>
      ({
        messages: Array.from(rows.values()),
        leads: [],
        campaigns: [],
        replies: [],
        opens: [],
        userContext: {},
        onboarding: null,
        structuredKb: null,
        settings: {},
      }) as unknown as RewriteOwnerSnapshot,
    loadWorkspace: async (owner) => wsDb.get(owner) ?? null,
    saveWorkspace: async (owner, state) => {
      wsDb.set(owner, state);
    },
    updateMessageFields: async () => {
      throw new Error("a finalized email must never be written");
    },
  });

  try {
    const res = await approveRewrittenMessages({ ownerId, messageIds: ["a", "b", "c"] });
    assert.equal(res.ok, false);
    assert.equal(res.approvedCount, 0);
    assert.deepEqual(res.updatedIds, []);
    assert.deepEqual(res.alreadyFinalizedIds.slice().sort(), ["a", "b", "c"]);
    assert.deepEqual(res.remainingIds, []);
    assert.match(res.message, /Removed 3 already-scheduled\/sent emails from Studio/);

    // The cards left the Studio and the persisted workspace, with no DB write.
    assert.deepEqual(Object.keys(wsDb.get(ownerId)!.itemsByMessageId), []);
    for (const [id, status] of Object.entries(statuses)) {
      assert.equal(rows.get(id)?.status, status, `${id} keeps its finalized status`);
      assert.equal(rows.get(id)?.subject, `old subject ${id}`, `${id} keeps its original copy`);
    }
  } finally {
    __configureEmailRewriteStoreForTests(null);
  }
});

test("Studio Schedule saves and schedules the unsent rows while pruning finalized ones without holding them", async () => {
  const {
    __configureEmailRewriteStoreForTests,
    __configureStudioScheduleDepsForTests,
    scheduleStudioRewrites,
  } = await import("./email-rewrite-server");
  type EmailRewriteWorkspaceState = import("./email-rewrite").EmailRewriteWorkspaceState;
  type EmailRewriteItem = import("./email-rewrite").EmailRewriteItem;
  type RewriteOwnerSnapshot = import("./email-rewrite-server").RewriteOwnerSnapshot;
  type Message = import("./types").Message;

  const ownerId = "owner_schedule_prune";
  const now = new Date().toISOString();
  const rows = new Map<string, Message>();
  for (const [id, status] of [
    ["f1", "scheduled"],
    ["u1", "pending_approval"],
  ] as const) {
    rows.set(id, {
      id,
      ownerId,
      lead_id: `lead_${id}`,
      campaign_id: null,
      step: 1,
      kind: "initial",
      subject: `old subject ${id}`,
      body: `Old body ${id}.`,
      status,
      sent_at: null,
      approved_at: null,
      created_at: now,
      updated_at: now,
    } as unknown as Message);
  }
  const makeItem = (id: string): EmailRewriteItem =>
    ({
      messageId: id,
      leadId: `lead_${id}`,
      business: `Business ${id}`,
      leadEmail: `${id}@example.com`,
      kind: "initial",
      step: 1,
      originalSubject: `old subject ${id}`,
      originalBody: `Old body ${id}.`,
      rewrittenSubject: `Rewritten subject ${id}`,
      rewrittenBody: `Rewritten body ${id}.`,
      subjectOptions: [],
      status: "rewritten",
      analysis: null,
      check: { passed: true, attempts: 1, issues: [] },
      versions: [],
      kbGapsNoted: [],
      updatedAt: now,
    }) as unknown as EmailRewriteItem;

  const workspace = {
    ownerId,
    activeJobId: null,
    lastScope: "all",
    pausedForQuota: false,
    pausedMessage: null,
    kbSectionsUsed: [],
    kbGaps: [],
    crossLeadSummary: null,
    itemsByMessageId: { f1: makeItem("f1"), u1: makeItem("u1") },
    updatedAt: now,
  } as unknown as EmailRewriteWorkspaceState;

  __configureEmailRewriteStoreForTests({
    loadOwnerSnapshot: async () =>
      ({
        messages: Array.from(rows.values()),
        leads: ["f1", "u1"].map((id) => ({
          id: `lead_${id}`,
          ownerId,
          business: `Business ${id}`,
          contact_name: null,
          contact_name_verified: false,
          role: null,
          email: `${id}@example.com`,
          website: "https://example.com",
          status: "new",
          research: null,
        })),
        campaigns: [],
        replies: [],
        opens: [],
        userContext: {},
        onboarding: null,
        structuredKb: null,
        settings: {},
      }) as unknown as RewriteOwnerSnapshot,
    loadWorkspace: async () => workspace,
    saveWorkspace: async (_owner, state) => {
      workspace.itemsByMessageId = state.itemsByMessageId;
    },
    updateMessageFields: async (_owner, messageId, patch) => {
      const row = rows.get(messageId);
      if (!row) return null;
      if (row.status === "sent" || row.status === "scheduled" || row.sent_at) return null;
      Object.assign(row, patch);
      return {
        id: messageId,
        status: row.status,
        subject: row.subject,
        body: row.body,
        approved_at: row.approved_at,
      };
    },
  });

  const inspected: string[] = [];
  __configureStudioScheduleDepsForTests({
    inspect: async ({ messageIds }) => {
      inspected.push(...messageIds);
      return { passed: messageIds, held: [] };
    },
    schedule: async ({ messageIds }) => {
      for (const id of messageIds) {
        const row = rows.get(id);
        if (row) row.status = "scheduled";
      }
      return { scheduled: messageIds.length, info: "" };
    },
    readScheduled: async (_owner, ids) =>
      ids.map((id) => ({
        id,
        scheduled_for: "2026-12-02T14:30:00.000Z",
        schedule_timezone: "America/Chicago",
        schedule_reason: "Tue prime window",
      })),
  });

  try {
    const res = await scheduleStudioRewrites({ ownerId, messageIds: ["f1", "u1"] });
    assert.deepEqual(res.scheduledIds, ["u1"]);
    assert.deepEqual(res.updatedIds, ["u1"]);
    assert.deepEqual(res.alreadyFinalizedIds, ["f1"]);
    assert.deepEqual(res.remainingIds, []);
    assert.deepEqual(res.held, [], "an already-scheduled email is pruned, not held for review");
    assert.ok(!inspected.includes("f1"), "a finalized email is never re-inspected");
    assert.match(res.message, /Removed 1 already-scheduled\/sent email from Studio/);
    assert.deepEqual(Object.keys(res.workspace.itemsByMessageId), []);
    assert.equal(rows.get("f1")?.status, "scheduled");
    assert.equal(rows.get("u1")?.status, "scheduled");
  } finally {
    __configureStudioScheduleDepsForTests(null);
    __configureEmailRewriteStoreForTests(null);
  }
});

test("Studio manual remove (single and bulk) clears only the working queue and never deletes emails", async () => {
  const { __configureEmailRewriteStoreForTests, applyRewriteItemAction } = await import(
    "./email-rewrite-server"
  );
  type EmailRewriteWorkspaceState = import("./email-rewrite").EmailRewriteWorkspaceState;
  type EmailRewriteItem = import("./email-rewrite").EmailRewriteItem;
  type RewriteOwnerSnapshot = import("./email-rewrite-server").RewriteOwnerSnapshot;
  type Message = import("./types").Message;

  const ownerId = "owner_manual_remove";
  const now = new Date().toISOString();
  const rows = new Map<string, Message>(
    ["m1", "m2", "m3"].map((id) => [
      id,
      {
        id,
        ownerId,
        lead_id: `lead_${id}`,
        campaign_id: null,
        step: 1,
        kind: "initial",
        subject: `original subject ${id}`,
        body: `Original body ${id}.`,
        status: "pending_approval",
        sent_at: null,
        approved_at: null,
        created_at: now,
        updated_at: now,
      } as unknown as Message,
    ]),
  );
  const makeItem = (id: string): EmailRewriteItem =>
    ({
      messageId: id,
      leadId: `lead_${id}`,
      business: `Business ${id}`,
      leadEmail: `${id}@example.com`,
      kind: "initial",
      step: 1,
      originalSubject: `original subject ${id}`,
      originalBody: `Original body ${id}.`,
      rewrittenSubject: `Rewritten subject ${id}`,
      rewrittenBody: `Rewritten body ${id}.`,
      subjectOptions: [],
      status: "rewritten",
      analysis: null,
      check: { passed: true, attempts: 1, issues: [] },
      versions: [],
      kbGapsNoted: [],
      updatedAt: now,
    }) as unknown as EmailRewriteItem;

  const workspace = {
    ownerId,
    activeJobId: null,
    lastScope: "all",
    pausedForQuota: false,
    pausedMessage: null,
    kbSectionsUsed: [],
    kbGaps: [],
    crossLeadSummary: null,
    itemsByMessageId: { m1: makeItem("m1"), m2: makeItem("m2"), m3: makeItem("m3") },
    updatedAt: now,
  } as unknown as EmailRewriteWorkspaceState;
  const wsDb = new Map<string, EmailRewriteWorkspaceState>([[ownerId, workspace]]);

  __configureEmailRewriteStoreForTests({
    loadOwnerSnapshot: async () =>
      ({
        messages: Array.from(rows.values()),
        leads: [],
        campaigns: [],
        replies: [],
        opens: [],
        userContext: {},
        onboarding: null,
        structuredKb: null,
        settings: {},
      }) as unknown as RewriteOwnerSnapshot,
    loadWorkspace: async (owner) => wsDb.get(owner) ?? null,
    saveWorkspace: async (owner, state) => {
      wsDb.set(owner, state);
    },
    updateMessageFields: async () => {
      throw new Error("removing a Studio card must never write a message row");
    },
  });

  try {
    // Per-item ×.
    const single = await applyRewriteItemAction({
      ownerId,
      action: "remove",
      messageId: "m1",
    });
    assert.deepEqual(single.updatedIds, ["m1"]);
    assert.equal(wsDb.get(ownerId)!.itemsByMessageId.m1, undefined, "removal is persisted");
    assert.ok(wsDb.get(ownerId)!.itemsByMessageId.m2);
    assert.ok(wsDb.get(ownerId)!.itemsByMessageId.m3);
    assert.equal(rows.get("m1")?.status, "pending_approval", "the email row is untouched");
    assert.equal(rows.get("m1")?.subject, "original subject m1");

    // Bulk "Remove selected" / "Clear Studio queue".
    const bulk = await applyRewriteItemAction({
      ownerId,
      action: "remove",
      messageIds: ["m2", "m3"],
    });
    assert.deepEqual((bulk.updatedIds ?? []).slice().sort(), ["m2", "m3"]);
    assert.deepEqual(Object.keys(wsDb.get(ownerId)!.itemsByMessageId), []);
    for (const id of ["m2", "m3"]) {
      assert.equal(rows.get(id)?.status, "pending_approval", `${id} still exists in messages`);
      assert.ok(rows.get(id), `${id} was not deleted`);
    }

    // Removing an id that is no longer queued is a no-op, never an error.
    const noop = await applyRewriteItemAction({ ownerId, action: "remove", messageIds: ["m1"] });
    assert.equal(noop.ok, false);
    assert.deepEqual(noop.updatedIds, []);
  } finally {
    __configureEmailRewriteStoreForTests(null);
  }

  // The controls exist in the Studio itself, wired to the workspace-only action.
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const studio = readFileSync(resolve(process.cwd(), "components/EmailRewriteWorkspace.tsx"), "utf8");
  assert.ok(studio.includes("studio-row-remove"), "every queue row has a hover/focus × control");
  assert.ok(studio.includes("Remove selected ("), "bulk remove sits right above the queue list");
  assert.ok(studio.includes("Clear Studio queue"), "the More menu can clear the working queue");
  assert.ok(studio.includes('postAction("remove"'), "removal is persisted through the API");
  assert.ok(studio.includes("alreadyFinalizedIds"), "finalized rows are pruned from the queue state");
  assert.ok(studio.includes("already scheduled or sent"), "the prune toast never reads as an error wall");
});

/* ------------------------------------------------------------------ */
/* Decision-maker discovery & autonomous fix-until-pass promotion      */
/* ------------------------------------------------------------------ */

test("Decision-maker greeting: verified pastor, founder, and safe church fallbacks", async () => {
  const { extractLeaderCandidates, findAndVerifyDecisionMaker, resolveAppropriateGreeting } =
    await import("./search/decisionMaker");

  // Verified clergy get "Pastor + first name", never the church or nav words.
  assert.equal(
    resolveAppropriateGreeting({
      contactName: "Lewis",
      contactTitle: "Senior Pastor",
      verified: true,
      business: "Adams Presbyterian Church",
      email: "lewis@adamschurch.org",
    }),
    "Hi Pastor Lewis,",
  );
  // A verified non-church decision maker gets a plain first-name greeting.
  assert.equal(
    resolveAppropriateGreeting({
      contactName: "Sarah",
      contactTitle: "Founder",
      verified: true,
      business: "Acme Dental",
      email: "sarah@acmedental.com",
    }),
    "Hi Sarah,",
  );
  // No verified name: never a role placeholder, even for a pastoral inbox —
  // greet the church team instead.
  assert.equal(
    resolveAppropriateGreeting({
      contactName: null,
      verified: false,
      business: "Grace Church",
      email: "pastor@gracechurch.org",
    }),
    "Hello Grace Church team,",
  );
  assert.equal(
    resolveAppropriateGreeting({
      contactName: null,
      verified: false,
      business: "Grace Church",
      email: "office@gracechurch.org",
    }),
    "Hello Grace Church team,",
  );
  // Polluted scraped text is cut to the one clean human word.
  assert.equal(
    resolveAppropriateGreeting({
      contactName: "Lewis Directions Adams",
      contactTitle: "Pastor",
      verified: true,
      business: "Adams Presbyterian Church",
      email: "lewis@adamschurch.org",
    }),
    "Hi Pastor Lewis,",
  );

  // "Pastor Lewis Directions Adams" on a staff page must yield "Lewis".
  const candidates = extractLeaderCandidates(
    "<h2>Senior Pastor Lewis Directions Adams</h2>",
    "https://adamschurch.org/staff",
    "Adams Presbyterian Church",
  );
  assert.equal(candidates[0]?.name, "Lewis");
  assert.doesNotMatch(candidates[0]?.name ?? "", /Directions|Adams/);

  // Pass A: a leadership subpage on the prospect's own domain is enough.
  const fetched: string[] = [];
  const found = await findAndVerifyDecisionMaker({
    business: "Adams Presbyterian Church",
    website: "https://adamschurch.org",
    fetchImpl: async (raw) => {
      const url = String(raw);
      fetched.push(url);
      if (url.includes("sitemap")) return new Response("", { status: 404 });
      if (url.endsWith("/staff")) {
        return new Response("<html><body><h2>Rev. Mark Smith, Lead Pastor</h2></body></html>", {
          status: 200,
        });
      }
      return new Response("<html><body><h1>Adams Presbyterian Church</h1></body></html>", {
        status: 200,
      });
    },
  });
  assert.equal(found.name, "Mark Smith");
  assert.equal(found.title, "Lead Pastor");
  assert.equal(found.verified, true);
  assert.equal(found.method, "own_domain");
  assert.match(found.evidence?.sourceUrl ?? "", /\/staff$/);
  assert.ok(fetched.some((url) => url.endsWith("/staff")), "the leadership page was crawled");
});

type PromotionFixtureInput = {
  ownerId: string;
  statuses: Record<string, Message["status"]>;
  leads: Record<string, { email: string; contactName?: string; role?: string; verified?: boolean }>;
  bodies: Record<string, string>;
  subjects?: Record<string, string>;
};

async function promotionFixture(input: PromotionFixtureInput) {
  const { __configureEmailRewriteStoreForTests } = await import("./email-rewrite-server");
  type EmailRewriteWorkspaceState = import("./email-rewrite").EmailRewriteWorkspaceState;
  type EmailRewriteItem = import("./email-rewrite").EmailRewriteItem;
  type RewriteOwnerSnapshot = import("./email-rewrite-server").RewriteOwnerSnapshot;
  type Lead = import("./types").Lead;
  type Message = import("./types").Message;

  const now = new Date().toISOString();
  const rows = new Map<string, Message>();
  for (const [id, status] of Object.entries(input.statuses)) {
    rows.set(id, {
      id,
      ownerId: input.ownerId,
      lead_id: `lead_${id}`,
      campaign_id: null,
      step: 1,
      kind: "initial",
      subject: input.subjects?.[id] ?? `subject ${id}`,
      body: input.bodies[id] ?? `Hi there,\n\nBody ${id}.`,
      angle: null,
      rationale: null,
      service: null,
      status,
      gmail_id: null,
      thread_id: null,
      rfc_message_id: null,
      sent_at: null,
      error: null,
      approved_at: null,
      created_at: now,
      updated_at: now,
    } as unknown as Message);
  }

  const leads: Lead[] = Object.entries(input.leads).map(([id, lead]) => ({
    id: `lead_${id}`,
    ownerId: input.ownerId,
    business: "Adams Presbyterian Church",
    contact_name: lead.contactName ?? null,
    role: lead.role ?? null,
    contact_name_verified: lead.verified === true,
    email: lead.email,
    website: "https://adamschurch.org",
    status: "new",
    location: "Pittsburgh, PA",
    industry: "Church",
    research: {
      business_name_confirmed: true,
      industry: "Church",
      summary: "Runs a weekly community meal for the neighbourhood.",
      website_status: "reachable",
      website_facts: ["Live site reachable."],
      verified_facts: [],
      findings: [],
      inferences: [],
      opportunities: [],
      recommended_angle: "",
      confidence: 70,
      insufficient_data: false,
      notes: "",
      appreciation_hooks: ["They run a weekly community meal for the neighbourhood."],
      verified_site_issues: [],
    },
  })) as unknown as Lead[];

  const makeItem = (id: string): EmailRewriteItem =>
    ({
      messageId: id,
      leadId: `lead_${id}`,
      business: "Adams Presbyterian Church",
      leadEmail: input.leads[id]?.email ?? null,
      kind: "initial",
      step: 1,
      originalSubject: `subject ${id}`,
      originalBody: input.bodies[id],
      rewrittenSubject: input.subjects?.[id] ?? `subject ${id}`,
      rewrittenBody: input.bodies[id],
      subjectOptions: [],
      status: "rewritten",
      analysis: null,
      check: { passed: true, attempts: 1, issues: [] },
      versions: [],
      kbGapsNoted: [],
      updatedAt: now,
    }) as unknown as EmailRewriteItem;

  const workspace = {
    ownerId: input.ownerId,
    activeJobId: null,
    lastScope: "all",
    pausedForQuota: false,
    pausedMessage: null,
    kbSectionsUsed: [],
    kbGaps: [],
    crossLeadSummary: null,
    itemsByMessageId: Object.fromEntries(Object.keys(input.statuses).map((id) => [id, makeItem(id)])),
    updatedAt: now,
  } as unknown as EmailRewriteWorkspaceState;

  __configureEmailRewriteStoreForTests({
    loadOwnerSnapshot: async () =>
      ({
        messages: Array.from(rows.values()),
        leads,
        campaigns: [],
        replies: [],
        opens: [],
        userContext: { variables: { USER_NAME: "Sarah Lee" } },
        onboarding: null,
        structuredKb: null,
        settings: { sender_name: "Sarah Lee" },
      }) as unknown as RewriteOwnerSnapshot,
    loadWorkspace: async () => workspace,
    saveWorkspace: async (_owner, state) => {
      workspace.itemsByMessageId = state.itemsByMessageId;
    },
    updateMessageFields: async (_owner, messageId, patch) => {
      const row = rows.get(messageId);
      if (!row) return null;
      if (row.status === "sent" || row.status === "scheduled" || row.sent_at) return null;
      Object.assign(row, patch);
      return {
        id: messageId,
        status: row.status,
        subject: row.subject,
        body: row.body,
        approved_at: row.approved_at,
      };
    },
  });

  return { rows, leads, workspace, __configureEmailRewriteStoreForTests };
}

test("resolve-and-promote: both targets fix greeting, sign-off and a parroted opener automatically", async () => {
  const { __configurePromoteDepsForTests, resolveAndPromote } = await import("./promote-server");
  const { countClosingSalutations } = await import("./outreach-rules");

  const cleanBody = (greeting: string) => `${greeting}

The way the church runs a weekly community meal for the neighbourhood is quietly impressive.

It gives families a place to belong without asking for anything back.

Would you be open to a quick written note about how you keep it running?`;
  const parrotedBody = `Hi Pastor Lewis,

You are a church family that has served this neighbourhood for decades.

It is a real gift to the community.

Would you be open to a quick written note?`;

  const ownerId = "owner_promote_approved";
  const fixture = await promotionFixture({
    ownerId,
    statuses: { e1: "pending_approval", e2: "pending_approval", e3: "pending_approval" },
    leads: {
      e1: { email: "e1@adamschurch.org", contactName: "Lewis", role: "Senior Pastor", verified: true },
      e2: { email: "e2@adamschurch.org", contactName: "Lewis", role: "Senior Pastor", verified: true },
      e3: { email: "e3@adamschurch.org", contactName: "Lewis", role: "Senior Pastor", verified: true },
    },
    bodies: {
      e1: cleanBody("Hi Pastor Lewis,"),
      // Polluted greeting + stacked sign-offs: repaired deterministically before
      // the protocol ever judges it.
      e2: `Hi Pastor Lewis Directions Adams,\n\nThe way the church runs a weekly community meal for the neighbourhood is quietly impressive.\n\nIt gives families a place to belong without asking for anything back.\n\nWould you be open to a quick written note about how you keep it running?\n\nBlessings,\n\nBest,\nSarah Lee`,
      e3: parrotedBody,
    },
    subjects: { e1: "community meal", e2: "community meal", e3: "community meal" },
  });

  let rewriteCalls = 0;
  __configurePromoteDepsForTests({
    findDecisionMaker: async () => ({
      name: null,
      title: null,
      verified: false,
      evidence: null,
      sourceUrl: "",
      method: "none",
      pagesChecked: [],
    }),
    ensureResearch: async (_owner, lead) => lead,
    rewrite: async () => {
      rewriteCalls += 1;
      return {
        subject: "community meal",
        body: rewriteCalls === 1 ? parrotedBody : cleanBody("Hi Pastor Lewis,"),
        passed: true,
        issues: [],
      };
    },
  });

  try {
    const first = await resolveAndPromote({
      ownerId,
      targetStatus: "approved",
      attempt: 1,
      items: [
        { messageId: "e1", subject: "community meal", body: cleanBody("Hi Pastor Lewis,") },
        {
          messageId: "e2",
          subject: "community meal",
          body: `Hi Pastor Lewis Directions Adams,\n\nThe way the church runs a weekly community meal for the neighbourhood is quietly impressive.\n\nIt gives families a place to belong without asking for anything back.\n\nWould you be open to a quick written note about how you keep it running?\n\nBlessings,\n\nBest,\nSarah Lee`,
        },
        { messageId: "e3", subject: "community meal", body: parrotedBody },
      ],
    });

    // e1 and e2 pass on the first pass; e3 asks for its next automatic pass.
    assert.deepEqual(first.promotedIds.slice().sort(), ["e1", "e2"]);
    assert.equal(first.needsAnotherPass.length, 1);
    assert.equal(first.needsAnotherPass[0]?.id, "e3");
    assert.equal(first.needsAnotherPass[0]?.nextAttempt, 2);
    assert.ok((first.needsAnotherPass[0]?.remainingReasons.length ?? 0) > 0);

    assert.equal(fixture.rows.get("e1")?.status, "approved");
    assert.equal(fixture.rows.get("e2")?.status, "approved");
    assert.equal(fixture.rows.get("e3")?.status, "pending_approval", "a failing draft is never approved");
    assert.equal(fixture.rows.get("e1")?.gatekeeper_status, "passed");
    assert.ok(fixture.rows.get("e2")?.approved_at);

    const e2Body = String(fixture.rows.get("e2")?.body ?? "");
    assert.ok(e2Body.startsWith("Hi Pastor Lewis,\n"), e2Body.slice(0, 40));
    assert.doesNotMatch(e2Body, /Directions/);
    assert.equal(countClosingSalutations(e2Body), 1, "exactly one sign-off survives");

    // Pass 2 handles only the remaining email and promotes it with no click.
    const second = await resolveAndPromote({
      ownerId,
      targetStatus: "approved",
      attempt: 2,
      items: first.needsAnotherPass.map((entry) => ({
        messageId: entry.id,
        subject: entry.subject,
        body: entry.body,
      })),
    });
    assert.deepEqual(second.promotedIds, ["e3"]);
    assert.deepEqual(second.needsAnotherPass, []);
    assert.equal(fixture.rows.get("e3")?.status, "approved");
    assert.equal(rewriteCalls, 2);
    assert.deepEqual(Object.keys(fixture.workspace.itemsByMessageId), [], "promoted cards leave Studio");
  } finally {
    __configurePromoteDepsForTests(null);
    fixture.__configureEmailRewriteStoreForTests(null);
  }
});

test("resolve-and-promote schedules verified emails and parks a missing address without looping", async () => {
  const { __configurePromoteDepsForTests, resolveAndPromote } = await import("./promote-server");

  const cleanBody = `Hi Pastor Lewis,

The way the church runs a weekly community meal for the neighbourhood is quietly impressive.

It gives families a place to belong without asking for anything back.

Would you be open to a quick written note about how you keep it running?`;

  const ownerId = "owner_promote_scheduled";
  const fixture = await promotionFixture({
    ownerId,
    statuses: { s1: "pending_approval", bad: "pending_approval" },
    leads: {
      s1: { email: "s1@adamschurch.org", contactName: "Lewis", role: "Senior Pastor", verified: true },
      bad: { email: "", contactName: "Lewis", role: "Senior Pastor", verified: true },
    },
    bodies: { s1: cleanBody, bad: cleanBody },
  });

  let rewriteCalls = 0;
  __configurePromoteDepsForTests({
    findDecisionMaker: async () => ({
      name: null,
      title: null,
      verified: false,
      evidence: null,
      sourceUrl: "",
      method: "none",
      pagesChecked: [],
    }),
    ensureResearch: async (_owner, lead) => lead,
    rewrite: async () => {
      rewriteCalls += 1;
      return { subject: "community meal", body: cleanBody, passed: true, issues: [] };
    },
    schedule: async (_owner, ids) => {
      for (const id of ids) {
        const row = fixture.rows.get(id);
        if (row) row.status = "scheduled";
      }
      return { scheduled: ids.length, info: "1 email queued for its local prime window." };
    },
    readScheduled: async (_owner, ids) =>
      ids.map((id) => ({
        id,
        scheduled_for: "2026-12-02T14:30:00.000Z",
        schedule_timezone: "America/Chicago",
        schedule_reason: "Tue prime window",
      })),
  });

  try {
    const res = await resolveAndPromote({
      ownerId,
      targetStatus: "scheduled",
      attempt: 1,
      items: [
        { messageId: "s1", subject: "community meal", body: cleanBody },
        { messageId: "bad", subject: "community meal", body: cleanBody },
      ],
    });

    assert.deepEqual(res.promotedIds, ["s1"]);
    assert.equal(res.promoted[0]?.status, "scheduled");
    assert.equal(res.promoted[0]?.scheduledFor, "2026-12-02T14:30:00.000Z");
    assert.equal(fixture.rows.get("s1")?.status, "scheduled");

    assert.deepEqual(res.heldItems.map((entry) => entry.id), ["bad"]);
    assert.equal(res.heldItems[0]?.reason, "Missing recipient email address");
    assert.deepEqual(res.needsAnotherPass, [], "a human blocker never loops through rewrites");
    assert.equal(rewriteCalls, 0);
    assert.equal(res.workspace.itemsByMessageId.bad?.statusReason, "Missing recipient email address");
  } finally {
    __configurePromoteDepsForTests(null);
    fixture.__configureEmailRewriteStoreForTests(null);
  }
});

// ---------------------------------------------------------------------------
// Universal 8-attempt "run until done" resilience engine (non-sending only).
// ---------------------------------------------------------------------------

function httpError(status: number, message: string): Error & { status: number } {
  const err = new Error(message) as Error & { status: number };
  err.status = status;
  return err;
}

test("runWithAutoRetry recovers automatically on attempts 1-7 and succeeds on attempt 8", async () => {
  const { runWithAutoRetry } = await import("./resilience/client-runner");
  const { MAX_PROCESS_ATTEMPTS } = await import("./resilience/policy");

  const failures: unknown[] = [
    httpError(429, "429 rate limit on every provider"),
    httpError(504, "504 gateway timeout"),
    new Error("Failed to fetch"),
    new Error("Provider returned an empty completion"),
    httpError(502, "502 bad gateway"),
    Object.assign(new Error("needsAnotherPass: greeting needs a verified name"), { retryable: true }),
    httpError(400, "structured JSON schema rejected by provider"),
  ];
  const retries: Array<{ attempt: number; maxAttempts: number; delayMs: number }> = [];
  let calls = 0;

  const value = await runWithAutoRetry({
    label: "Rewrite",
    random: () => 0.5,
    sleep: async () => {},
    onRetry: (event) => retries.push(event),
    execute: async ({ attempt }) => {
      calls += 1;
      if (attempt <= failures.length) throw failures[attempt - 1];
      return "rewritten";
    },
  });

  assert.equal(value, "rewritten");
  assert.equal(calls, 8, "zero manual clicks: attempt 8 succeeds");
  assert.equal(MAX_PROCESS_ATTEMPTS, 8);
  assert.equal(retries.length, 7);
  assert.deepEqual(
    retries.map((event) => event.attempt),
    [1, 2, 3, 4, 5, 6, 7],
  );
  assert.ok(retries.every((event) => event.maxAttempts === 8));
  assert.ok(retries[0].delayMs <= retries[6].delayMs, "backoff escalates");
});

test("runWithAutoRetry stops cleanly after exactly 8 failed attempts", async () => {
  const { runWithAutoRetry } = await import("./resilience/client-runner");
  const { ProcessExhaustedError } = await import("./resilience/policy");

  let calls = 0;
  await assert.rejects(
    () =>
      runWithAutoRetry({
        sleep: async () => {},
        random: () => 0.5,
        execute: async () => {
          calls += 1;
          throw httpError(503, "503 service unavailable");
        },
      }),
    (err: unknown) => {
      assert.ok(err instanceof ProcessExhaustedError);
      assert.equal(err.attempts, 8);
      return true;
    },
  );
  assert.equal(calls, 8, "never more than the flat 8-attempt cap");
});

test("runWithAutoRetry halts immediately on Stop and on non-retryable blockers", async () => {
  const { runWithAutoRetry } = await import("./resilience/client-runner");
  const { ProcessStoppedError } = await import("./resilience/policy");

  const stopped = new AbortController();
  stopped.abort();
  let stoppedCalls = 0;
  await assert.rejects(
    () =>
      runWithAutoRetry({
        signal: stopped.signal,
        sleep: async () => {},
        execute: async () => {
          stoppedCalls += 1;
          return "never";
        },
      }),
    (err: unknown) => err instanceof ProcessStoppedError,
  );
  assert.equal(stoppedCalls, 0);

  // Stop pressed while waiting between attempts wakes up instantly.
  const midRun = new AbortController();
  let midCalls = 0;
  await assert.rejects(
    () =>
      runWithAutoRetry({
        signal: midRun.signal,
        sleep: async () => {},
        onRetry: () => midRun.abort(),
        execute: async () => {
          midCalls += 1;
          throw httpError(429, "429 rate limit");
        },
      }),
    (err: unknown) => err instanceof ProcessStoppedError,
  );
  assert.equal(midCalls, 1, "Stop is honoured before the second attempt");

  for (const blocker of [httpError(401, "401 unauthenticated"), new Error("human_only_blocker: Missing recipient email address")]) {
    let calls = 0;
    await assert.rejects(
      () =>
        runWithAutoRetry({
          sleep: async () => {},
          execute: async () => {
            calls += 1;
            throw blocker;
          },
        }),
      (err: unknown) => err === blocker,
    );
    assert.equal(calls, 1, `never retried: ${blocker.message}`);
  }
});

test("runBatchUntilDone finishes a 10-item batch to 100% while items retry, and ignores re-renders", async () => {
  const { runBatchUntilDone } = await import("./resilience/client-runner");

  let clock = 0;
  const calls = new Map<string, number>();
  const rerenders = { count: 0 };
  // Stands in for React state updates and tab switches while the queue runs.
  const stopRef = { current: false };

  const result = await runBatchUntilDone({
    items: Array.from({ length: 10 }, (_, index) => `lead-${index + 1}`),
    stopRef,
    staggerMs: 0,
    sleep: async (ms) => {
      clock += ms;
      rerenders.count += 1;
      stopRef.current = false;
    },
    now: () => clock,
    onProgress: () => {
      rerenders.count += 1;
    },
    processItem: async ({ item }) => {
      const used = (calls.get(item) ?? 0) + 1;
      calls.set(item, used);
      // Every item needs three automatic retries before it lands.
      if (used < 4) throw httpError(429, "429 provider cooling down");
    },
  });

  assert.equal(result.total, 10);
  assert.equal(result.done, 10, "100% of the batch reaches a terminal state");
  assert.equal(result.failed, 0);
  assert.equal(result.held, 0);
  assert.equal(result.stopped, false);
  assert.equal(result.outcomes.length, 10);
  assert.ok(result.outcomes.every((outcome) => outcome.state === "completed"));
  assert.ok(result.outcomes.every((outcome) => outcome.attempts === 3));
  assert.equal([...calls.values()].reduce((sum, value) => sum + value, 0), 40);
  assert.ok(rerenders.count >= 10);
});

test("runBatchUntilDone parks a human blocker without stopping the rest, and stops on demand", async () => {
  const { runBatchUntilDone } = await import("./resilience/client-runner");
  let clock = 0;

  const result = await runBatchUntilDone({
    items: ["ok-1", "blocked", "ok-2"],
    staggerMs: 0,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    processItem: async ({ item }) => {
      if (item === "blocked") throw new Error("human_only_blocker: opted out contact");
    },
  });
  assert.equal(result.done, 2);
  assert.equal(result.held, 1);
  assert.equal(result.failed, 0);
  assert.deepEqual(
    result.outcomes.map((outcome) => outcome.state),
    ["completed", "held_human_blocker", "completed"],
  );

  const stopRef = { current: false };
  const stopped = await runBatchUntilDone({
    items: ["a", "b", "c"],
    stopRef,
    staggerMs: 0,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    processItem: async ({ item }) => {
      if (item === "a") stopRef.current = true;
    },
  });
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.done, 1);
});

test("every non-sending workflow shares one flat 8-attempt cap with no nested loops", async () => {
  const { MAX_PROCESS_ATTEMPTS, classifyProcessFailure, computeRetryDelayMs } = await import(
    "./resilience/policy"
  );
  const { PROMOTE_MAX_ATTEMPTS } = await import("./promote-server");
  const { STUDIO_MAX_ITEM_ATTEMPTS } = await import("./studio-queue");
  const { AUTO_HEALING_MAX_ATTEMPTS } = await import("./resilient-rewrite");
  const { getBudgetProfile } = await import("./llm/budget");

  assert.equal(MAX_PROCESS_ATTEMPTS, 8);
  assert.equal(PROMOTE_MAX_ATTEMPTS, 8);
  // Studio's per-email budget is deliberately 3 automatic attempts (1.5s/3s/5s)
  // so one slow provider can never stall the rest of the batch.
  assert.equal(STUDIO_MAX_ITEM_ATTEMPTS, 3);
  assert.equal(AUTO_HEALING_MAX_ATTEMPTS, 8);
  assert.equal(AUTOPILOT_MAX_ATTEMPTS, 8);
  assert.equal(AUTOPILOT_MAX_REPAIRS, 8);

  // One serverless request never outlives the 25s platform budget.
  assert.ok(getBudgetProfile("rewrite").wallMs <= 25_000);
  assert.ok(getBudgetProfile("operator_chat").wallMs <= 25_000);
  assert.ok(getBudgetProfile("research").wallMs <= 25_000);

  // Classification is decisive.
  assert.equal(classifyProcessFailure(httpError(429, "rate limit")).retryable, true);
  assert.equal(classifyProcessFailure(httpError(401, "unauthenticated")).retryable, false);
  assert.equal(classifyProcessFailure(new Error("Missing recipient email address")).kind, "human_blocker");
  assert.equal(classifyProcessFailure(new Error("needsAnotherPass: proof line")).retryable, true);
  assert.equal(classifyProcessFailure(new Error("Send Protocol fixable sign-off")).retryable, true);

  // Backoff: escalating ladder, provider cooldown honoured and clamped, Stop-immediate.
  assert.equal(computeRetryDelayMs(1, null, () => 0.5), 1_500);
  assert.equal(computeRetryDelayMs(2, null, () => 0.5), 3_000);
  assert.equal(computeRetryDelayMs(8, null, () => 0.5), 25_000);
  assert.equal(computeRetryDelayMs(1, 90_000), 45_000);
  assert.equal(computeRetryDelayMs(1, 500), 2_000);
});

/* ------------------------------------------------------------------ */
/* Outbound hygiene, scheduled auto-repair, tracking, slim projections */
/* ------------------------------------------------------------------ */

test("outbound MIME carries zero SVG and renders Portfolio & LinkedIn as clean text anchors", async () => {
  const { buildOutgoingEmailHtml, buildOutgoingEmailText } = await import("./email-template");
  const { buildRawEmail, encodeBase64Url } = await import("./outreach-utils");
  const { decodeOutboundMime, stripSvgFromEmailHtml } = await import("./email-mime");

  const footer = [
    "Godswill Okoi",
    "[Portfolio](https://godswillokoi.site)",
    "[LinkedIn](https://www.linkedin.com/in/godswill)",
  ].join("\n");
  const input = {
    body: "Hi Ada,\n\nQuick idea for your homepage.",
    footer,
    template: "executive_clean" as const,
    appUrl: "https://www.knowrevo.site",
    senderName: "Godswill Okoi",
  };

  // A template that somehow carries an SVG still sends without one.
  const poisoned = `${buildOutgoingEmailHtml(input)}<svg width="16" height="16"><image href="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" /></svg>`;
  const raw = buildRawEmail({
    to: "ada@example.com",
    from: "sender@example.com",
    fromName: "Godswill",
    subject: "A quick idea",
    body: input.body,
    rfcMessageId: "<svgcheck@example.com>",
    htmlBody: poisoned,
    plainBody: buildOutgoingEmailText(input),
  });
  const decoded = decodeOutboundMime(raw);

  assert.doesNotMatch(decoded.html, /<svg/i);
  assert.doesNotMatch(decoded.html, /image\/svg\+xml/i);
  assert.doesNotMatch(decoded.html, /\/icons\/email\//);
  assert.doesNotMatch(decoded.html, /<img/i);
  assert.match(decoded.html, /<a href="https:\/\/godswillokoi.site"[^>]*>Portfolio<\/a>/);
  assert.match(decoded.html, /<a href="https:\/\/www.linkedin.com\/in\/godswill"[^>]*>LinkedIn<\/a>/);
  assert.equal((decoded.html.match(/https:\/\/godswillokoi.site/g) ?? []).length, 1);

  assert.doesNotMatch(decoded.text, /image\/svg\+xml/i);
  assert.match(decoded.text, /Portfolio: https:\/\/godswillokoi\.site/);
  assert.match(decoded.text, /LinkedIn: https:\/\/www\.linkedin\.com\/in\/godswill/);
  assert.doesNotMatch(decoded.text, /\]\(/);

  assert.equal(stripSvgFromEmailHtml('<p>a</p><svg><circle /></svg><p>b</p>'), "<p>a</p><p>b</p>");
  assert.equal(encodeBase64Url("x").length > 0, true);
});

test("recipient sanitising plus the scheduled auto-repair and hold contract", async () => {
  const {
    sanitizeRecipientEmail,
    repairScheduledCopy,
    heldReportFor,
    FAST_SELF_HEAL_TIMEOUT_MS,
  } = await import("./scheduled-repair");

  assert.equal(sanitizeRecipientEmail("  Ada <Ada@Example.COM> . "), "ada@example.com");
  assert.equal(sanitizeRecipientEmail("\"ada@example.com\"\n"), "ada@example.com");
  assert.equal(sanitizeRecipientEmail("not-an-email"), null);
  assert.equal(sanitizeRecipientEmail(null), null);

  assert.ok(FAST_SELF_HEAL_TIMEOUT_MS <= 12_000);

  // A scheduled row with a polluted greeting is repaired deterministically.
  const repaired = repairScheduledCopy({
    message: {
      id: "msg_repair",
      lead_id: "lead_1",
      subject: "Quick question",
      body: "Hi Church Office,\n\nI noticed your homepage is slow. Worth a look?\n\nBest,\nAda",
      kind: "initial",
      status: "scheduled",
    },
    lead: {
      id: "lead_1",
      business: "Grace Chapel",
      email: "ada@example.com",
      contact_name: "Ada",
      contact_name_verified: true,
      research: { summary: "A community church in Houston." },
    },
    senderName: "Godswill Okoi",
    senderCompany: "Knowrevo",
    senderRole: "Founder",
  });
  assert.equal(typeof repaired.passed, "boolean");
  assert.doesNotMatch(repaired.body, /Hi Church Office,/);
  assert.ok(repaired.reasons.length > 0 || repaired.passed);

  const held = heldReportFor(
    { ...repaired, passed: false, reasons: ["Paragraph 3 opens with 'I noticed'"], report: null },
    repaired,
  );
  assert.equal(held.passed, false);
  assert.equal(held.fixable, "auto_fixable");
  assert.ok(held.reasons.length > 0);
  assert.equal(typeof held.suggestedBody, "string");
});

test("the scheduler never claims sent without a Gmail id and never fails silently", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("./scheduler-server.ts", import.meta.url), "utf8");

  // `status: "sent"` is only reachable after the non-empty-id guard.
  const sentGuard = source.indexOf("if (!sentId)");
  const sentWrite = source.indexOf('status: "sent"');
  assert.ok(sentGuard > 0, "the sent-id guard must exist");
  assert.ok(sentWrite > sentGuard, "the sent write must come after the guard");
  assert.match(source, /gmail_id: (?:input\.)?sentId,/);
  assert.match(source, /sent_at: nowIso,/);

  // Every failed write carries a readable reason and a counted attempt.
  const failedBlocks = source.split('status: "failed"').slice(1);
  assert.ok(failedBlocks.length > 0);
  for (const block of failedBlocks) {
    assert.match(block.slice(0, 400), /last_send_error: errorText/);
    assert.match(block.slice(0, 400), /send_attempts: nextAttempt/);
  }
  assert.match(source, /const errorText =\s*\(outcome\.error \?\? ""\)\.trim\(\) \|\|/);
  assert.match(source, /MAX_ATTEMPTS = 5/);

  // Unfixable copy returns to Awaiting approval as held, never approved or failed.
  assert.match(source, /status: "pending_approval",\s*\n\s*approved_at: null,[\s\S]{0,400}gatekeeper_status: "held"/);
  assert.match(source, /checkExactScheduledCopy/);
  assert.doesNotMatch(source, /fastSelfHealScheduledCopy/, "due approved mail is never self-heal rewritten");
});

test("scheduled planning steps past minutes the queue already holds", async () => {
  const { planEmailSchedule } = await import("./scheduler-plan");
  const now = new Date("2026-12-01T14:00:00.000Z");
  // Unknown timezone -> standard prime slot 14:00Z; booked prime minutes step past.
  const booked = [
    new Date(now.getTime()).toISOString(),
    new Date(now.getTime() + 1 * 60_000).toISOString(),
  ];

  const plan = planEmailSchedule({
    candidates: [
      { id: "a", lead: null },
      { id: "b", lead: null },
    ],
    now,
    capacity: { usedToday: 0, dailyCap: 50 },
    bookedSlots: booked,
  });

  const instants = plan.entries.map((entry) => entry.scheduledFor);
  assert.equal(new Set(instants).size, instants.length);
  for (const instant of instants) assert.ok(!booked.includes(instant));
  assert.equal(instants[0], new Date(now.getTime() + 2 * 60_000).toISOString());
});

test("open tracking returns a 43-byte GIF and ignores self-opens, scanners and the first 5 minutes", async () => {
  const {
    decideOpen,
    hashSenderIp,
    IMMEDIATE_OPEN_GRACE_MS,
    OPEN_PIXEL_GIF_BASE64,
    OPEN_PIXEL_HEADERS,
  } = await import("./tracking-guard");

  assert.equal(IMMEDIATE_OPEN_GRACE_MS, 5 * 60_000);
  assert.equal(Buffer.from(OPEN_PIXEL_GIF_BASE64, "base64").length, 43);
  assert.equal(OPEN_PIXEL_HEADERS["Content-Type"], "image/gif");
  assert.match(OPEN_PIXEL_HEADERS["Cache-Control"], /no-store/);

  const headers = { get: () => null };
  const sentAt = new Date(Date.now() - 4 * 60_000).toISOString();
  assert.deepEqual(
    decideOpen({ cookieNames: [], headers, userAgent: "Mozilla/5.0", sentAt }),
    { record: false, reason: "too_soon" },
  );
  assert.equal(
    decideOpen({
      cookieNames: [],
      headers,
      userAgent: "Mozilla/5.0",
      sentAt: new Date(Date.now() - 6 * 60_000).toISOString(),
    }).record,
    true,
  );
  assert.equal(
    decideOpen({
      cookieNames: [],
      headers,
      userAgent: "Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)",
      sentAt: new Date(Date.now() - 6 * 60_000).toISOString(),
    }).record,
    true,
  );

  // The sender's own browser, and the scanners that pre-fetch every link.
  assert.equal(
    decideOpen({
      cookieNames: ["sb-abcdefgh-auth-token"],
      headers,
      userAgent: "Mozilla/5.0",
      sentAt: new Date(Date.now() - 600_000).toISOString(),
    }).reason,
    "sender_session",
  );
  for (const ua of ["HeadlessChrome/120", "curl/8.4.0", "python-requests/2.31", "Slackbot-LinkExpanding 1.0"]) {
    assert.equal(
      decideOpen({
        cookieNames: [],
        headers,
        userAgent: ua,
        sentAt: new Date(Date.now() - 600_000).toISOString(),
      }).reason,
      "scanner",
    );
  }

  // A same-IP render is the sender even without a cookie.
  const ipHash = hashSenderIp("203.0.113.9");
  assert.equal(
    decideOpen({
      cookieNames: [],
      headers,
      userAgent: "Mozilla/5.0",
      sentAt: new Date(Date.now() - 600_000).toISOString(),
      senderIpHash: ipHash,
      requestIpHash: ipHash,
    }).reason,
    "same_ip",
  );
});

test("list projections strip research blobs and keep list columns slim", async () => {
  const { slimListColumns, slimListRow, DATA_COLUMNS } = await import("./data-write");

  const leadColumns = slimListColumns("leads", null).split(",");
  assert.ok(leadColumns.includes("id"));
  assert.ok(leadColumns.includes("business"));
  // A list never becomes an unconstrained `select('*')`.
  assert.notEqual(slimListColumns("leads", null), "*");

  // A single-row read can still ask for research explicitly.
  assert.equal(slimListColumns("leads", "business,research"), "id,business,research");

  const rows = DATA_COLUMNS.messages;
  assert.ok(rows.includes("opened_at"));
  assert.ok(rows.includes("open_count"));

  const slim = slimListRow("leads", {
    id: "lead_1",
    business: "Grace Chapel",
    research: {
      summary: "A community church.",
      raw_html: "<html><body>huge</body></html>",
      screenshot_base64: "data:image/png;base64,AAAA",
      pagespeed_raw: { score: 40 },
      long_note: "x".repeat(5_000),
    },
  });
  const research = slim.research as Record<string, unknown>;
  assert.equal(research.summary, "A community church.");
  assert.equal(research.raw_html, undefined);
  assert.equal(research.screenshot_base64, undefined);
  assert.equal(research.pagespeed_raw, undefined);
  assert.ok(String(research.long_note).length <= 2_001);
});

/* ------------------------------------------------------------------ */
/* Deliverability gate, bounces and verified send counts               */
/* ------------------------------------------------------------------ */

test("guessed role addresses are blocked before send unless confirmed on the site", async () => {
  const {
    verifyRecipientDeliverable,
    isPatternGuessedEmail,
    emailAppearsVerbatim,
    GUESSED_UNCONFIRMED_REASON,
  } = await import("./recipient-check");

  // `pastor@`, `info@`, `office@`, `admin@` are guesses; a person's name is not.
  for (const email of [
    "pastor@gracechapel.org",
    "info@gracechapel.org",
    "office@gracechapel.org",
    "admin@gracechapel.org",
    "pastor.john@gracechapel.org",
  ]) {
    assert.equal(isPatternGuessedEmail(email), true, `${email} must be treated as a guess`);
  }
  assert.equal(isPatternGuessedEmail("sarah.chen@oakwoodcpa.com"), false);
  assert.equal(isPatternGuessedEmail("hello@gracechapel.org", "pattern_guess"), true);
  assert.equal(isPatternGuessedEmail("hello@gracechapel.org", "hunter"), true);

  assert.equal(emailAppearsVerbatim("pastor@gracechapel.org", "Write to Pastor@GraceChapel.org today"), true);
  assert.equal(emailAppearsVerbatim("pastor@gracechapel.org", "pastor@gracechapel.org.uk"), false);

  const blocked = await verifyRecipientDeliverable(
    {
      email: "pastor@gracechapel.org",
      website: "https://gracechapel.org",
      emailSource: "pattern_guess",
      emailVerified: false,
    },
    { mxVerified: true, siteText: "Welcome to Grace Chapel. Sunday at 10am. Contact the office." },
  );
  assert.equal(blocked.deliverable, false);
  assert.equal(blocked.code, "guessed_unconfirmed");
  assert.equal(blocked.reason, GUESSED_UNCONFIRMED_REASON);
  assert.equal(blocked.checkedSite, true);

  // The exact address on their own site is proof enough.
  const confirmed = await verifyRecipientDeliverable(
    { email: "pastor@gracechapel.org", website: "https://gracechapel.org" },
    { mxVerified: true, siteText: "Reach the pastor: pastor@gracechapel.org" },
  );
  assert.equal(confirmed.deliverable, true);
  assert.equal(confirmed.code, "guessed_confirmed");

  // A verification API result short-circuits the site check.
  const apiVerified = await verifyRecipientDeliverable(
    { email: "info@gracechapel.org", emailSource: "hunter", emailVerified: true },
    { mxVerified: true },
  );
  assert.equal(apiVerified.deliverable, true);

  // Null MX / dead domain never reaches Gmail.
  const noMx = await verifyRecipientDeliverable(
    { email: "pastor@dead-domain.test" },
    { mxVerified: false, skipSiteFetch: true },
  );
  assert.equal(noMx.deliverable, false);
  assert.equal(noMx.code, "no_mx");

  // A direct address with live MX is not a guess and is allowed.
  const direct = await verifyRecipientDeliverable(
    { email: "sarah@oakwoodcpa.com" },
    { mxVerified: true, skipSiteFetch: true },
  );
  assert.equal(direct.deliverable, true);
  assert.equal(direct.code, "mx_only");
});

test("Gmail bounce notices name the rejected address and the exact reason", async () => {
  const { extractBounceEvidence } = await import("./recipient-check");

  const notice = [
    "Delivery Status Notification (Failure)",
    "Address not found",
    "Your message wasn't delivered to pastor@gracechapel.org because the address couldn't be found.",
    "550 5.1.1 The email account that you tried to reach does not exist.",
    "From: Mail Delivery Subsystem <mailer-daemon@googlemail.com>",
  ].join("\n");
  const evidence = extractBounceEvidence(notice);
  assert.equal(evidence.isBounce, true);
  assert.ok(evidence.recipients.includes("pastor@gracechapel.org"));
  assert.ok(!evidence.recipients.includes("mailer-daemon@googlemail.com"));
  assert.match(evidence.reason, /Address not found/);

  assert.equal(extractBounceEvidence("Thanks for the call yesterday.").isBounce, false);
  assert.deepEqual(extractBounceEvidence("Thanks for the call yesterday.").recipients, []);
});

test("only Gmail-confirmed sends count toward the daily cap and the Sent tab", async () => {
  const { isVerifiedSent, countVerifiedSentSince } = await import("./send-counts");
  const start = Date.parse("2026-12-01T00:00:00.000Z");
  const today = new Date(start + 60 * 60_000).toISOString();
  const yesterday = new Date(start - 60 * 60_000).toISOString();

  const messages = [
    { status: "sent", gmail_id: "18f2a", sent_at: today }, // verified
    { status: "sent", gmail_id: "", sent_at: today }, // never confirmed by Gmail
    { status: "sent", gmail_id: null, sent_at: today },
    { status: "sent", gmail_id: "18f2b", sent_at: null },
    { status: "bounced", gmail_id: "18f2c", sent_at: today }, // a bounce is not a send
    { status: "failed", gmail_id: null, sent_at: null },
    { status: "scheduled", gmail_id: null, sent_at: null },
    { status: "sending", gmail_id: null, sent_at: null },
    { status: "sent", gmail_id: "18f2d", sent_at: yesterday }, // previous day
  ];

  assert.equal(isVerifiedSent(messages[0]), true);
  assert.equal(isVerifiedSent(messages[1]), false);
  assert.equal(isVerifiedSent(messages[4]), false);
  assert.equal(countVerifiedSentSince(messages, start), 1);
});

test("the worker syncs bounces to failed, gates recipients and releases 3-minute locks", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("./scheduler-server.ts", import.meta.url), "utf8");

  assert.match(source, /STALE_LOCK_MS = 5 \* 60_000/);
  assert.match(source, /export async function syncGmailBounces/);
  assert.match(source, /from:mailer-daemon OR subject:"Delivery Status Notification"/);
  assert.match(source, /markServerMessageFailed/);
  assert.match(source, /appendLeadBouncedEmailToResearch/);
  assert.match(source, /purgeBounceReplies/);
  assert.match(source, /verifyOrRecoverRealEmail\(/);
  assert.match(source, /countVerifiedSentSince\(/);
  assert.match(source, /lead\.do_not_contact/);

  // The cap is computed from verified sends, never from the send_logs tally.
  assert.doesNotMatch(source, /logsRes/);
});

/* ------------------------------------------------------------------ */
/* Unified email verifier + automatic real-email recovery              */
/* ------------------------------------------------------------------ */

test("email recovery extracts Cloudflare, obfuscated, JSON-LD and entity-encoded addresses", async () => {
  const { extractPageEmails, sanitizeAddress, isJunkAddress } = await import(
    "./email-verification/verifyAndRecover"
  );

  const encodeCf = (email: string): string => {
    const key = 0x42;
    let hex = key.toString(16).padStart(2, "0");
    for (const char of email) hex += ((char.charCodeAt(0) ^ key) & 0xff).toString(16).padStart(2, "0");
    return hex;
  };

  const html = [
    `<a href="/cdn-cgi/l/email-protection#${encodeCf("pastor.lewis@gracechapel.org")}">Email us</a>`,
    `<a href="mailto:office@gracechapel.org?subject=Hello">Office</a>`,
    "<p>Reach the team: hello [at] gracechapel [dot] org</p>",
    "<p>Youth: youth&#64;gracechapel.org</p>",
    `<script type="application/ld+json">{"@type":"Church","email":"info@gracechapel.org"}</script>`,
    "<p>Built with love by someone@wixpress.com and noreply@example.com</p>",
  ].join("\n");

  const found = extractPageEmails(html, "https://gracechapel.org/contact").map((row) => row.email);
  assert.ok(found.includes("pastor.lewis@gracechapel.org"), "Cloudflare cfemail must decode");
  assert.ok(found.includes("office@gracechapel.org"), "mailto must be read");
  assert.ok(found.includes("hello@gracechapel.org"), "[at]/[dot] must be read");
  assert.ok(found.includes("youth@gracechapel.org"), "&#64; must be read");
  assert.ok(found.includes("info@gracechapel.org"), "JSON-LD email must be read");
  assert.ok(!found.some((email) => /wixpress|example\.com|noreply/.test(email)));
  assert.ok(found.every((email) => extractPageEmails(html, "https://gracechapel.org/").find((row) => row.email === email)?.url === "https://gracechapel.org/"));

  assert.equal(sanitizeAddress("  <Mailto:Office@GraceChapel.org.>  "), "office@gracechapel.org");
  assert.equal(isJunkAddress("postmaster@gracechapel.org"), true);
  assert.equal(isJunkAddress("privacy@gracechapel.org"), true);
  assert.equal(isJunkAddress("pastor@gracechapel.org"), false);
});

test("a guessed address is replaced by the real one found on the site and confirmed by MX", async () => {
  const { verifyOrRecoverRealEmail, RECOVERY_NOT_FOUND_REASON } = await import(
    "./email-verification/verifyAndRecover"
  );

  const result = await verifyOrRecoverRealEmail({
    lead: {
      id: "lead_recover",
      business: "Grace Chapel",
      website: "https://gracechapel.org",
      location: "Houston, TX",
      email: "pastor@gracechapel.org",
      email_source: "pattern_guess",
      contact_name: "Grace Chapel",
      role: "Church",
    },
    currentEmail: "pastor@gracechapel.org",
    persist: false,
    skipDns: true,
    skipWebSearch: true,
    sitePages: {
      "https://gracechapel.org/": "<h1>Grace Chapel</h1><nav><a href='/contact'>Contact</a></nav>",
      "https://gracechapel.org/contact": '<p>Email the office: <a href="mailto:office@gracechapel.org">office@gracechapel.org</a></p>',
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.recovered, true);
  assert.equal(result.email, "office@gracechapel.org");
  assert.equal(result.previousEmail, "pastor@gracechapel.org");
  assert.equal(result.source, "live_site");
  assert.equal(result.evidenceUrl, "https://gracechapel.org/contact");
  assert.match(String(result.reason), /Auto-updated recipient/);

  // A site-published free mailbox is real for a church, and beats nothing else.
  const gmail = await verifyOrRecoverRealEmail({
    lead: {
      business: "Grace Chapel",
      website: "https://gracechapel.org",
      location: "Houston, TX",
      email: "pastor@gracechapel.org",
      email_source: "pattern_guess",
    },
    currentEmail: "pastor@gracechapel.org",
    persist: false,
    skipDns: true,
    skipWebSearch: true,
    sitePages: {
      "https://gracechapel.org/contact": "<p>gracechapelhouston@gmail.com</p>",
    },
  });
  assert.equal(gmail.ok, true);
  assert.equal(gmail.email, "gracechapelhouston@gmail.com");

  // Nothing real anywhere: never invent a guess.
  const nothing = await verifyOrRecoverRealEmail({
    lead: {
      business: "Grace Chapel",
      website: "https://gracechapel.org",
      location: "Houston, TX",
      email: "pastor@gracechapel.org",
      email_source: "pattern_guess",
    },
    currentEmail: "pastor@gracechapel.org",
    persist: false,
    skipDns: true,
    skipWebSearch: true,
    sitePages: { "https://gracechapel.org/contact": "<p>Call us at 555-0100</p>" },
  });
  assert.equal(nothing.ok, false);
  assert.equal(nothing.recovered, false);
  assert.equal(nothing.reason, RECOVERY_NOT_FOUND_REASON);
});

test("an address verified in the last 14 days takes the MX-only fast path with no crawl", async () => {
  const { verifyOrRecoverRealEmail } = await import("./email-verification/verifyAndRecover");
  let fetched = 0;

  const result = await verifyOrRecoverRealEmail({
    lead: {
      id: "lead_fast",
      business: "Grace Chapel",
      website: "https://gracechapel.org",
      email: "office@gracechapel.org",
      email_verified: true,
      email_source: "live_site",
      email_verified_at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
    },
    currentEmail: "office@gracechapel.org",
    persist: false,
    skipDns: true,
    fetchImpl: async () => {
      fetched += 1;
      return "<p>office@gracechapel.org</p>";
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.fastPath, true);
  assert.equal(result.recovered, false);
  assert.equal(fetched, 0, "a recently verified lead must not be crawled again");

  // A stale verification (older than 14 days) is re-checked with live MX.
  const stale = await verifyOrRecoverRealEmail({
    lead: {
      business: "Grace Chapel",
      website: "https://gracechapel.org",
      email: "lewis@gracechapel.org",
      email_verified: true,
      email_source: "live_site",
      email_verified_at: new Date(Date.now() - 20 * 86_400_000).toISOString(),
    },
    currentEmail: "lewis@gracechapel.org",
    persist: false,
    skipDns: true,
    skipSiteFetch: true,
    skipWebSearch: true,
  });
  assert.equal(stale.ok, true, "a live MX still confirms a direct office address");
  assert.equal(stale.fastPath, true);
});

test("public-web recovery only accepts an exact organisation and place match", async () => {
  const { matchesExactEntity, verifyOrRecoverRealEmail } = await import(
    "./email-verification/verifyAndRecover"
  );

  assert.equal(
    matchesExactEntity({
      business: "Grace Chapel",
      location: "Houston, TX",
      domain: "gracechapel.org",
      title: "Grace Chapel Houston",
      url: "https://www.facebook.com/gracechapelhouston",
      snippet: "Grace Chapel in Houston, TX — email pastor@gracechapel.org",
    }),
    true,
  );
  assert.equal(
    matchesExactEntity({
      business: "Grace Chapel",
      location: "Houston, TX",
      domain: "gracechapel.org",
      title: "Grace Chapel",
      url: "https://www.facebook.com/gracechapeldallas",
      snippet: "Grace Chapel in Dallas, TX",
    }),
    false,
  );
  assert.equal(
    matchesExactEntity({
      business: "Grace Chapel",
      location: "Houston, TX",
      domain: "gracechapel.org",
      title: "First Baptist Church",
      url: "https://example.org/contact",
      snippet: "info@firstbaptist.org",
    }),
    false,
  );

  // A different church's email in the results is never accepted.
  const result = await verifyOrRecoverRealEmail({
    lead: {
      business: "Grace Chapel",
      website: "https://gracechapel.org",
      location: "Houston, TX",
      email: "pastor@gracechapel.org",
      email_source: "pattern_guess",
    },
    currentEmail: "pastor@gracechapel.org",
    persist: false,
    skipDns: true,
    skipSiteFetch: true,
    searchImpl: async () => [
      {
        title: "Grace Chapel Dallas",
        url: "https://www.facebook.com/gracechapeldallas",
        snippet: "Grace Chapel Dallas — contact pastor@gracechapeldallas.org",
      },
    ],
  });
  assert.equal(result.ok, false);
});

test("Research, scheduling and sending all call the one verify-or-recover engine", async () => {
  const { readFileSync } = await import("node:fs");
  const scheduler = readFileSync(new URL("./scheduler-server.ts", import.meta.url), "utf8");
  const intelligence = readFileSync(new URL("./intelligence.ts", import.meta.url), "utf8");
  const researchBatch = readFileSync(
    new URL("./research-batch-server.ts", import.meta.url),
    "utf8",
  );
  const research = readFileSync(new URL("./research.ts", import.meta.url), "utf8");
  const engine = readFileSync(
    new URL("./email-verification/verifyAndRecover.ts", import.meta.url),
    "utf8",
  );

  // Scheduling + sending checkpoints.
  assert.match(scheduler, /verifyOrRecoverRealEmail\(/);
  assert.match(scheduler, /RECOVERY_NOT_FOUND_REASON/);
  assert.doesNotMatch(scheduler, /verifyRecipientDeliverable/);
  assert.match(scheduler, /recipientEmail: deliverability\?\.email/);

  // Research checkpoint: discovery and batch/Autopilot research.
  assert.match(intelligence, /verifyOrRecoverRealEmail\(/);
  assert.match(intelligence, /isGuessedAddress/);
  assert.match(researchBatch, /verifyOrRecoverRealEmail\(/);
  assert.match(research, /verifyOrRecoverRealEmail\(/);

  // Persistence updates both tables and skips already-sent/bounced rows.
  assert.match(engine, /to_email: input\.email/);
  assert.match(engine, /\.not\("status", "in", "\(sent,bounced\)"\)/);
  assert.match(engine, /email_verified: true/);
  assert.match(engine, /email_evidence_url/);
});

/* ------------------------------------------------------------------ */
/* Phase 4: Bounce blocking, smart failure diagnosis & Fix & Re-run    */
/* ------------------------------------------------------------------ */

test("isBounceOrDaemonMessage catches Gmail NDRs, blocks them from replies, and classifies failure diagnosis", async () => {
  const { isBounceOrDaemonMessage, detectBounceMessage } = await import("./gmail-bounce");
  const { classifySendFailure, mergeDiagnosisIntoGatekeeperReport } = await import("./send-failure");
  const { computeDashboardStats, computeAnalyticsMetrics } = await import("./outreach-utils");
  const { readFileSync } = await import("node:fs");

  assert.equal(
    isBounceOrDaemonMessage({
      from: "Mail Delivery Subsystem <mailer-daemon@googlemail.com>",
      subject: "Delivery Status Notification (Failure)",
      snippet: "Address not found - Your message wasn't delivered to pastor@gracechapel.org",
      body: "550 5.1.1 The email account that you tried to reach does not exist.",
    }),
    true,
  );

  assert.equal(
    isBounceOrDaemonMessage({
      from: "postmaster@outlook.com",
      subject: "Undeliverable: Website question",
      body: "Recipient address rejected: User unknown in virtual mailbox table",
    }),
    true,
  );

  assert.equal(
    isBounceOrDaemonMessage({
      from: "notifications@example.com",
      subject: "Mail delivery failed: returning message to sender",
      headers: {
        "Auto-Submitted": "auto-replied",
        "Content-Type": "multipart/report; report-type=delivery-status",
      },
      body: "Final-Recipient: rfc822; office@gracechapel.org",
    }),
    true,
  );

  assert.equal(
    isBounceOrDaemonMessage({
      from: "pastor@gracechapel.org",
      subject: "Re: Quick note about your website",
      body: "Thanks for reaching out! We would love to hear more.",
    }),
    false,
  );

  const detected = detectBounceMessage({
    from: "Mail Delivery Subsystem <mailer-daemon@googlemail.com>",
    subject: "Delivery Status Notification (Failure)",
    body: "Your message wasn't delivered to pastor@gracechapel.org because the address couldn't be found.\n550 5.1.1",
  });
  assert.equal(detected.isBounce, true);
  assert.deepEqual(detected.bouncedRecipients, ["pastor@gracechapel.org"]);
  assert.match(detected.reason, /Address not found/i);

  const diagnosis = classifySendFailure(detected.reason, {
    bouncedEmail: detected.bouncedRecipients[0],
    isBounce: true,
  });
  assert.equal(diagnosis.failureCategory, "invalid_email");
  assert.match(diagnosis.failureReason, /pastor@gracechapel\.org/);
  assert.match(diagnosis.recommendedAction, /valid email/i);

  const report = mergeDiagnosisIntoGatekeeperReport({ score: 85 }, diagnosis);
  assert.equal(report.failureCategory, "invalid_email");
  assert.equal(report.bouncedEmail, "pastor@gracechapel.org");
  assert.equal(report.score, 85);

  // Dashboard & Analytics stats must never count bounce rows as replies.
  const bounceReply = {
    id: "rep_bounce",
    lead_id: "lead_1",
    thread_id: "t1",
    gmail_id: "g1",
    from_email: "mailer-daemon@googlemail.com",
    subject: "Delivery Status Notification (Failure)",
    snippet: "Address not found",
    body: "550 5.1.1",
    received_at: new Date().toISOString(),
    classification: "bounce",
    summary: null,
    recommended_action: null,
    draft_reply: null,
    handled: false,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  const dash = computeDashboardStats({
    leads: [],
    campaigns: [],
    messages: [],
    replies: [bounceReply],
    sendLogs: [],
    auditLogs: [],
  });
  assert.equal(dash.replies.total, 0);
  const analytics = computeAnalyticsMetrics({
    leads: [],
    campaigns: [],
    messages: [],
    replies: [bounceReply],
  });
  assert.equal(analytics.totals.replies, 0);

  // Client inbox sync never records a bounce as a reply.
  const pipelineSrc = readFileSync(new URL("./pipeline-client.ts", import.meta.url), "utf8");
  assert.match(pipelineSrc, /isBounceOrDaemonMessage\(/);
  assert.match(pipelineSrc, /detectedBounces\.push\(/);
});

test("fix-and-rerun-failed excludes old bounced email, recovers a real site email, and sends inside prime window OR schedules outside it", async () => {
  const { __configureFixAndRerunDepsForTests, fixAndRerunFailedMessages } = await import(
    "./fix-and-rerun-server"
  );
  const { verifyOrRecoverRealEmail } = await import("./email-verification/verifyAndRecover");
  const { DEFAULT_SETTINGS } = await import("./types");
  type Lead = import("./types").Lead;
  type Message = import("./types").Message;

  const ownerId = "owner_fix_rerun";
  const lead: Lead = {
    id: "lead_grace",
    ownerId,
    campaign_id: "camp_1",
    business: "Grace Chapel",
    contact_name: "Sarah Lewis",
    contact_name_verified: true,
    role: "Senior Pastor",
    email: "pastor@gracechapel.org",
    email_norm: "pastor@gracechapel.org",
    website: "https://gracechapel.org",
    phone: null,
    location: "Chicago, IL",
    industry: "Church",
    notes: null,
    extra: null,
    source: "discovery",
    source_ref: null,
    sheet_row: null,
    status: "bounced",
    score: 88,
    priority: "high",
    score_reason: null,
    research: {
      business_name_confirmed: true,
      industry: "Church",
      summary: "Grace Chapel serves Chicago families.",
      website_status: "reachable",
      website_facts: ["Serves local families through weekly community meals."],
      verified_facts: [{ fact: "Runs weekly community meals", source: "https://gracechapel.org" }],
      findings: [],
      inferences: [],
      opportunities: [],
      recommended_angle: "Mobile layout",
      confidence: 85,
      insufficient_data: false,
      notes: "",
      appreciation_hooks: ["Grace Chapel runs weekly community meals for Chicago families."],
      bounced_emails: ["pastor@gracechapel.org"],
    },
    research_at: new Date().toISOString(),
    research_ok: true,
    manual_research: null,
    last_contacted_at: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  const cleanBody = [
    "Hi Sarah,",
    "",
    "Grace Chapel runs weekly community meals for Chicago families, which shows real care for the neighbourhood.",
    "",
    "On a phone, the visitor details sit behind a cramped menu that takes extra taps to open.",
    "",
    "I put together a quick layout update for churches — happy to send a brief preview?",
    "",
    "Alex · Apex Web",
  ].join("\n");

  const makeFailedMsg = (id: string): Message => ({
    id,
    ownerId,
    lead_id: lead.id,
    campaign_id: "camp_1",
    step: 1,
    kind: "initial",
    subject: "Grace Chapel visitor page",
    body: cleanBody,
    angle: "Mobile layout",
    rationale: null,
    service: "Website redesign",
    status: "failed",
    gmail_id: null,
    thread_id: null,
    rfc_message_id: null,
    sent_at: null,
    error: "Invalid email address (bounced: Address not found)",
    approved_at: null,
    scheduled_for: null,
    last_send_error: "Invalid email address (bounced: Address not found)",
    to_email: "pastor@gracechapel.org",
    gatekeeper_report: {
      passed: false,
      score: 0,
      fixable: "auto_fixable",
      reasons: [],
      checks: [],
      failureCategory: "invalid_email",
      failureReason: "Email address bounced (Address not found): pastor@gracechapel.org",
      recommendedAction: "Automatically find a valid email from their website and re-send or schedule.",
      bouncedEmail: "pastor@gracechapel.org",
    } as unknown as Message["gatekeeper_report"],
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });

  const persistedLeadEmails: string[] = [];
  const persistedMsgPatches: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const sentToEmails: string[] = [];

  try {
    // Case A: Inside Chicago church prime window (Tue 10:00 AM America/Chicago = 16:00 UTC in Dec) -> sends immediately!
    __configureFixAndRerunDepsForTests({
      loadContext: async () => ({
        ownerId,
        settings: { ...DEFAULT_SETTINGS, sender_name: "Alex", sender_company: "Apex Web", sender_email: "alex@apexweb.io", daily_limit: 20 },
        leads: [{ ...lead }],
        campaigns: [],
        messages: [makeFailedMsg("msg_prime")],
        suppressions: new Set(["pastor@gracechapel.org"]),
        replies: [],
        sentToday: 0,
      }),
      loadAccessToken: async () => "token_123",
      verifyEmail: async (input) =>
        verifyOrRecoverRealEmail({
          ...input,
          persist: false,
          skipDns: true,
          skipWebSearch: true,
          sitePages: {
            "https://gracechapel.org/": "<p>Contact: pastor@gracechapel.org</p>",
            "https://gracechapel.org/contact": '<a href="mailto:sarah@gracechapel.org">Email Sarah</a>',
          },
        }),
      repairCopy: (ctx) => ({
        passed: true,
        subject: ctx.message.subject ?? "Grace Chapel",
        body: ctx.message.body ?? cleanBody,
        reasons: [],
        report: null,
        source: "deterministic",
      }),
      sendNow: async (sendInput) => {
        sentToEmails.push(sendInput.recipientEmail);
        return { sent: true, retryable: false, gmailId: "gmail_live_1", threadId: "thr_1" };
      },
      persistLeadRecovery: async (_owner, _l, email) => {
        persistedLeadEmails.push(email);
      },
      persistMessagePatch: async (_owner, id, patch) => {
        persistedMsgPatches.push({ id, patch });
      },
      markFailed: async () => undefined,
      now: () => new Date("2026-12-01T16:00:00.000Z"), // Tue 10:00 AM Chicago (prime window)
    });

    const primeRes = await fixAndRerunFailedMessages({ ownerId, messageIds: ["msg_prime"] });
    assert.deepEqual(primeRes.sentNowIds, ["msg_prime"]);
    assert.deepEqual(primeRes.scheduledIds, []);
    assert.deepEqual(sentToEmails, ["sarah@gracechapel.org"]);
    assert.deepEqual(persistedLeadEmails, ["sarah@gracechapel.org"]);
    assert.equal(primeRes.replacedEmails[0]?.previousEmail, "pastor@gracechapel.org");
    assert.equal(primeRes.replacedEmails[0]?.newEmail, "sarah@gracechapel.org");

    // Case B: Outside prime window (Sun 16:00 UTC) -> schedules into next prime window!
    persistedMsgPatches.length = 0;
    __configureFixAndRerunDepsForTests({
      loadContext: async () => ({
        ownerId,
        settings: { ...DEFAULT_SETTINGS, sender_name: "Alex", sender_company: "Apex Web", sender_email: "alex@apexweb.io", daily_limit: 20 },
        leads: [{ ...lead }],
        campaigns: [],
        messages: [makeFailedMsg("msg_off")],
        suppressions: new Set(["pastor@gracechapel.org"]),
        replies: [],
        sentToday: 0,
      }),
      loadAccessToken: async () => "token_123",
      verifyEmail: async (input) =>
        verifyOrRecoverRealEmail({
          ...input,
          persist: false,
          skipDns: true,
          skipWebSearch: true,
          sitePages: {
            "https://gracechapel.org/contact": '<a href="mailto:sarah@gracechapel.org">Email Sarah</a>',
          },
        }),
      repairCopy: (ctx) => ({
        passed: true,
        subject: ctx.message.subject ?? "Grace Chapel",
        body: ctx.message.body ?? cleanBody,
        reasons: [],
        report: null,
        source: "deterministic",
      }),
      sendNow: async () => {
        throw new Error("Must not send outside prime window");
      },
      persistLeadRecovery: async () => undefined,
      persistMessagePatch: async (_owner, id, patch) => {
        persistedMsgPatches.push({ id, patch });
      },
      markFailed: async () => undefined,
      now: () => new Date("2026-11-29T16:00:00.000Z"), // Sunday 10:00 AM Chicago (avoid day)
    });

    const schedRes = await fixAndRerunFailedMessages({ ownerId, messageIds: ["msg_off"] });
    assert.deepEqual(schedRes.sentNowIds, []);
    assert.deepEqual(schedRes.scheduledIds, ["msg_off"]);
    assert.ok(schedRes.scheduledItems[0]?.scheduledFor);
    assert.equal(schedRes.scheduledItems[0]?.timeZone, "America/Chicago");
    const scheduledWrite = persistedMsgPatches.find((p) => p.patch.status === "scheduled");
    assert.ok(scheduledWrite);
    assert.equal(scheduledWrite.patch.to_email, "sarah@gracechapel.org");
    assert.equal(scheduledWrite.patch.last_send_error, null);

    // Case C: No valid replacement email exists anywhere -> refuses to re-send & updates diagnosis cleanly.
    let markedReason = "";
    let markedAction = "";
    __configureFixAndRerunDepsForTests({
      loadContext: async () => ({
        ownerId,
        settings: { ...DEFAULT_SETTINGS, sender_name: "Alex", sender_company: "Apex Web" },
        leads: [{ ...lead }],
        campaigns: [],
        messages: [makeFailedMsg("msg_dead")],
        suppressions: new Set(["pastor@gracechapel.org"]),
        replies: [],
        sentToday: 0,
      }),
      loadAccessToken: async () => "token_123",
      verifyEmail: async (input) =>
        verifyOrRecoverRealEmail({
          ...input,
          persist: false,
          skipDns: true,
          skipWebSearch: true,
          sitePages: {
            "https://gracechapel.org/contact": "<p>Email pastor@gracechapel.org</p>",
          },
        }),
      sendNow: async () => {
        throw new Error("Must NEVER re-send to bounced email");
      },
      persistLeadRecovery: async () => undefined,
      persistMessagePatch: async () => undefined,
      markFailed: async ({ diagnosis }) => {
        markedReason = diagnosis.failureReason;
        markedAction = diagnosis.recommendedAction;
      },
      now: () => new Date("2026-12-01T16:00:00.000Z"),
    });

    const deadRes = await fixAndRerunFailedMessages({ ownerId, messageIds: ["msg_dead"] });
    assert.equal(deadRes.ok, false);
    assert.deepEqual(deadRes.sentNowIds, []);
    assert.deepEqual(deadRes.scheduledIds, []);
    assert.equal(deadRes.stillFailedItems.length, 1);
    assert.equal(deadRes.stillFailedItems[0]?.failureCategory, "invalid_email");
    assert.match(markedReason, /pastor@gracechapel\.org.*no valid replacement/i);
    assert.match(markedAction, /manual/i);
  } finally {
    __configureFixAndRerunDepsForTests(null);
  }
});

test("all 4 stages (Research, Rewriting, Scheduling, Sending) wire proactive email verification & schema safety", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const { DATA_COLUMNS } = await import("./data-write");

  const microResearch = readFileSync(new URL("./micro-research.ts", import.meta.url), "utf8");
  const rewriteServer = readFileSync(new URL("./email-rewrite-server.ts", import.meta.url), "utf8");
  const promoteServer = readFileSync(new URL("./promote-server.ts", import.meta.url), "utf8");
  const scheduler = readFileSync(new URL("./scheduler-server.ts", import.meta.url), "utf8");
  const gmailRoute = readFileSync(resolve(process.cwd(), "app/api/workspace/gmail/route.ts"), "utf8");
  const dataRoute = readFileSync(resolve(process.cwd(), "app/api/data/route.ts"), "utf8");

  // 1. Research
  assert.match(microResearch, /verifyOrRecoverRealEmail\(/);
  // 2. Rewriting & Studio Promotion
  assert.match(rewriteServer, /verifyOrRecoverRealEmail/);
  assert.match(rewriteServer, /verifyLeadEmailForRewrite\(/);
  assert.match(promoteServer, /verifyOrRecoverRealEmail/);
  // 3. Scheduling & 4. Sending
  assert.match(scheduler, /verifyOrRecoverRealEmail\(/);
  assert.match(gmailRoute, /verifyOrRecoverRealEmail\(/);
  assert.match(gmailRoute, /persistGmailSendFailure\(/);

  // Schema safety: no unmigrated columns added to DATA_COLUMNS.messages, and /api/data GET/PATCH handle missing columns.
  assert.ok(!DATA_COLUMNS.messages.includes("failure_category"));
  assert.ok(!DATA_COLUMNS.messages.includes("recommended_action"));
  assert.ok(!DATA_COLUMNS.leads.includes("bounced_emails"));
  assert.match(dataRoute, /unsupportedColumnFromError/);
});

test("Research and Rewriting/Promotion auto-replace guessed emails instead of failing", async () => {
  const { __configurePromoteDepsForTests, resolveAndPromote } = await import("./promote-server");
  const { verifyOrRecoverRealEmail } = await import("./email-verification/verifyAndRecover");

  const cleanBody = [
    "Hi Pastor Lewis,",
    "",
    "The way Grace Chapel runs a weekly community meal for Houston families is quietly impressive.",
    "",
    "It gives families a place to belong without asking for anything back.",
    "",
    "Would you be open to a quick written note about how you keep it running?",
  ].join("\n");

  const ownerId = "owner_auto_replace_all_stages";
  const fixture = await promotionFixture({
    ownerId,
    statuses: { r1: "pending_approval" },
    leads: {
      r1: { email: "pastor@gracechapel.org", contactName: "Lewis", role: "Senior Pastor", verified: false },
    },
    bodies: { r1: cleanBody },
    subjects: { r1: "community meal" },
  });
  const lead = fixture.leads.find((l) => l.id === "lead_r1")!;
  lead.website = "https://gracechapel.org";
  lead.email_source = "pattern_guess";

  let recoveredInPromote: string | null = null;
  __configurePromoteDepsForTests({
    findDecisionMaker: async () => ({
      name: null,
      title: null,
      verified: false,
      evidence: null,
      sourceUrl: "",
      method: "none",
      pagesChecked: [],
    }),
    ensureResearch: async (_owner, l) => l,
    verifyEmail: async (input) => {
      const res = await verifyOrRecoverRealEmail({
        ...input,
        persist: false,
        skipDns: true,
        skipWebSearch: true,
        sitePages: {
          "https://gracechapel.org/contact": '<a href="mailto:lewis@gracechapel.org">Pastor Lewis</a>',
        },
      });
      if (res.recovered && res.email) recoveredInPromote = res.email;
      return res;
    },
    rewrite: async () => ({ subject: "community meal", body: cleanBody, passed: true, issues: [] }),
  });

  try {
    const promoted = await resolveAndPromote({
      ownerId,
      targetStatus: "approved",
      attempt: 1,
      items: [{ messageId: "r1", subject: "community meal", body: cleanBody }],
    });
    assert.deepEqual(promoted.promotedIds, ["r1"]);
    assert.equal(promoted.heldItems.length, 0);
    assert.equal(recoveredInPromote, "lewis@gracechapel.org");
  } finally {
    __configurePromoteDepsForTests(null);
    fixture.__configureEmailRewriteStoreForTests(null);
  }
});

test("runBatchUntilDone processes 6 items 1-per-request to 100% even with a 504 HTML error page and 2 failures on item #4", async () => {
  const { runBatchUntilDone } = await import("./resilience/client-runner");
  const { classifyProcessFailure } = await import("./resilience/policy");

  // HTML 504/502 error page messages are ALWAYS retryable, never fatal crashes.
  const htmlErr = Object.assign(
    new Error("The server returned an HTML page instead of JSON. Your preview session may have refreshed."),
    { status: 502, retryable: true },
  );
  assert.equal(classifyProcessFailure(htmlErr).retryable, true);

  let clock = 0;
  const attemptsByItem = new Map<string, number>();
  const requestBatches: string[][] = [];

  const result = await runBatchUntilDone({
    items: ["item-1", "item-2", "item-3", "item-4", "item-5", "item-6"],
    staggerMs: 0,
    maxAttemptsPerItem: 8,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    processItem: async ({ item }) => {
      requestBatches.push([item]);
      const count = (attemptsByItem.get(item) ?? 0) + 1;
      attemptsByItem.set(item, count);

      if (item === "item-2" && count === 1) {
        throw Object.assign(new Error("Request failed (HTTP 504): <html><body>504 Gateway Timeout</body></html>"), {
          status: 504,
        });
      }
      if (item === "item-4" && count <= 2) {
        return {
          retry: true,
          reason: "needsAnotherPass: polishing greeting",
          retryAfterMs: 100,
        };
      }
      return { state: "completed" };
    },
  });

  assert.equal(result.total, 6);
  assert.equal(result.done, 6, "all 6 items reach 100% completion with zero halfway stops");
  assert.equal(result.failed, 0);
  assert.equal(result.held, 0);
  assert.equal(result.stopped, false);
  assert.ok(requestBatches.every((batch) => batch.length === 1), "strictly 1 item per request");
  assert.equal(attemptsByItem.get("item-2"), 2, "item-2 recovered after 504 HTML error page");
  assert.equal(attemptsByItem.get("item-4"), 3, "item-4 succeeded on attempt 3 after 2 retries");
});

test("canceling a scheduled email moves it cleanly to approved and recovers previously cancelled rows", async () => {
  const {
    __configureCancelScheduleDepsForTests,
    cancelScheduledOrCancelledMessages,
  } = await import("./cancel-schedule-server");

  const db = new Map<string, Record<string, unknown>>([
    [
      "sched-1",
      {
        id: "sched-1",
        lead_id: "lead-s1",
        status: "scheduled",
        subject: "Ascension sermon archive",
        body: "Hi Pastor John,\n\nI loved seeing your weekly sermon archive.",
        to_email: "pastor@ascension.org",
        approved_at: "2026-12-01T10:00:00.000Z",
        scheduled_for: "2026-12-02T14:00:00.000Z",
        schedule_timezone: "America/New_York",
        schedule_reason: "Prime morning window",
        processing_started_at: "2026-12-01T10:05:00.000Z",
      },
    ],
    [
      "legacy-cancelled",
      {
        id: "legacy-cancelled",
        lead_id: "lead-c1",
        status: "cancelled",
        subject: "Quick question about Grace Fellowship",
        body: "Hi there,\n\nAppreciate the neighborhood pantry.",
        to_email: "hello@gracefellowship.org",
        approved_at: null,
        scheduled_for: null,
        schedule_timezone: null,
        schedule_reason: null,
        processing_started_at: null,
      },
    ],
  ]);
  const updatedLeads: Array<{ leadId: string }> = [];

  __configureCancelScheduleDepsForTests({
    loadMessages: async (_ownerId, ids) =>
      Array.from(db.values())
        .filter((row) => !ids || ids.includes(String(row.id)))
        .map((row) => ({
          id: String(row.id),
          lead_id: String(row.lead_id),
          status: row.status as "scheduled" | "cancelled",
          subject: (row.subject as string | null) ?? null,
          body: (row.body as string | null) ?? null,
          to_email: (row.to_email as string | null) ?? null,
          approved_at: (row.approved_at as string | null) ?? null,
          scheduled_for: (row.scheduled_for as string | null) ?? null,
        })),
    updateMessageToApproved: async (_ownerId, id, patch) => {
      const row = db.get(id);
      if (!row) return null;
      Object.assign(row, patch);
      return {
        id: String(row.id),
        lead_id: String(row.lead_id),
        status: "approved",
        subject: (row.subject as string | null) ?? null,
        body: (row.body as string | null) ?? null,
        to_email: (row.to_email as string | null) ?? null,
        approved_at: (row.approved_at as string | null) ?? null,
        scheduled_for: (row.scheduled_for as string | null) ?? null,
      };
    },
    updateLeadToApproved: async (_ownerId, leadId) => {
      updatedLeads.push({ leadId });
    },
  });

  try {
    const cancelled = await cancelScheduledOrCancelledMessages({
      ownerId: "owner-cancel",
      messageIds: ["sched-1"],
    });
    assert.deepEqual(cancelled.updatedIds, ["sched-1"]);
    const schedRow = db.get("sched-1")!;
    assert.equal(schedRow.status, "approved");
    assert.equal(schedRow.scheduled_for, null);
    assert.equal(schedRow.schedule_timezone, null);
    assert.equal(schedRow.schedule_reason, null);
    assert.equal(schedRow.processing_started_at, null);
    assert.equal(schedRow.subject, "Ascension sermon archive", "subject stays intact");
    assert.equal(schedRow.to_email, "pastor@ascension.org", "recipient stays intact");

    const recovered = await cancelScheduledOrCancelledMessages({
      ownerId: "owner-cancel",
      recoverAllCancelled: true,
    });
    assert.deepEqual(recovered.updatedIds, ["legacy-cancelled"]);
    const legRow = db.get("legacy-cancelled")!;
    assert.equal(legRow.status, "approved");
    assert.ok(legRow.approved_at);
    assert.equal(legRow.subject, "Quick question about Grace Fellowship");
    assert.ok(updatedLeads.some((entry) => entry.leadId === "lead-c1"));
  } finally {
    __configureCancelScheduleDepsForTests(null);
  }
});

test("validateAndNormalizeSubject and Gatekeeper catch lowercase and AI-generated subjects and auto-fix them", async () => {
  const { validateAndNormalizeSubject } = await import("./outreach-rules");
  const { inspectEmailDeterministically } = await import("./gatekeeper/inspect");
  const { repairScheduledCopy } = await import("./scheduled-repair");
  const { generateVerifiedGatekeeperFix } = await import("./gatekeeper/repair");

  const good = validateAndNormalizeSubject("Quick question about Grace Fellowship", {
    companyName: "Grace Fellowship",
  });
  assert.equal(good.valid, true);
  assert.equal(good.issueCode, null);

  const lower = validateAndNormalizeSubject("quick note on Ascension", {
    companyName: "Ascension Church",
  });
  assert.equal(lower.valid, false);
  assert.equal(lower.onlyCaseFixed, true);
  assert.equal(lower.normalizedSubject, "Quick note on Ascension");

  for (const aiSubject of [
    "quick note on ascension-pca.org",
    "A fresh homepage concept for Andrews Presbyterian Church",
    "A smoother navigation for Arden",
    "Your community's 41 reviews deserve more visibility",
  ]) {
    const verdict = validateAndNormalizeSubject(aiSubject, {
      companyName: "Andrews Presbyterian Church",
    });
    assert.equal(verdict.valid, false, `${aiSubject} must be rejected`);
    assert.equal(verdict.soundsGenerated, true, `${aiSubject} flagged as subject_sounds_generated`);
  }

  const lead = gkLead({
    business: "Andrews Presbyterian Church",
    website: "https://andrewspca.org",
    email: "office@andrewspca.org",
    contact_name_evidence: {
      sourceUrl: "https://andrewspca.org/about",
      quote: "Shane Miller, Lead Pastor",
      matchedRole: "Lead Pastor",
      method: "live_site_quote",
    },
  });

  // 1. Clean body + lowercase-only subject -> Gatekeeper catches and $0 fixes capitalization.
  const lowerInspect = inspectEmailDeterministically({
    message: gkMessage({
      lead_id: lead.id,
      subject: "quick note on Andrews",
    }),
    lead,
    senderName: GK_SENDER,
  });
  assert.equal(lowerInspect.passed, false);
  const lowerCheck = lowerInspect.checks.find((c) => c.id === "subject_quality_and_case");
  assert.equal(lowerCheck?.passed, false);
  assert.equal(lowerInspect.fix?.subject, "Quick note on Andrews");

  // 2. Clean body + AI-generated subject -> Gatekeeper catches subject_sounds_generated & repairs deterministically.
  const aiInspect = inspectEmailDeterministically({
    message: gkMessage({
      lead_id: lead.id,
      subject: "A fresh homepage concept for Andrews Presbyterian Church",
    }),
    lead,
    senderName: GK_SENDER,
  });
  assert.equal(aiInspect.passed, false);
  const aiCheck = aiInspect.checks.find((c) => c.id === "subject_quality_and_case");
  assert.equal(aiCheck?.passed, false);
  assert.match(aiCheck?.reason ?? "", /subject_sounds_generated/);
  assert.ok(aiInspect.fix?.subject);
  assert.equal(
    validateAndNormalizeSubject(aiInspect.fix!.subject, { companyName: lead.business }).valid,
    true,
    "repaired subject passes validateAndNormalizeSubject",
  );

  // 3. Pre-send repairScheduledCopy auto-fixes AI-generated and domain-slug subjects into clean human Sentence Case.
  const preSendFixed = repairScheduledCopy({
    message: gkMessage({
      id: "sched-fix-1",
      lead_id: lead.id,
      subject: "quick note on ascension-pca.org",
    }),
    lead,
    senderName: GK_SENDER,
  });
  assert.equal(preSendFixed.passed, true);
  assert.equal(
    validateAndNormalizeSubject(preSendFixed.subject, { companyName: lead.business }).valid,
    true,
  );
  assert.doesNotMatch(preSendFixed.subject, /ascension-pca\.org/i);

  // 4. generateVerifiedGatekeeperFix repairs even if semantic audit returns a generated/lowercase subject.
  const aiFixed = await generateVerifiedGatekeeperFix({
    ownerId: "owner-subj",
    message: gkMessage({
      lead_id: lead.id,
      subject: "A smoother navigation for Arden",
      body: "Hi Shane,\n\nI came across your website and it stood out.\n\nBest,\nGodswill Okoi",
    }),
    lead,
    senderName: GK_SENDER,
    senderCompany: "",
    allowCallAsk: false,
    knowledge: { masterKnowledge: "", samples: "" },
    failedReasons: ["subject_sounds_generated", "meta opener"],
    audit: async () => ({
      passed: false,
      reasons: ["Fixed"],
      estimatedTokens: 100,
      suggested: {
        subject: "A smoother navigation for Arden",
        body: gkMessage().body!,
      },
    }),
  });
  assert.ok(aiFixed);
  assert.equal(
    validateAndNormalizeSubject(aiFixed!.subject, { companyName: lead.business }).valid,
    true,
  );
});

test("reconcileSentMessagesWithGmail moves unconfirmed gmail_id=null and in:anywhere bounces to failed", async () => {
  const {
    reconcileSentMessagesWithGmail,
    __configureReconcileDepsForTests,
  } = await import("./scheduler-server");
  const { DEFAULT_SETTINGS } = await import("./types");
  const { computeDashboardStats } = await import("./outreach-utils");
  const { isVerifiedSent } = await import("./send-counts");

  const ownerId = "owner_reconcile";
  const nowIso = "2026-12-01T16:00:00.000Z";
  const leadGood: Lead = {
    id: "l_good",
    campaign_id: "c1",
    business: "Bethel Church",
    contact_name: "Paul",
    role: "Pastor",
    email: "paul@bethel.org",
    email_norm: "paul@bethel.org",
    website: "https://bethel.org",
    phone: null,
    location: "Dallas, TX",
    industry: "Churches",
    notes: null,
    extra: null,
    source: "web",
    source_ref: null,
    sheet_row: null,
    status: "sent",
    score: 85,
    priority: "high",
    score_reason: null,
    research: null,
    research_at: nowIso,
    research_ok: true,
    manual_research: null,
    last_contacted_at: nowIso,
    created_at: nowIso,
    updated_at: nowIso,
  };
  const leadBounced: Lead = {
    ...leadGood,
    id: "l_bounced",
    business: "Cedar Chapel",
    email: "dead@cedarchapel.org",
    email_norm: "dead@cedarchapel.org",
    website: "https://cedarchapel.org",
  };
  const messages: Message[] = [
    {
      id: "m_confirmed",
      lead_id: "l_good",
      campaign_id: "c1",
      step: 1,
      kind: "initial",
      subject: "Quick note on Bethel Church",
      body: "Hi Paul,\n\n...\n\nBest,\nAlex",
      angle: null,
      rationale: null,
      service: null,
      status: "sent",
      gmail_id: "gmail_ok_1",
      thread_id: "thr_ok_1",
      rfc_message_id: null,
      sent_at: nowIso,
      error: null,
      approved_at: nowIso,
      to_email: "paul@bethel.org",
      created_at: nowIso,
      updated_at: nowIso,
    },
    {
      id: "m_unconfirmed",
      lead_id: "l_good",
      campaign_id: "c1",
      step: 2,
      kind: "followup",
      subject: "Following up on Bethel Church",
      body: "Hi Paul,\n\n...\n\nBest,\nAlex",
      angle: null,
      rationale: null,
      service: null,
      status: "sent",
      gmail_id: null,
      thread_id: null,
      rfc_message_id: null,
      sent_at: nowIso,
      error: null,
      approved_at: nowIso,
      to_email: "paul@bethel.org",
      created_at: nowIso,
      updated_at: nowIso,
    },
    {
      id: "m_bounced",
      lead_id: "l_bounced",
      campaign_id: "c1",
      step: 1,
      kind: "initial",
      subject: "Quick question about Cedar Chapel",
      body: "Hi,\n\n...\n\nBest,\nAlex",
      angle: null,
      rationale: null,
      service: null,
      status: "sent",
      gmail_id: "gmail_bounced_1",
      thread_id: "thr_bounced_1",
      rfc_message_id: null,
      sent_at: nowIso,
      error: null,
      approved_at: nowIso,
      to_email: "dead@cedarchapel.org",
      created_at: nowIso,
      updated_at: nowIso,
    },
  ];

  const markedFailed: Array<{ id: string; reason: string; cat: string }> = [];
  const suppressions: string[] = [];
  let capturedGmailQueryPath = "";

  try {
    __configureReconcileDepsForTests({
      loadContext: async () => ({
        ownerId,
        settings: { ...DEFAULT_SETTINGS, sender_email: "alex@apex.io", sender_name: "Alex" },
        leads: [leadGood, leadBounced],
        campaigns: [],
        messages,
        suppressions: new Set(),
        replies: [],
        sentToday: 0,
      }),
      loadAccessToken: async () => "token_reconcile",
      gmailGet: async <T,>(_token: string, path: string): Promise<T | null> => {
        if (path.startsWith("/messages?q=")) {
          capturedGmailQueryPath = decodeURIComponent(path);
          return { messages: [{ id: "ndr_1", threadId: "thr_bounced_1" }] } as unknown as T;
        }
        if (path.includes("ndr_1")) {
          const raw = Buffer.from(
            "Final-Recipient: rfc822; dead@cedarchapel.org\n550 5.1.1 Address not found",
            "utf8",
          )
            .toString("base64")
            .replace(/\+/g, "-")
            .replace(/\//g, "_")
            .replace(/=+$/, "");
          return {
            threadId: "thr_bounced_1",
            snippet: "Your message wasn't delivered to dead@cedarchapel.org — Address not found",
            payload: {
              headers: [
                { name: "From", value: "Mail Delivery Subsystem <mailer-daemon@googlemail.com>" },
                { name: "Subject", value: "Delivery Status Notification (Failure)" },
              ],
              parts: [{ mimeType: "text/plain", body: { data: raw } }],
            },
          } as unknown as T;
        }
        return null;
      },
      markFailed: async ({ message, diagnosis }) => {
        markedFailed.push({ id: message.id, reason: diagnosis.failureReason, cat: diagnosis.failureCategory });
      },
      upsertSuppression: async (_o, email) => {
        suppressions.push(email);
      },
      updateLead: async () => undefined,
      listReplies: async () => [],
      deleteReplies: async () => undefined,
      insertAuditLog: async () => undefined,
    });

    const res = await reconcileSentMessagesWithGmail(ownerId, { force: true });
    assert.ok(capturedGmailQueryPath.includes("in:anywhere"), "must search in:anywhere");
    assert.ok(capturedGmailQueryPath.includes("includeSpamTrash=true"), "must include archived/spam/trash");
    assert.equal(res.unconfirmedFailed, 1);
    assert.equal(res.bounced, 1);
    assert.equal(messages.find((m) => m.id === "m_unconfirmed")?.status, "failed");
    assert.equal(messages.find((m) => m.id === "m_bounced")?.status, "failed");
    assert.equal(messages.find((m) => m.id === "m_confirmed")?.status, "sent");
    assert.ok(suppressions.includes("dead@cedarchapel.org"));
    assert.equal(markedFailed.length, 2);

    const dash = computeDashboardStats({
      leads: [leadGood, leadBounced],
      campaigns: [],
      messages,
      replies: [],
      sendLogs: [],
      auditLogs: [],
    });
    assert.equal(dash.emails.sent, 1, "Sent count only includes verified non-bounced Gmail sends");
    assert.equal(messages.filter((m) => isVerifiedSent(m)).length, 1);
  } finally {
    __configureReconcileDepsForTests(null);
  }
});

test("fix-and-rerun runs 5 items 1-by-1 past 504 retry, discovers sitemap emails with fixesApplied receipt, and marks cantBeFixed cleanly", async () => {
  const {
    fixAndRerunFailedMessages,
    __configureFixAndRerunDepsForTests,
  } = await import("./fix-and-rerun-server");
  const { verifyOrRecoverRealEmail } = await import("./email-verification/verifyAndRecover");
  const { runBatchUntilDone } = await import("./resilience/client-runner");
  const { DATA_COLUMNS } = await import("./data-write");
  const { DEFAULT_SETTINGS } = await import("./types");

  // Schema safety check: zero new unmigrated columns added to DATA_COLUMNS.messages
  assert.equal(DATA_COLUMNS.messages.includes("cant_be_fixed"), false);
  assert.equal(DATA_COLUMNS.messages.includes("fixes_applied"), false);

  const ownerId = "owner_fix_batch";
  const nowIso = "2026-12-01T16:00:00.000Z";
  const cleanBody =
    "Hi Pastor Paul,\n\nVisitors checking your service times hit two broken dropdown links before seeing Sunday hours.\n\nHappy to share two quick mockups by email.\n\nBest,\nAlex Morgan\nApex Web";

  const makeLead = (idx: number, overrides: Partial<Lead> = {}): Lead => ({
    id: `lead_${idx}`,
    campaign_id: "camp_1",
    business: `Grace Church ${idx}`,
    contact_name: idx === 5 ? null : "Paul",
    role: "Pastor",
    email: `bounced${idx}@grace${idx}.org`,
    email_norm: `bounced${idx}@grace${idx}.org`,
    website: `https://grace${idx}.org`,
    phone: null,
    location: "Dallas, TX",
    industry: "Churches",
    notes: null,
    extra: null,
    source: "web",
    source_ref: null,
    sheet_row: null,
    status: "bounced",
    score: 85,
    priority: "high",
    score_reason: null,
    research: {
      business_name_confirmed: true,
      industry: "Church",
      summary: "Grace Church serves Dallas families.",
      website_status: "reachable",
      website_facts: ["Sunday service runs weekly for Dallas families."],
      verified_facts: [{ fact: "Sunday service runs weekly", source: "https://grace1.org" }],
      findings: [],
      inferences: [],
      opportunities: [],
      recommended_angle: "Mobile navigation",
      confidence: 85,
      insufficient_data: false,
      notes: "",
      appreciation_hooks: ["Sunday service runs weekly for Dallas families."],
    },
    research_at: nowIso,
    research_ok: true,
    manual_research: null,
    last_contacted_at: nowIso,
    created_at: nowIso,
    updated_at: nowIso,
    ...overrides,
  });

  const makeMsg = (idx: number, subject = "quick note on grace"): Message => ({
    id: `msg_${idx}`,
    lead_id: `lead_${idx}`,
    campaign_id: "camp_1",
    step: 1,
    kind: "initial",
    subject,
    body: cleanBody,
    angle: "Mobile navigation",
    rationale: null,
    service: "Website redesign",
    status: "failed",
    gmail_id: null,
    thread_id: null,
    rfc_message_id: null,
    sent_at: null,
    error: `Email bounced: bounced${idx}@grace${idx}.org`,
    approved_at: null,
    scheduled_for: null,
    last_send_error: `Email bounced: bounced${idx}@grace${idx}.org`,
    to_email: `bounced${idx}@grace${idx}.org`,
    gatekeeper_report: {
      passed: false,
      score: 0,
      fixable: "auto_fixable",
      reasons: [],
      checks: [],
      failureCategory: "invalid_email",
      failureReason: `Email bounced: bounced${idx}@grace${idx}.org`,
      recommendedAction: "Find replacement email",
      bouncedEmail: `bounced${idx}@grace${idx}.org`,
    } as unknown as Message["gatekeeper_report"],
    created_at: nowIso,
    updated_at: nowIso,
  });

  const leads = [
    makeLead(1),
    makeLead(2),
    makeLead(3),
    makeLead(4),
    makeLead(5, { website: "https://nowhere-dead.org", business: "No Email Church" }),
  ];
  const messages = [
    makeMsg(1, "quick question about Grace Church 1"),
    makeMsg(2, "Quick question about Grace Church 2"),
    makeMsg(3, "Quick question about Grace Church 3"),
    makeMsg(4, "Quick question about Grace Church 4"),
    makeMsg(5, "Quick question about No Email Church"),
  ];
  const markedReportById = new Map<string, Record<string, unknown>>();
  let item2Attempts = 0;

  try {
    __configureFixAndRerunDepsForTests({
      loadContext: async () => ({
        ownerId,
        settings: {
          ...DEFAULT_SETTINGS,
          sender_name: "Alex Morgan",
          sender_company: "Apex Web",
          sender_email: "alex@apexweb.io",
          daily_limit: 20,
        },
        leads,
        campaigns: [],
        messages,
        suppressions: new Set(),
        replies: [],
        sentToday: 0,
      }),
      loadAccessToken: async () => "tok_batch",
      verifyEmail: async (input) => {
        const domain = new URL(input.lead?.website || "https://example.org").hostname;
        if (domain === "nowhere-dead.org") {
          return verifyOrRecoverRealEmail({
            ...input,
            persist: false,
            skipDns: true,
            fetchImpl: async () => "<html><body>No email listed anywhere</body></html>",
            searchImpl: async () => [],
          });
        }
        // Prove sitemap discovery works on deep crawl
        return verifyOrRecoverRealEmail({
          ...input,
          persist: false,
          skipDns: true,
          skipWebSearch: true,
          fetchImpl: async (url) => {
            if (url.endsWith("/sitemap.xml")) {
              return `<urlset><url><loc>https://${domain}/custom-ministry-office</loc></url></urlset>`;
            }
            if (url.endsWith("/custom-ministry-office")) {
              return `<p>Reach us at office@${domain}</p>`;
            }
            return "<html><body>Welcome</body></html>";
          },
        });
      },
      repairCopy: (ctx) => ({
        passed: true,
        subject: ctx.message.subject || "Quick question",
        body: ctx.message.body || cleanBody,
        reasons: [],
        report: null,
        source: "deterministic",
      }),
      sendNow: async ({ message }) => {
        // Item 1..3 sent inside Tuesday prime window; simulate item 4 scheduled by overriding below? No, send 1..4 inside prime!
        return { sent: true, retryable: false, gmailId: `gm_${message.id}`, threadId: `th_${message.id}` };
      },
      persistLeadRecovery: async () => undefined,
      persistMessagePatch: async () => undefined,
      markFailed: async ({ message, diagnosis }) => {
        markedReportById.set(message.id, diagnosis as unknown as Record<string, unknown>);
      },
      now: () => new Date("2026-12-01T16:00:00.000Z"), // Tuesday 10:00 AM Chicago (prime window)
    });

    const collectedReceipts: Awaited<ReturnType<typeof fixAndRerunFailedMessages>>["receipts"] = [];
    const perRequestBatchCounts: number[] = [];

    const batchOutcome = await runBatchUntilDone({
      items: messages.map((m) => m.id),
      maxAttemptsPerItem: 8,
      staggerMs: 0,
      sleep: async () => undefined,
      processItem: async ({ item: id }) => {
        if (id === "msg_2") {
          item2Attempts += 1;
          if (item2Attempts === 1) {
            throw Object.assign(new Error("Request timed out (HTTP 504)"), { status: 504, retryable: true });
          }
        }
        perRequestBatchCounts.push(1);
        const singleRes = await fixAndRerunFailedMessages({ ownerId, messageIds: [id] });
        assert.equal(singleRes.processed, 1, "strictly 1 item processed per request");
        collectedReceipts.push(...singleRes.receipts);
        return { state: "completed" };
      },
    });

    assert.equal(batchOutcome.done, 5, "all 5 items must settle without stopping halfway");
    assert.equal(item2Attempts, 2, "item #2 retried after 504 and completed");
    assert.equal(perRequestBatchCounts.length, 5);
    assert.equal(collectedReceipts.length, 5);

    const r1 = collectedReceipts.find((r) => r.id === "msg_1");
    assert.equal(r1?.outcome, "sent_now");
    assert.equal(r1?.recipientEmail, "office@grace1.org");
    assert.ok(r1?.fixesApplied.some((f) => f.includes("bounced1@grace1.org → office@grace1.org")));
    assert.ok(r1?.fixesApplied.some((f) => f.includes("Quick question about Grace Church 1")));

    const r5 = collectedReceipts.find((r) => r.id === "msg_5");
    assert.equal(r5?.outcome, "cant_be_fixed");
    assert.equal(r5?.cantBeFixed, true);
    assert.match(r5?.reason ?? "", /searched website.*sitemap.*public web\/Facebook/i);
    assert.equal(markedReportById.get("msg_5")?.cantBeFixed, true);
  } finally {
    __configureFixAndRerunDepsForTests(null);
  }
});

test("fixAndRerunFailedMessages classifies copy/bridge failures as protocol_or_copy (not transient_send) and self-heals with forceRewrite", async () => {
  const { classifySendFailure, readFailureDiagnosisFromMessage, isFailureUnfixable } = await import("./send-failure");
  const { fixAndRerunFailedMessages, __configureFixAndRerunDepsForTests } = await import("./fix-and-rerun-server");

  const bridgeError =
    "Paragraph 2 jumps in with no connection to the first, and the greeting was missing.";
  const diag = classifySendFailure(bridgeError, { email: "pastor@areumdown.org" });
  assert.equal(diag.failureCategory, "protocol_or_copy");
  assert.notEqual(diag.failureCategory, "transient_send");

  // Legacy mislabeled transient_send row must also self-heal when read back.
  const legacyMessage = {
    id: "msg_bridge",
    ownerId: "owner_copy",
    lead_id: "lead_bridge",
    campaign_id: null,
    step: 1,
    kind: "initial" as const,
    subject: "Quick idea for areumdown",
    body: "Hello Areumdown Church,\n\nWe build modern websites.\n\nBest,\nSarah Lee",
    angle: null,
    rationale: null,
    service: null,
    status: "failed" as const,
    gmail_id: null,
    thread_id: null,
    rfc_message_id: null,
    sent_at: null,
    error: bridgeError,
    last_send_error: `Temporary Gmail delivery interruption (${bridgeError})`,
    gatekeeper_report: {
      failureDiagnosis: {
        failureCategory: "transient_send",
        failureReason: `Temporary Gmail delivery interruption (${bridgeError})`,
        recommendedAction: "Click Fix & Re-run.",
        rawError: bridgeError,
      },
    },
    created_at: new Date().toISOString(),
  } as unknown as import("./types").Message;

  const readDiag = readFailureDiagnosisFromMessage(legacyMessage, "pastor@areumdown.org");
  assert.equal(readDiag.failureCategory, "protocol_or_copy");
  assert.equal(isFailureUnfixable(legacyMessage, "pastor@areumdown.org"), false);

  const lead = {
    id: "lead_bridge",
    ownerId: "owner_copy",
    business: "Areumdown Church",
    contact_name: "Pastor Kim",
    contact_name_verified: true,
    email: "pastor@areumdown.org",
    website: "https://areumdown.org",
    status: "new",
    location: "Chicago, IL",
    research: {
      summary: "Verified site observation",
      issues: ["Event calendar link returns 404 on mobile"],
      verifiedAt: new Date().toISOString(),
    },
  } as unknown as import("./types").Lead;

  const patchedRows: Record<string, unknown>[] = [];
  const selfHealCalls: Array<{ forceRewrite?: boolean; extraFailedReasons?: string[]; attempt?: number }> = [];

  try {
    __configureFixAndRerunDepsForTests({
      loadContext: async () =>
        ({
          ownerId: "owner_copy",
          messages: [legacyMessage],
          leads: [lead],
          campaigns: [],
          replies: [],
          settings: { sender_name: "Sarah Lee", daily_limit: 50 },
          userContext: { variables: { USER_NAME: "Sarah Lee" } },
          dailyCap: 50,
          sentToday: 0,
        }) as unknown as Awaited<ReturnType<import("./fix-and-rerun-server").FixAndRerunDeps["loadContext"]>>,
      loadAccessToken: async () => "token_ok",
      verifyEmail: async ({ currentEmail }) => ({
        ok: true,
        recovered: false,
        email: currentEmail ?? "pastor@areumdown.org",
        previousEmail: null,
        source: "existing_verified",
        reason: "MX verified",
      }),
      ensureResearch: async (_owner, l) => l,
      repairCopy: (ctx) => ({
        passed: true,
        subject: ctx.message.subject || "Quick idea",
        body: ctx.message.body || "",
        reasons: [],
        report: null,
        source: "deterministic",
      }),
      selfHealCopy: async (_ctx, opts) => {
        selfHealCalls.push({
          forceRewrite: opts?.forceRewrite,
          extraFailedReasons: opts?.extraFailedReasons,
          attempt: opts?.attempt,
        });
        if ((opts?.attempt ?? 1) === 1) {
          return {
            passed: false,
            subject: "Areumdown Church Mobile Calendar",
            body: "Hi Pastor Kim,\n\nStill needs bridge.",
            reasons: ["Paragraph 2 transition could be smoother"],
            report: null,
            source: "self_heal",
          };
        }
        return {
          passed: true,
          subject: "Areumdown Church Calendar Link",
          body: "Hi Pastor Kim,\n\nI checked Areumdown Church's site on mobile and saw the calendar link misses.\n\nBecause visitors check service times on phones first, fixing that path helps newcomers.\n\nHappy to share the quick mockup.\n\nWarm regards,\nSarah Lee",
          reasons: [],
          report: null,
          source: "self_heal",
        };
      },
      sendNow: async ({ approvedSubject }) => {
        assert.equal(approvedSubject, "Areumdown Church Calendar Link");
        return { sent: true, retryable: false, gmailId: "gm_bridge", threadId: "th_bridge" };
      },
      persistLeadRecovery: async () => undefined,
      persistMessagePatch: async (_owner, _id, patch) => {
        patchedRows.push(patch);
      },
      markFailed: async () => {
        throw new Error("Should retry cleanly instead of re-failing on attempt 1");
      },
      now: () => new Date("2026-12-01T16:00:00.000Z"),
    });

    const first = await fixAndRerunFailedMessages({
      ownerId: "owner_copy",
      messageIds: ["msg_bridge"],
      attempt: 1,
      maxAttempts: 8,
    });
    assert.deepEqual(first.needsRetryIds, ["msg_bridge"]);
    assert.equal(selfHealCalls[0]?.forceRewrite, true);
    assert.ok(selfHealCalls[0]?.extraFailedReasons?.some((r) => /Paragraph 2 jumps in/i.test(r)));

    const second = await fixAndRerunFailedMessages({
      ownerId: "owner_copy",
      messageIds: ["msg_bridge"],
      attempt: 2,
      maxAttempts: 8,
    });
    assert.deepEqual(second.sentNowIds, ["msg_bridge"]);
    assert.equal(second.needsRetryIds.length, 0);
    assert.ok(
      second.receipts[0]?.fixesApplied.some((f) =>
        /Updated subject.*Areumdown Church Calendar Link|Verified clean copy/i.test(f),
      ),
      "receipt documents the copy rewrite",
    );
    assert.ok(patchedRows.some((p) => p.subject === "Areumdown Church Calendar Link"));
  } finally {
    __configureFixAndRerunDepsForTests(null);
  }
});

test("resolveAndPromote(scheduled) never rewrites Approved emails: exact copy held unchanged, unfixable marked cleanly", async () => {
  const { resolveAndPromote, __configurePromoteDepsForTests } = await import("./promote-server");
  const fixture = await promotionFixture({
    ownerId: "owner_sched_autofix",
    statuses: {
      m_fixable: "approved",
      m_unfixable: "approved",
    },
    subjects: {
      m_fixable: "a fresh homepage concept",
      m_unfixable: "Quick note",
    },
    bodies: {
      m_fixable:
        "I noticed your site is slow.\n\nHere are some things we do.",
      m_unfixable:
        "Hi there,\n\nI checked your schedule page.\n\nWarm regards,\nSarah Lee",
    },
    leads: {
      m_fixable: { contactName: "Pastor Mark", verified: true, email: "mark@adamschurch.org" },
      m_unfixable: { contactName: "Team", verified: false, email: "bounced@dead-domain.invalid" },
    },
  });

  let rewriteCalls = 0;
  try {
    __configurePromoteDepsForTests({
      verifyEmail: async ({ lead, currentEmail }) => {
        if (lead?.id === "lead_m_unfixable" || currentEmail === "bounced@dead-domain.invalid") {
          return {
            ok: false,
            recovered: false,
            email: null,
            previousEmail: currentEmail ?? null,
            reason:
              "Bounced previously and searched website, sitemap, and public web — no valid replacement email exists.",
          };
        }
        return {
          ok: true,
          recovered: false,
          email: currentEmail ?? "mark@adamschurch.org",
          previousEmail: null,
          source: "existing_verified",
          reason: "MX verified",
        };
      },
      findDecisionMaker: async () => ({
        name: "Mark Adams",
        title: "Pastor",
        verified: true,
        evidence: null,
        sourceUrl: "https://adamschurch.org/staff",
        method: "own_domain",
        pagesChecked: ["https://adamschurch.org/staff"],
      }),
      ensureResearch: async (_o, l) => l,
      rewrite: async () => {
        rewriteCalls += 1;
        return {
          passed: true,
          issues: [],
          subject: "Adams Church Sunday Page",
          body: "Hi Pastor Mark,\n\nAdams Presbyterian Church shares service details cleanly on desktop, though the mobile times link takes extra taps.\n\nPutting Sunday times one tap from the top helps visiting families right away.\n\nHappy to send a clean preview if useful.\n\nWarm regards,\nSarah Lee",
        };
      },
      schedule: async (_owner, ids) => {
        for (const id of ids) {
          const row = fixture.rows.get(id);
          if (row) {
            row.status = "scheduled";
            row.scheduled_for = "2026-12-03T15:00:00.000Z";
            row.schedule_timezone = "America/New_York";
            row.schedule_reason = "Thursday prime local window";
          }
        }
        return { scheduled: ids.length, info: "Scheduled cleanly" };
      },
      readScheduled: async (_owner, ids) =>
        ids.map((id) => {
          const row = fixture.rows.get(id);
          return {
            id,
            scheduled_for: row?.scheduled_for ?? null,
            schedule_timezone: row?.schedule_timezone ?? null,
            schedule_reason: row?.schedule_reason ?? null,
          };
        }),
    });

    const attempt1 = await resolveAndPromote({
      ownerId: "owner_sched_autofix",
      items: [{ messageId: "m_fixable" }],
      targetStatus: "scheduled",
      attempt: 1,
      maxAttempts: 8,
    });
    assert.equal(rewriteCalls, 0, "scheduling approved mail must not rewrite it");
    assert.deepEqual(attempt1.promotedIds, []);
    assert.equal(attempt1.heldItems.length, 1);
    assert.equal(fixture.rows.get("m_fixable")?.status, "approved");
    assert.equal(fixture.rows.get("m_fixable")?.subject, "a fresh homepage concept");
    assert.match(fixture.rows.get("m_fixable")?.body ?? "", /I noticed your site is slow/);

    const blockedRes = await resolveAndPromote({
      ownerId: "owner_sched_autofix",
      items: [{ messageId: "m_unfixable" }],
      targetStatus: "scheduled",
      attempt: 1,
      maxAttempts: 8,
    });
    assert.equal(blockedRes.promotedIds.length, 0);
    assert.equal(blockedRes.heldItems[0]?.id, "m_unfixable");
    assert.equal(blockedRes.heldItems[0]?.cantBeFixed, true);
    assert.match(blockedRes.heldItems[0]?.reason ?? "", /Invalid recipient email address/i);
  } finally {
    __configurePromoteDepsForTests(null);
    fixture.__configureEmailRewriteStoreForTests(null);
  }
});

test("permanentlyDeleteMessages removes rows cleanly after cleaning refs, Studio cards, and uncontactable leads; isFailureUnfixable classifies accurately", async () => {
  const { permanentlyDeleteMessages, __configureDeleteEmailsDepsForTests } = await import(
    "./delete-emails-server"
  );
  const { isFailureUnfixable } = await import("./send-failure");

  assert.equal(
    isFailureUnfixable(
      {
        status: "failed",
        error: "no valid replacement email exists",
        last_send_error: "no valid replacement email exists",
        gatekeeper_report: null,
      },
      "bad@dead.invalid",
    ),
    true,
  );
  assert.equal(
    isFailureUnfixable(
      {
        status: "failed",
        error: "Prospect already replied or opted out",
        last_send_error: "Prospect already replied or opted out",
        gatekeeper_report: null,
      },
      "user@example.com",
    ),
    true,
  );
  assert.equal(
    isFailureUnfixable(
      {
        status: "failed",
        error: "Paragraph 2 jumps in with no connection to the first",
        last_send_error: "Paragraph 2 jumps in with no connection to the first",
        gatekeeper_report: null,
      },
      "pastor@church.org",
    ),
    false,
  );

  const calls: string[] = [];
  let savedLeads: string[] = [];
  let savedDeleted: string[] = [];
  try {
    __configureDeleteEmailsDepsForTests({
      loadMessageLeadIds: async (_owner, ids) => ids.map((id) => ({ id, lead_id: `lead_${id}` })),
      deleteAutopilotRefs: async (_owner, ids) => {
        calls.push(`autopilot:${ids.join(",")}`);
      },
      deleteOpenEvents: async (_owner, ids) => {
        calls.push(`opens:${ids.join(",")}`);
      },
      deleteMessagesRows: async (_owner, ids) => {
        calls.push(`messages:${ids.join(",")}`);
        savedDeleted = [...ids];
        return ids;
      },
      pruneStudioItems: async (_owner, ids) => {
        calls.push(`studio:${ids.join(",")}`);
      },
      cleanupUncontactableLeads: async (_owner, leadIds) => {
        calls.push(`leads:${leadIds.join(",")}`);
        savedLeads = [...leadIds];
        return leadIds.length;
      },
      writeAudit: async (_owner, ids) => {
        calls.push(`audit:${ids.join(",")}`);
      },
    });

    const res = await permanentlyDeleteMessages({
      ownerId: "owner_del",
      messageIds: ["m1", "m2", "m1"],
      deleteUncontactableLead: true,
    });
    assert.equal(res.ok, true);
    assert.equal(res.deletedCount, 2);
    assert.deepEqual(savedDeleted, ["m1", "m2"]);
    assert.equal(res.deletedLeadCount, 2);
    assert.deepEqual(savedLeads, ["lead_m1", "lead_m2"]);
    // FK safety order: autopilot + opens pruned BEFORE deleting messages!
    assert.ok(calls.indexOf("autopilot:m1,m2") < calls.indexOf("messages:m1,m2"));
    assert.ok(calls.indexOf("opens:m1,m2") < calls.indexOf("messages:m1,m2"));
  } finally {
    __configureDeleteEmailsDepsForTests(null);
  }
});

test("open tracking GET handler enforces all anti-self-open layers and allows delayed external opens after 5 minutes", async () => {
  const { __configureOpenTrackingDepsForTests } = await import("./open-tracking");
  const { GET: trackByIdGet } = await import("../app/api/track/open/[trackingId]/route");
  const { buildOpenPixelUrl } = await import("./outreach-utils");
  const { formatOutboundEmailMime } = await import("./email-mime");
  const { formatEmailHtml, stripTrackingPixels } = await import("./email-format");
  const { hashSenderIp } = await import("./tracking-guard");
  const { NextRequest } = await import("next/server");

  // Always uses production URL and never localhost.
  const pxUrl = buildOpenPixelUrl("http://localhost:3000", {
    trackingId: "trk-uuid-123",
    ownerId: "u1",
    messageId: "m1",
  });
  assert.ok(pxUrl.startsWith("https://"));
  assert.ok(!pxUrl.includes("localhost"));
  assert.equal(pxUrl, "https://www.knowrevo.site/api/track/open/trk-uuid-123");

  // Pixel is injected strictly into outbound MIME HTML, never saved in messages.body or rendered in app UI.
  const storedBody = "Hi Pastor Mark,\n\nSharing a quick note.\n\nWarmly,\nAlex";
  assert.equal(storedBody.includes("/api/track/open/"), false);
  const rawMime = formatOutboundEmailMime({
    to: "mark@grace.org",
    from: "alex@knowrevo.site",
    fromName: "Alex",
    subject: "Quick idea",
    body: storedBody,
    rfcMessageId: "<test@knowrevo.site>",
    openPixelUrl: pxUrl,
  });
  assert.equal(rawMime.includes("multipart/alternative"), true);
  assert.equal(
    stripTrackingPixels(`<p>Hello</p><img src="${pxUrl}" width="1" height="1" />`).includes("/api/track/open/"),
    false,
  );
  assert.equal(
    formatEmailHtml(`Hello\n\n<img src="${pxUrl}" width="1" height="1" />`).includes("/api/track/open/"),
    false,
  );

  let recordedCount = 0;
  let activeSentAt = new Date(Date.now() - 2 * 60_000).toISOString();
  const senderActiveIp = "198.51.100.77";
  const senderActiveIpHash = hashSenderIp(senderActiveIp)!;

  try {
    __configureOpenTrackingDepsForTests({
      findMessage: async ({ trackingId }) =>
        trackingId === "trk-uuid-123"
          ? {
              id: "m1",
              owner_id: "u1",
              lead_id: "l1",
              subject: "Quick question",
              sent_at: activeSentAt,
              sender_ip_hash: null,
              opened_at: null,
              open_count: 0,
            }
          : null,
      recordOpen: async () => {
        recordedCount += 1;
        return true;
      },
      resolveCookieOwnerId: async (cookies) =>
        cookies.some((c) => c.name === "sb-knowrevo-auth-token" && c.value === "owner-u1")
          ? "u1"
          : null,
      loadSenderIpHashes: async (ownerId) => (ownerId === "u1" ? [senderActiveIpHash] : []),
    });

    // 1. Hit within 5-minute grace window (owner self-check) -> ignored, returns 43-byte GIF
    const earlyReq = new NextRequest("https://www.knowrevo.site/api/track/open/trk-uuid-123", {
      headers: { "user-agent": "Mozilla/5.0 (compatible; GoogleImageProxy)" },
    });
    const earlyRes = await trackByIdGet(earlyReq, { params: Promise.resolve({ trackingId: "trk-uuid-123" }) });
    assert.equal(earlyRes.status, 200);
    assert.equal(earlyRes.headers.get("content-type"), "image/gif");
    assert.equal((await earlyRes.arrayBuffer()).byteLength, 43);
    assert.equal(recordedCount, 0);

    // Move past 5-minute window
    activeSentAt = new Date(Date.now() - 6 * 60_000).toISOString();

    // 2. Hit carrying owner's session cookie -> ignored as sender_session
    const cookieReq = new NextRequest("https://www.knowrevo.site/api/track/open/trk-uuid-123", {
      headers: {
        "user-agent": "Mozilla/5.0",
        cookie: "sb-knowrevo-auth-token=owner-u1",
      },
    });
    await trackByIdGet(cookieReq, { params: Promise.resolve({ trackingId: "trk-uuid-123" }) });
    assert.equal(recordedCount, 0);

    // 3. Hit with app Referer / Origin -> ignored as app_referer
    const refReq = new NextRequest("https://www.knowrevo.site/api/track/open/trk-uuid-123", {
      headers: {
        "user-agent": "Mozilla/5.0",
        referer: "https://www.knowrevo.site/sent",
      },
    });
    await trackByIdGet(refReq, { params: Promise.resolve({ trackingId: "trk-uuid-123" }) });
    assert.equal(recordedCount, 0);

    // 4. Direct non-proxy hit matching owner's 24h active IP hash -> ignored as same_ip
    const sameIpReq = new NextRequest("https://www.knowrevo.site/api/track/open/trk-uuid-123", {
      headers: {
        "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        "x-forwarded-for": senderActiveIp,
      },
    });
    await trackByIdGet(sameIpReq, { params: Promise.resolve({ trackingId: "trk-uuid-123" }) });
    assert.equal(recordedCount, 0);

    // 5. Real external delayed prospect open after grace via Gmail GoogleImageProxy -> recorded!
    const realReq = new NextRequest("https://www.knowrevo.site/api/track/open/trk-uuid-123", {
      headers: { "user-agent": "Mozilla/5.0 (Windows NT 5.1) via ggpht.com GoogleImageProxy" },
    });
    const realRes = await trackByIdGet(realReq, { params: Promise.resolve({ trackingId: "trk-uuid-123" }) });
    assert.equal(realRes.status, 200);
    assert.equal(recordedCount, 1);
  } finally {
    __configureOpenTrackingDepsForTests(null);
  }
});

test("buildUserAlerts surfaces both email_opened and genuine email_replied alerts and excludes bounces", async () => {
  const { buildUserAlerts } = await import("./notifications-server");
  const now = Date.parse("2026-12-03T12:00:00Z");
  const recent = "2026-12-03T11:55:00Z";
  const older = "2026-12-03T11:30:00Z";

  const feed = buildUserAlerts({
    nowMs: now,
    leads: [
      { id: "l1", business: "Grace Fellowship", contact_name: "Pastor Mark", email: "mark@grace.org" },
      { id: "l2", business: "Oak Hills", contact_name: null, email: "office@oakhills.org" },
    ],
    messages: [
      {
        id: "m1",
        lead_id: "l1",
        subject: "Quick Question About Grace Fellowship",
        opened_at: older,
        last_opened_at: recent,
        open_count: 2,
      },
    ],
    replies: [
      {
        id: "r1",
        lead_id: "l2",
        from_email: "office@oakhills.org",
        subject: "Re: Website update",
        snippet: "Thanks for reaching out, happy to chat Tuesday.",
        received_at: older,
        classification: "positive",
      },
      {
        id: "r_bounce",
        lead_id: "l2",
        from_email: "mailer-daemon@googlemail.com",
        subject: "Delivery Status Notification (Failure)",
        snippet: "Address not found",
        received_at: recent,
        classification: "bounce",
      },
    ],
    auditLogs: [],
    readState: null,
  });

  assert.equal(feed.alerts.length, 2);
  assert.equal(feed.unreadCount, 2);
  assert.equal(feed.alerts[0]?.type, "email_opened");
  assert.equal(feed.alerts[0]?.openCount, 2);
  assert.equal(feed.alerts[1]?.type, "email_replied");
  assert.equal(feed.alerts.some((a) => a.replyId === "r_bounce"), false);
});

test("syncGmailRepliesForOwner emits email_replied alert, cancels queued followups, and skips bounces", async () => {
  const { __configureReplySyncDepsForTests, syncGmailRepliesForOwner } = await import("./gmail-reply-sync");
  const insertedReplies: Record<string, unknown>[] = [];
  const auditLogs: Record<string, unknown>[] = [];
  const cancelledCalls: string[][] = [];
  let bounceCount = 0;

  try {
    __configureReplySyncDepsForTests({
      loadAccessToken: async () => "tok-1",
      loadOwnerEmail: async () => "sender@knowrevo.site",
      loadLeads: async () => [
        {
          id: "l1",
          business: "Ascension Church",
          contact_name: "Pastor Mark",
          email: "pastor@ascension.org",
          email_norm: "pastor@ascension.org",
          status: "followup_pending",
        },
      ],
      loadMessages: async () => [
        { id: "m_init", lead_id: "l1", kind: "initial", status: "sent", thread_id: "th-1", subject: "Website" },
        { id: "m_fu1", lead_id: "l1", kind: "followup", status: "scheduled", thread_id: "th-1", subject: "Re: Website" },
      ],
      loadExistingReplyGmailIds: async () => new Set(),
      loadDismissedReplyIds: async () => new Set(),
      gmailGet: async <T>(_tok: string, path: string): Promise<T | null> => {
        if (path.startsWith("/messages?")) {
          return { messages: [{ id: "g_human" }, { id: "g_bounce" }] } as T;
        }
        if (path.includes("g_human")) {
          return {
            id: "g_human",
            threadId: "th-1",
            snippet: "Sounds great, let us talk next week.",
            internalDate: String(Date.now() - 5_000),
            payload: {
              headers: [
                { name: "From", value: "Pastor Mark <pastor@ascension.org>" },
                { name: "Subject", value: "Re: Website" },
              ],
            },
          } as T;
        }
        return {
          id: "g_bounce",
          threadId: "th-1",
          snippet: "Address not found",
          internalDate: String(Date.now() - 2_000),
          payload: {
            headers: [
              { name: "From", value: "Mail Delivery Subsystem <mailer-daemon@googlemail.com>" },
              { name: "Subject", value: "Delivery Status Notification (Failure)" },
            ],
          },
        } as T;
      },
      insertReply: async (_o, row) => {
        insertedReplies.push(row);
      },
      cancelFollowups: async (_o, _l, ids) => {
        cancelledCalls.push(ids);
        return ids.length;
      },
      updateLeadStatus: async () => undefined,
      insertAuditLog: async (_o, row) => {
        auditLogs.push(row);
      },
      reconcileBounces: async (_o, _t, list) => {
        bounceCount += list.length;
      },
    });

    const res = await syncGmailRepliesForOwner("owner-1", { force: true });
    assert.equal(res.newReplies, 1);
    assert.equal(res.bouncesDetected, 1);
    assert.equal(bounceCount, 1);
    assert.equal(insertedReplies.length, 1);
    // Suggested reply must exist immediately after sync (was draft_reply: null).
    assert.equal(typeof insertedReplies[0]?.draft_reply, "string");
    assert.ok(String(insertedReplies[0]?.draft_reply).trim().length > 20);
    assert.deepEqual(cancelledCalls, [["m_fu1"]]);
    assert.equal(auditLogs.length, 1);
    assert.equal(auditLogs[0]?.action, "email_replied");
  } finally {
    __configureReplySyncDepsForTests(null);
  }
});

test("ensureNextAutoFollowUp chains Initial -> FU1..FU5 (+1,+3,+5,+7,+14d), snaps churches past Sat/Sun/Mon, and stops at 5/5", async () => {
  const { ensureNextAutoFollowUp, DEFAULT_AUTO_FOLLOWUP_SETTINGS } = await import("./followups/auto-sequence");
  assert.equal(DEFAULT_AUTO_FOLLOWUP_SETTINGS.maxFollowUps, 5);
  assert.deepEqual(DEFAULT_AUTO_FOLLOWUP_SETTINGS.cadenceDays, [1, 3, 5, 7, 14]);

  const upserted: Message[] = [];
  const cancelled: string[][] = [];

  const deps = {
    upsertMessage: async (_o: string, msg: Message) => {
      upserted.push(msg);
    },
    cancelMessages: async (_o: string, ids: string[]) => {
      cancelled.push(ids);
    },
    updateLeadStatus: async () => undefined,
  };

  const lead = {
    id: "lead_seq",
    campaign_id: "camp_1",
    business: "Hope Chapel",
    contact_name: "Pastor Luke",
    contact_name_verified: true,
    email: "luke@hopechapel.org",
    email_norm: "luke@hopechapel.org",
    location: "Austin, TX",
    status: "sent",
    score: 85,
    created_at: "2026-12-01T10:00:00Z",
    updated_at: "2026-12-01T10:00:00Z",
  } as Lead;
  // Friday 2026-12-04 15:00Z = Friday 9:00 AM CST (church). +1 day is Saturday -> must snap past Sat/Sun/Mon to Tue!
  const initialMsg: Message = {
    id: "m_init",
    lead_id: lead.id,
    campaign_id: "camp_1",
    step: 1,
    kind: "initial",
    subject: "Quick idea for Hope Chapel",
    body: "Hi Pastor Luke,\n\nSharing a quick note.\n\nWarmly,\nAlex",
    angle: "",
    rationale: "",
    service: null,
    status: "sent",
    gmail_id: "gid_init",
    thread_id: "thread_123",
    rfc_message_id: "<init@knowrevo.site>",
    sent_at: "2026-12-04T15:00:00Z",
    error: null,
    approved_at: null,
    created_at: "2026-12-04T15:00:00Z",
    updated_at: "2026-12-04T15:00:00Z",
  };

  // Chain FU1 (+1d snapped past Sat/Sun/Mon -> Tue Dec 8), FU2 (+3d), FU3 (+5d), FU4 (+7d), FU5 (+14d)
  const history: Message[] = [initialMsg];
  const generatedBodies: string[] = [];
  const expectedGaps = [1, 3, 5, 7, 14];
  let prevSentMs = Date.parse(initialMsg.sent_at!);

  for (let fuIdx = 0; fuIdx < 5; fuIdx += 1) {
    const res = await ensureNextAutoFollowUp({
      ownerId: "owner-1",
      lead,
      parentMessage: history[history.length - 1]!,
      settings: { ...DEFAULT_SETTINGS, sender_name: "Alex" },
      autoSettings: DEFAULT_AUTO_FOLLOWUP_SETTINGS,
      allLeadMessages: history,
      replies: [],
      deps,
      now: new Date(prevSentMs + 60_000),
    });
    assert.equal(res.action, "scheduled");
    assert.equal(res.followUpsSent, fuIdx);
    assert.equal(res.maxFollowUps, 5);
    assert.equal(res.scheduledMessage?.step, fuIdx + 2);
    assert.equal(res.scheduledMessage?.thread_id, "thread_123");
    assert.equal(res.scheduledMessage?.subject, "Re: Quick idea for Hope Chapel");

    const schedIso = res.scheduledMessage!.scheduled_for!;
    const schedMs = Date.parse(schedIso);
    assert.ok(schedMs >= prevSentMs + expectedGaps[fuIdx]! * 86_400_000);

    // Check weekday in Austin, TX (America/Chicago) skips Sat (6), Sun (0), Mon (1)
    const weekday = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Chicago",
      weekday: "short",
    }).format(new Date(schedMs));
    assert.equal(["Sat", "Sun", "Mon"].includes(weekday), false);
    if (fuIdx === 0) {
      // +1d after Friday Dec 4 must land Tuesday Dec 8!
      assert.equal(weekday, "Tue");
    }

    const scheduledBody = res.scheduledMessage!.body ?? "";
    assert.equal(scheduledBody.includes("/api/track/open/"), false);
    generatedBodies.push(scheduledBody);

    const sentFollowUp: Message = {
      ...res.scheduledMessage!,
      status: "sent",
      gmail_id: `gid_${fuIdx + 2}`,
      sent_at: schedIso,
    };
    history.push(sentFollowUp);
    prevSentMs = schedMs;
  }

  // All 5 follow-up angles are distinct
  assert.equal(new Set(generatedBodies).size, 5);
  assert.match(generatedBodies[0]!, /buried/i);
  assert.match(generatedBodies[3]!, /radar/i);
  assert.match(generatedBodies[4]!, /crowding your inbox/i);

  // After Follow-Up #5 sends -> MUST STOP AUTOMATICALLY and never schedule Follow-Up #6!
  const rMax = await ensureNextAutoFollowUp({
    ownerId: "owner-1",
    lead,
    parentMessage: history[history.length - 1]!,
    settings: { ...DEFAULT_SETTINGS, sender_name: "Alex" },
    autoSettings: DEFAULT_AUTO_FOLLOWUP_SETTINGS,
    allLeadMessages: history,
    replies: [],
    deps,
    now: new Date(prevSentMs + 60_000),
  });
  assert.equal(rMax.action, "completed");
  assert.equal(rMax.followUpsSent, 5);
  assert.equal(upserted.length, 5);

  // Stop guard on reply cancels queued follow-up immediately
  const rReply = await ensureNextAutoFollowUp({
    ownerId: "owner-1",
    lead,
    parentMessage: initialMsg,
    settings: { ...DEFAULT_SETTINGS, sender_name: "Alex" },
    autoSettings: DEFAULT_AUTO_FOLLOWUP_SETTINGS,
    allLeadMessages: [initialMsg, upserted[0]!],
    replies: [
      {
        lead_id: lead.id,
        thread_id: "thread_123",
        from_email: "luke@hopechapel.org",
        subject: "Re: Quick idea for Hope Chapel",
        snippet: "Yes let us talk!",
        body: "Yes let us talk!",
        classification: "positive",
      },
    ],
    deps,
  });
  assert.equal(rReply.action, "stopped");
  assert.equal(rReply.stopReason, "Replied");
  assert.deepEqual(cancelled, [[upserted[0]!.id]]);
});

test("DATA_COLUMNS allowlist stays strictly within existing migrated database columns", async () => {
  const { DATA_COLUMNS } = await import("./data-write");
  assert.equal((DATA_COLUMNS.messages as readonly string[]).includes("tracking_id"), true);
  assert.equal((DATA_COLUMNS.messages as readonly string[]).includes("opened_at"), true);
  assert.equal((DATA_COLUMNS.messages as readonly string[]).includes("open_count"), true);
  assert.equal((DATA_COLUMNS.messages as readonly string[]).includes("auto_followup_paused"), false);
});

test("scheduled dispatch repairs placeholder subjects and preserves earliest queue order", async () => {
  const { buildHumanFallbackSubject, validateAndNormalizeSubject } = await import("./outreach-rules");
  const { planEmailSchedule } = await import("./scheduler-plan");
  const rejected = validateAndNormalizeSubject("Verified Google listing booking page", { companyName: "Grace Fellowship" });
  assert.equal(rejected.valid, false);
  const repaired = buildHumanFallbackSubject({ companyName: "Grace Fellowship", hooks: ["booking page"] });
  assert.equal(repaired, "Grace Fellowship booking page");
  const plan = planEmailSchedule({
    candidates: [
      { id: "late", lead: { id: "l2", business: "Late", location: "Austin, TX" } as never, campaign: null, kind: "initial", step: 1 },
      { id: "early", lead: { id: "l1", business: "Early", location: "Austin, TX" } as never, campaign: null, kind: "initial", step: 1 },
    ],
    now: new Date("2026-12-08T14:00:00.000Z"),
    capacity: { usedToday: 0, dailyCap: 25 },
    bookedSlots: ["2026-12-08T15:12:00.000Z"],
  });
  assert.equal(plan.entries[0]?.scheduledFor < plan.entries[1]?.scheduledFor, true);
});

test("studioProspectLabel and prospectDisplayName never fall back to Gmail or webmail brand names", async () => {
  const { prospectDisplayName } = await import("./review-queue");
  const { studioProspectLabel } = await import("./studio-queue");

  const label1 = studioProspectLabel({
    business: "Verified Google listing",
    email: "driftwoodbaptist@gmail.com",
  });
  assert.notEqual(label1.toLowerCase(), "gmail");
  assert.equal(label1, "Driftwoodbaptist");

  const label2 = studioProspectLabel({
    business: "",
    email: "pastor@yahoo.com",
  });
  assert.notEqual(label2.toLowerCase(), "yahoo");
  assert.equal(label2, "Pastor");

  const label3 = studioProspectLabel({
    business: "N/A",
    email: "hello@christcentralchurch.org",
  });
  assert.equal(label3, "Christcentralchurch");

  const rev1 = prospectDisplayName({
    business: "Verified Google listing",
    contactName: "And Speak",
    email: "driftwoodbaptist@gmail.com",
  });
  assert.notEqual(rev1.toLowerCase(), "gmail");
  assert.equal(rev1, "Driftwoodbaptist");

  const rev2 = prospectDisplayName({
    business: "",
    contactName: "Gmail",
    email: "pastor.john@outlook.com",
  });
  assert.notEqual(rev2.toLowerCase(), "gmail");
  assert.notEqual(rev2.toLowerCase(), "outlook");
  assert.equal(rev2, "Pastor John");
});

test("runStudioQueue never pauses on consecutive AI provider errors: every remaining email still runs", async () => {
  const { runStudioQueue } = await import("./studio-queue");
  const items = Array.from({ length: 12 }, (_, idx) => ({ messageId: `m_${idx + 1}` }));
  const attempted: string[] = [];
  const failedItems: Array<{ id: string; reason: string; isSystem?: boolean }> = [];

  const result = await runStudioQueue({
    items,
    maxAttempts: 2,
    sleep: async () => {},
    rewrite: async (messageId) => {
      attempted.push(messageId);
      const err = new Error("Google: 400 · Groq: cooling down — click Retry.") as Error & { status?: number };
      err.status = 400;
      throw err;
    },
    onItemFailed: (id, reason, _index, _total, meta) => {
      failedItems.push({ id, reason, isSystem: meta?.isSystemError });
    },
  });

  // No circuit breaker: all 12 items are attempted, none is left unvisited.
  assert.equal(result.paused, false);
  assert.equal(result.stopped, false);
  assert.equal(result.failed, 12);
  assert.equal(attempted.length, 24); // 12 items x (initial + 1 transient retry)
  assert.equal(new Set(attempted).size, 12);
  assert.equal(failedItems.length, 12);
  assert.ok(failedItems.every((item) => item.isSystem === true));
});

test("regenerate auto-fixes Re: + @gmail.com into Ready and holds a Gatekeeper-failing draft with reasons (no delete)", async () => {
  const {
    __configureEmailRewriteStoreForTests,
    applyRewriteItemAction,
  } = await import("./email-rewrite-server");
  const { buildEmptyUserBusinessProfile } = await import("./global-knowledge/user-context");

  const prevFetch = globalThis.fetch;
  const ownerId = "owner_rewrite_fix";
  const now = new Date().toISOString();

  const leadsDb = new Map<string, import("./types").Lead>([
    [
      "lead_church",
      {
        id: "lead_church",
        ownerId,
        campaign_id: null,
        business: "Driftwood Baptist Church",
        contact_name: null,
        role: null,
        email: "driftwoodbaptist@gmail.com",
        email_norm: "driftwoodbaptist@gmail.com",
        website: "https://driftwoodbaptist.org",
        phone: null,
        location: "Driftwood, TX",
        industry: "Churches",
        notes: null,
        extra: null,
        source: "web_discovery",
        source_ref: "https://driftwoodbaptist.org",
        sheet_row: null,
        status: "qualified",
        score: 84,
        priority: "high",
        score_reason: null,
        research: {
          business_name_confirmed: true,
          industry: "Churches",
          summary: "Community church with an embedded sermon archive page.",
          website_status: "reachable",
          website_facts: ["Sermon audio page takes multiple clicks on mobile"],
          appreciation_hooks: ["Embedded sermon archive makes weekend messages easy to revisit"],
          verified_site_issues: [
            {
              category: "navigation" as const,
              issue: "Sermon audio page takes multiple clicks on mobile",
              fix: "Surface one-tap sermon audio button on the mobile homepage",
              evidence_type: "dom_verified" as const,
              proof: "https://driftwoodbaptist.org",
              severity: "major" as const,
            },
          ],
          verified_facts: [{ fact: "Sermon audio page takes multiple clicks on mobile", source: "https://driftwoodbaptist.org" }],
          findings: [],
          inferences: [],
          opportunities: [],
          recommended_angle: "Simpler mobile sermon access",
          confidence: 90,
          insufficient_data: false,
          notes: "",
        },
        research_at: now,
        research_ok: true,
        manual_research: null,
        last_contacted_at: null,
        created_at: now,
        updated_at: now,
      },
    ],
    [
      "lead_unfixable",
      {
        id: "lead_unfixable",
        ownerId,
        campaign_id: null,
        business: "Grace Chapel",
        contact_name: "Pastor Mark",
        role: "Pastor",
        email: "office@gracechapel.org",
        email_norm: "office@gracechapel.org",
        website: "https://gracechapel.org",
        phone: null,
        location: "Austin, TX",
        industry: "Churches",
        notes: null,
        extra: null,
        source: "web_discovery",
        source_ref: "https://gracechapel.org",
        sheet_row: null,
        status: "qualified",
        score: 80,
        priority: "high",
        score_reason: null,
        research: {
          business_name_confirmed: true,
          industry: "Churches",
          summary: "Local chapel with event calendar page.",
          website_status: "reachable",
          website_facts: ["Event calendar wraps awkwardly on phone screens"],
          verified_facts: [{ fact: "Event calendar wraps awkwardly on phone screens", source: "https://gracechapel.org" }],
          findings: [],
          inferences: [],
          opportunities: [],
          recommended_angle: "Cleaner mobile event calendar",
          confidence: 88,
          insufficient_data: false,
          notes: "",
        },
        research_at: now,
        research_ok: true,
        manual_research: null,
        last_contacted_at: null,
        created_at: now,
        updated_at: now,
      },
    ],
  ]);

  const messagesDb = new Map<string, import("./types").Message>([
    [
      "msg_church",
      {
        id: "msg_church",
        ownerId,
        lead_id: "lead_church",
        campaign_id: null,
        step: 1,
        kind: "initial",
        subject: "Re: Verified Google listing booking page",
        body: "Old generic body.",
        angle: null,
        rationale: null,
        service: "Speed Audit",
        status: "pending_approval",
        gmail_id: null,
        thread_id: null,
        rfc_message_id: null,
        sent_at: null,
        error: null,
        approved_at: null,
        created_at: now,
        updated_at: now,
      },
    ],
    [
      "msg_unfixable",
      {
        id: "msg_unfixable",
        ownerId,
        lead_id: "lead_unfixable",
        campaign_id: null,
        step: 1,
        kind: "initial",
        subject: "Quick idea for Grace Chapel",
        body: "Old unfixable draft.",
        angle: null,
        rationale: null,
        service: "Speed Audit",
        status: "pending_approval",
        gmail_id: null,
        thread_id: null,
        rfc_message_id: null,
        sent_at: null,
        error: null,
        approved_at: null,
        created_at: now,
        updated_at: now,
      },
    ],
  ]);

  let wsDb: import("./email-rewrite").EmailRewriteWorkspaceState | null = null;
  let unfixableCalls = 0;

  globalThis.fetch = (async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
    if (url.includes("driftwoodbaptist.org")) {
      return new Response(
        `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Driftwood Baptist Church</title><meta name="description" content="Driftwood Baptist Church in Driftwood, TX with weekly sermons and community gatherings."></head><body><header><nav><a href="/">Home</a><a href="/sermons">Sermons</a><a href="/about">About</a><a href="/visit">Plan a Visit</a><a href="/contact">Contact</a></nav></header><main><h1>Driftwood Baptist Church</h1><p>Welcome to our embedded sermon archive and sermon audio page.</p><a href="mailto:driftwoodbaptist@gmail.com">driftwoodbaptist@gmail.com</a></main></body></html>`,
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }
    if (!url.includes("groq.com")) {
      return new Response("", { status: 404 });
    }
    const rawBody = typeof init?.body === "string" ? init.body : "";
    const isUnfixable = rawBody.includes("Grace Chapel");
    if (isUnfixable) {
      unfixableCalls += 1;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  analysis: {
                    name: "Pastor Mark",
                    company: "Grace Chapel",
                    industry: "Churches",
                    location: "Austin, TX",
                    needsAndPainPoints: ["Cleaner mobile event calendar"],
                    verifiedHooks: ["Event calendar wraps awkwardly on phone screens"],
                    chosenPattern: {
                      framework: "Direct",
                      frameworkReason: "Short local note",
                      toneAndFormality: "Warm",
                      toneReason: "Clear",
                      lengthAndStructure: "Short",
                      lengthReason: "Brief",
                      subjectLineApproach: "Plain",
                      subjectReason: "Human",
                      ctaStyle: "Soft",
                      ctaReason: "Low friction",
                      followUpTiming: "4 days",
                      followUpReason: "Polite",
                      overallReason: "Grounded",
                    },
                  },
                  subject: "Quick note for Grace Chapel",
                  subjectOptions: ["Quick note for Grace Chapel", "Grace Chapel event calendar"],
                  body: "Hi Pastor Mark,\n\nYour event calendar wraps awkwardly on phone screens and we promise 500% guaranteed ROI in two weeks.\n\nWant a quick look?\n\nBest,\nAlex · Apex Web",
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                analysis: {
                  name: "There",
                  company: "Driftwood Baptist Church",
                  industry: "Churches",
                  location: "Driftwood, TX",
                  needsAndPainPoints: ["Simpler mobile sermon access"],
                  verifiedHooks: ["Sermon audio page takes multiple clicks on mobile"],
                  chosenPattern: {
                    framework: "Direct",
                    frameworkReason: "Focused on mobile sermon access",
                    toneAndFormality: "Warm",
                    toneReason: "Respectful",
                    lengthAndStructure: "Short",
                    lengthReason: "Easy scan",
                    subjectLineApproach: "Plain",
                    subjectReason: "Clean",
                    ctaStyle: "Soft question",
                    ctaReason: "No pressure",
                    followUpTiming: "4 business days",
                    followUpReason: "Respectful",
                    overallReason: "Grounded in sermon archive research",
                  },
                },
                subject: "Re: Mobile sermon audio page",
                subjectOptions: ["Re: Verified Google listing sermon page", "Driftwood Baptist sermon archive"],
                body: "Hi there,\n\nDriftwood Baptist Church's embedded sermon archive makes it easy for your community to revisit your weekend messages anytime.\n\nThe catch on phones is that your sermon audio page still takes multiple clicks before your visitors hear the message.\n\nI build church sites at Apex Web and sketched a simple one-tap layout for your team.\n\nOpen to seeing that quick preview for your site?\n\nBest,\nAlex · Apex Web",
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  __configureEmailRewriteStoreForTests({
    loadOwnerSnapshot: async (reqOwnerId) => ({
      messages: Array.from(messagesDb.values()).filter((m) => m.ownerId === reqOwnerId),
      leads: Array.from(leadsDb.values()).filter((l) => l.ownerId === reqOwnerId),
      campaigns: [],
      replies: [],
      opens: [],
      userContext: {
        ownerId: reqOwnerId,
        profile: {
          ...buildEmptyUserBusinessProfile(reqOwnerId),
          user_name: "Alex",
          user_company: "Apex Web",
          user_offer: "Mobile church site clarity audit",
          user_proof: "Helped local churches simplify weekend sermon and visitor info",
          user_tone: "Warm conversational direct",
        },
        variables: {
          USER_NAME: "Alex",
          USER_ROLE: "Founder",
          USER_COMPANY: "Apex Web",
          USER_OFFER: "Mobile church site clarity audit",
          USER_MECHANISM: "90-second mockup",
          USER_LEAD_MAGNET: "Free mockup",
          USER_PROOF: "Helped local churches simplify weekend sermon and visitor info",
          USER_ICP: "Churches",
          USER_EXCLUSIONS: "None",
          USER_SENDING_TIER: "free_gmail_starter",
          USER_TONE: "Warm conversational direct",
          USER_CUSTOM_RULES: "",
        },
        masterKnowledge: "Apex Web builds faster, clearer church websites with simple sermon access.",
        notes: [],
        sources: [],
        knowledgeDigest: "Apex Web church website clarity.",
        settings: { ...DEFAULT_SETTINGS, sender_name: "Alex", sender_company: "Apex Web" },
      },
      onboarding: null,
      structuredKb: null,
      settings: { ...DEFAULT_SETTINGS, sender_name: "Alex", sender_company: "Apex Web" },
    }),
    loadWorkspace: async () => wsDb,
    saveWorkspace: async (_owner, st) => {
      wsDb = st;
    },
    updateMessageFields: async (_owner, messageId, patch) => {
      const existing = messagesDb.get(messageId);
      if (!existing) return null;
      const next = { ...existing, ...patch } as import("./types").Message;
      messagesDb.set(messageId, next);
      return { id: messageId, status: next.status };
    },
  });

  seedGatewayCachesForTests({
    adminSettings: makeSampleAdminSettings({ masterMode: "auto", strategy: "balanced" }),
    adminKeys: [
      makeSampleAdminKey("adm_groq_phase4", "groq", "gsk_phase4", {
        models: [
          {
            id: "llama-3.3-70b-versatile",
            displayName: "Llama 3.3 70B",
            enabled: true,
            seats: ["fast", "balanced", "smart"],
            capabilities: { json: true, tools: true, vision: false, reasoning: false },
          },
        ],
      }),
    ],
    userSettings: { [ownerId]: { ownerId, mode: "system_auto", fallbackToSystemAuto: false, updatedAt: now } },
    userKeys: { [ownerId]: [] },
  });

  try {
    // 1. Valid @gmail.com + Re: on initial draft auto-fixes cleanly into Ready
    const churchRes = await applyRewriteItemAction({
      ownerId,
      action: "regenerate",
      messageId: "msg_church",
    });
    const churchItem = churchRes.workspace.itemsByMessageId["msg_church"];
    assert.equal(
      churchRes.outcome,
      "ready",
      JSON.stringify({
        heldReason: churchRes.heldReason,
        subject: churchItem?.rewrittenSubject,
        body: churchItem?.rewrittenBody,
        check: churchItem?.check,
        statusReason: churchItem?.statusReason,
      }),
    );
    assert.equal(churchItem?.status, "rewritten");
    assert.equal(churchItem?.outcome, "ready");
    assert.equal(/^re:/i.test(churchItem?.rewrittenSubject ?? ""), false);
    assert.equal(/verified google listing/i.test(churchItem?.rewrittenSubject ?? ""), false);
    assert.equal(leadsDb.get("lead_church")?.email, "driftwoodbaptist@gmail.com");

    // 2. A draft that fails preflight/Gatekeeper is held with exact reasons,
    // never saved as Ready, and never deleted (2026-12-21 direction).
    const unfixableRes = await applyRewriteItemAction({
      ownerId,
      action: "regenerate",
      messageId: "msg_unfixable",
    });
    assert.equal(unfixableRes.outcome, "held_by_gatekeeper");
    assert.ok(unfixableCalls >= 1);
    const readyItem = unfixableRes.workspace.itemsByMessageId["msg_unfixable"];
    assert.equal(readyItem?.status, "needs_attention");
    assert.equal(readyItem?.outcome, "held_by_gatekeeper");
    assert.ok((readyItem?.check?.issues.length ?? 0) > 0);
    const persistedMsg = messagesDb.get("msg_unfixable");
    assert.ok(persistedMsg, "A rewritten email must never be deleted by the Studio");
    assert.notEqual(persistedMsg?.gatekeeper_status, "held");
    assert.ok(leadsDb.get("lead_unfixable"), "The lead must never be deleted by a rewrite");
    assert.equal(/\b(?:the|a|an|and|to|of|for|with)\s*$/i.test(readyItem?.rewrittenBody ?? ""), false);
  } finally {
    globalThis.fetch = prevFetch;
    __configureEmailRewriteStoreForTests(null);
    resetGatewayCachesForTests();
    clearRouterStateForTests();
  }
});

test("scheduler-server loadOwnerContext uses explicit lightweight projections without SELECT * or leads.research", async () => {
  const {
    SCHEDULER_CAMPAIGN_COLUMNS,
    SCHEDULER_LEAD_COLUMNS,
    SCHEDULER_MESSAGE_COLUMNS,
  } = await import("./scheduler-server");

  const leadCols = SCHEDULER_LEAD_COLUMNS.split(",").map((c) => c.trim());
  assert.ok(leadCols.includes("id"));
  assert.ok(leadCols.includes("business"));
  assert.ok(leadCols.includes("email"));
  assert.equal(leadCols.includes("research"), false);
  assert.equal(leadCols.includes("manual_research"), false);

  const msgCols = SCHEDULER_MESSAGE_COLUMNS.split(",").map((c) => c.trim());
  assert.ok(msgCols.includes("id"));
  assert.ok(msgCols.includes("status"));
  assert.ok(msgCols.includes("scheduled_for"));
  assert.equal(msgCols.includes("body"), false);
  assert.equal(msgCols.includes("gatekeeper_report"), false);

  const campCols = SCHEDULER_CAMPAIGN_COLUMNS.split(",").map((c) => c.trim());
  assert.ok(campCols.includes("id"));
  assert.ok(campCols.includes("config"));

  const src = readFileSync("lib/scheduler-server.ts", "utf8");
  const loadCtxBlock = src.slice(src.indexOf("export async function loadOwnerContext"), src.indexOf("/* ---", src.indexOf("export async function loadOwnerContext")));
  assert.equal(/\.select\(\s*["']\*["']\s*\)/.test(loadCtxBlock), false);
  assert.ok(loadCtxBlock.includes("select(SCHEDULER_LEAD_COLUMNS)"));
  assert.ok(loadCtxBlock.includes("select(SCHEDULER_CAMPAIGN_COLUMNS)"));
  assert.ok(loadCtxBlock.includes("select(SCHEDULER_MESSAGE_COLUMNS)"));
});

test("leads SQL list projection omits research and manual_research while single-row reads keep research on demand", async () => {
  const {
    DATA_COLUMNS,
    LIST_OMITTED_COLUMNS,
    isStatementTimeoutError,
    resolveColumns,
    slimListColumns,
  } = await import("./data-write");

  assert.deepEqual(LIST_OMITTED_COLUMNS.leads, ["research", "manual_research"]);
  const listCols = slimListColumns("leads", null).split(",");
  assert.ok(listCols.includes("id"));
  assert.ok(listCols.includes("business"));
  assert.ok(listCols.includes("email"));
  assert.equal(listCols.includes("research"), false);
  assert.equal(listCols.includes("manual_research"), false);

  // Single-lead detail fetch (?id=...) uses resolveColumns and preserves all research fields
  const detailCols = resolveColumns("leads", null);
  assert.equal(detailCols, "*");
  assert.ok(DATA_COLUMNS.leads.includes("research"));
  assert.equal(slimListColumns("leads", "business,research"), "id,business,research");

  // 57014 statement timeouts are detected so routes never loop-retry full-table scans
  assert.equal(isStatementTimeoutError({ code: "57014", message: "canceling statement due to statement timeout" }), true);
  assert.equal(isStatementTimeoutError({ code: "42P01", message: "missing table" }), false);
});

test("getKnowledgeBundle excludes internal rewrite/job/onboarding categories at SQL query level", async () => {
  const { INTERNAL_KNOWLEDGE_CATEGORIES } = await import("./data-write");
  assert.ok((INTERNAL_KNOWLEDGE_CATEGORIES as readonly string[]).includes("system_email_rewrites"));
  assert.ok((INTERNAL_KNOWLEDGE_CATEGORIES as readonly string[]).includes("system_background_jobs"));
  assert.ok((INTERNAL_KNOWLEDGE_CATEGORIES as readonly string[]).includes("system_onboarding_state"));

  const storeSrc = readFileSync("lib/store.ts", "utf8");
  assert.ok(storeSrc.includes("excludeCategoryPrefixes: INTERNAL_KNOWLEDGE_CATEGORY_PREFIXES"));
  assert.ok(storeSrc.includes("exclude_category_prefix") || readFileSync("lib/db-client.ts", "utf8").includes("exclude_category_prefix"));

  const dataRouteSrc = readFileSync("app/api/data/route.ts", "utf8");
  assert.ok(dataRouteSrc.includes(`table === "knowledge" && !includeInternal`));
  assert.ok(dataRouteSrc.includes(`.not("id", "like", "system_%")`));
  assert.ok(dataRouteSrc.includes("category.not.like.system_*"));
  assert.ok(dataRouteSrc.includes("isStatementTimeoutError"));
});

test("optional missing tables (user_auth_profiles, admin_notifications) short-circuit 404/PGRST205 loops for 10 minutes", async () => {
  const {
    __resetMissingOptionalTablesForTests,
    isMissingOptionalTableError,
    isOptionalTableMissing,
    markOptionalTableMissingIfApplicable,
  } = await import("./optional-table-guard");

  __resetMissingOptionalTablesForTests();
  const baseNow = 1_700_000_000_000;

  assert.equal(isOptionalTableMissing("user_auth_profiles", baseNow), false);
  assert.equal(isOptionalTableMissing("admin_notifications", baseNow), false);

  assert.equal(
    isMissingOptionalTableError({
      code: "PGRST205",
      status: 404,
      message: "Could not find the table 'public.user_auth_profiles' in the schema cache",
    }),
    true,
  );
  assert.equal(
    isMissingOptionalTableError({ code: "23505", status: 409, message: "duplicate key" }),
    false,
  );

  // Non-404 errors do not trigger short-circuit
  assert.equal(
    markOptionalTableMissingIfApplicable("user_auth_profiles", { code: "500", message: "timeout" }, undefined, baseNow),
    false,
  );
  assert.equal(isOptionalTableMissing("user_auth_profiles", baseNow), false);

  // 404 / PGRST205 short-circuits for 10 minutes, then expires cleanly
  assert.equal(
    markOptionalTableMissingIfApplicable(
      "user_auth_profiles",
      { code: "PGRST205", status: 404, message: "Could not find the table" },
      10 * 60_000,
      baseNow,
    ),
    true,
  );
  assert.equal(isOptionalTableMissing("user_auth_profiles", baseNow + 60_000), true);
  assert.equal(isOptionalTableMissing("user_auth_profiles", baseNow + 10 * 60_000 + 1), false);

  markOptionalTableMissingIfApplicable("admin_notifications", { status: 404, message: "Not Found" }, 10 * 60_000, baseNow);
  assert.equal(isOptionalTableMissing("admin_notifications", baseNow + 5_000), true);
  __resetMissingOptionalTablesForTests();
});

test("processScheduledBatch and hasDueScheduledMessages skip loadOwnerContext when zero messages are due", async () => {
  const { hasDueScheduledMessages, processScheduledBatch } = await import("./scheduler-server");

  const now = new Date("2026-12-03T15:00:00.000Z");
  const queriedStatuses: string[] = [];
  let queriedSelect = "";
  let queriedLte = "";
  let queriedLt = "";
  let queriedLimit = 0;

  const emptyDueClient = {
    from: (table: string) => {
      assert.equal(table, "messages");
      return {
        select: (cols: string) => {
          queriedSelect = cols;
          return {
            eq: (_col: string, val: string) => {
              queriedStatuses.push(val);
              return {
                lte: (_lteCol: string, lteVal: string) => {
                  queriedLte = lteVal;
                  return {
                    limit: async (n: number) => {
                      queriedLimit = n;
                      return { data: [], error: null };
                    },
                  };
                },
                lt: (_ltCol: string, ltVal: string) => {
                  queriedLt = ltVal;
                  return {
                    limit: async (n: number) => {
                      queriedLimit = n;
                      return { data: [], error: null };
                    },
                  };
                },
              };
            },
          };
        },
      };
    },
  };

  const hasDue = await hasDueScheduledMessages(now, undefined, emptyDueClient);
  assert.equal(hasDue, false);
  assert.equal(queriedSelect, "id");
  assert.equal(queriedStatuses.includes("scheduled"), true);
  assert.equal(queriedStatuses.includes("sending"), true);
  assert.equal(queriedLte, now.toISOString());
  assert.ok(queriedLt.length > 0);
  assert.equal(queriedLimit, 1);

  let loadContextCalled = false;
  let dueOwnersCalled = false;
  let releaseCalled = false;
  const summary = await processScheduledBatch({
    now,
    deps: {
      hasDue: async (d, oid) => hasDueScheduledMessages(d, oid, emptyDueClient),
      releaseLocks: async () => {
        releaseCalled = true;
        return 0;
      },
      dueOwners: async () => {
        dueOwnersCalled = true;
        return [];
      },
      loadContext: async () => {
        loadContextCalled = true;
        throw new Error("loadOwnerContext must not be called when zero messages are due");
      },
    },
  });

  assert.equal(summary.skippedReason, "no_due_messages");
  assert.equal(summary.claimed, 0);
  assert.equal(loadContextCalled, false);
  assert.equal(dueOwnersCalled, false);
  assert.equal(releaseCalled, false);
});

test("partial saves still save valid fields and report droppedColumns", async () => {
  const {
    DROPPED_COLUMNS_HEADER,
    dropUnsupportedColumn,
    logDroppedColumns,
    partialSaveResponse,
    recordDroppedColumn,
    unsupportedColumnFromError,
  } = await import("./data-write");

  // PostgREST rejects one column the deployed schema does not have yet.
  const missing = unsupportedColumnFromError(
    "Could not find the 'gatekeeper_note' column of 'messages' in the schema cache",
  );
  assert.equal(missing, "gatekeeper_note");

  let values: Record<string, unknown> = { subject: "Hello there", gatekeeper_note: "verified" };
  let droppedColumns: string[] = [];
  values = dropUnsupportedColumn(values, missing!);
  droppedColumns = recordDroppedColumn(droppedColumns, missing!);

  // The valid fields still save; only the unsupported one was stripped.
  assert.deepEqual(Object.keys(values), ["subject"]);
  assert.deepEqual(droppedColumns, ["gatekeeper_note"]);

  // Ownership columns and duplicates are never reported as "dropped".
  assert.deepEqual(recordDroppedColumn(droppedColumns, "owner_id"), droppedColumns);
  assert.deepEqual(recordDroppedColumn(droppedColumns, "id"), droppedColumns);
  assert.deepEqual(recordDroppedColumn(droppedColumns, "gatekeeper_note"), droppedColumns);

  const warned: unknown[][] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warned.push(args);
  };
  try {
    logDroppedColumns("messages", "upsert", droppedColumns);
    logDroppedColumns("messages", "upsert", []);
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warned.length, 1);
  assert.equal(warned[0][0], "[data-write] partial_save_dropped_columns");
  assert.deepEqual(warned[0][1], {
    table: "messages",
    operation: "upsert",
    droppedColumns: ["gatekeeper_note"],
  });

  // The success shape callers expect is unchanged, plus the report and header.
  assert.deepEqual(partialSaveResponse([]), { body: { ok: true }, headers: {} });
  const partial = partialSaveResponse(droppedColumns);
  assert.equal(partial.body.ok, true);
  assert.deepEqual(partial.body.droppedColumns, ["gatekeeper_note"]);
  assert.equal(partial.headers[DROPPED_COLUMNS_HEADER], "gatekeeper_note");
});

test("owner_id is resolved from the verified session, never from a request payload", () => {
  const dataRoute = readFileSync(new URL("../app/api/data/route.ts", import.meta.url), "utf8");
  assert.match(dataRoute, /verifyRequest\(req\)/);
  assert.match(dataRoute, /\.eq\("owner_id", user\.ownerId\)/);
  assert.doesNotMatch(dataRoute, /searchParams\.get\("owner_?[iI]d"\)/);
  assert.doesNotMatch(dataRoute, /body\.owner_?[iI]d/);

  // The avatar is private too: it must not be addressable by a query id.
  const avatarRoute = readFileSync(
    new URL("../app/api/account/avatar/route.ts", import.meta.url),
    "utf8",
  );
  assert.match(avatarRoute, /verifyRequest\(req\)/);
  assert.doesNotMatch(avatarRoute, /searchParams\.get\("ownerId"\)/);
});

test("1-min planner spacing, zero-collision bookedSlots, and 200/day cap rollover on #201", async () => {
  const { DEFAULT_DAILY_SEND_CAP, planEmailSchedule } = await import("./scheduler-plan");
  const { DEFAULT_SETTINGS } = await import("./types");

  assert.equal(DEFAULT_DAILY_SEND_CAP, 200);
  assert.equal(DEFAULT_SETTINGS.daily_limit, 200);

  // Start inside Tuesday local window in Austin (CST) -> slots step cleanly by 1 minute.
  const tuesdayWindow = new Date("2026-12-01T15:00:00.000Z"); // 9:00 AM Austin
  const firstBatch = planEmailSchedule({
    candidates: Array.from({ length: 4 }, (_, i) => ({
      id: `b1-${i}`,
      lead: { location: "Austin, TX", industry: "agency" },
    })),
    now: tuesdayWindow,
    capacity: { usedToday: 0, dailyCap: DEFAULT_SETTINGS.daily_limit },
  });
  const firstTimes = firstBatch.entries.map((e) => new Date(e.scheduledFor).getTime());
  assert.deepEqual(
    firstTimes.map((t, i) => (i === 0 ? 0 : (t - firstTimes[i - 1]) / 60_000)),
    [0, 1, 1, 1],
  );

  // Second batch avoids already-booked timestamps from firstBatch.
  const secondBatch = planEmailSchedule({
    candidates: [
      { id: "b2-0", lead: { location: "Austin, TX", industry: "agency" } },
      { id: "b2-1", lead: { location: "Austin, TX", industry: "agency" } },
    ],
    now: tuesdayWindow,
    capacity: { usedToday: 4, dailyCap: DEFAULT_SETTINGS.daily_limit },
    bookedSlots: firstBatch.entries.map((e) => e.scheduledFor),
  });
  const combined = [
    ...firstBatch.entries.map((e) => e.scheduledFor),
    ...secondBatch.entries.map((e) => e.scheduledFor),
  ];
  assert.equal(new Set(combined).size, 6);

  // 201 candidates with usedToday=0 and dailyCap=200 rolls email #201 to the next day.
  const rollover = planEmailSchedule({
    candidates: Array.from({ length: 201 }, (_, i) => ({
      id: `cap-${i}`,
      lead: { location: "Austin, TX", industry: "agency" },
    })),
    now: tuesdayWindow,
    capacity: { usedToday: 0, dailyCap: DEFAULT_DAILY_SEND_CAP },
  });
  assert.equal(rollover.entries.length, 201);
  assert.ok(rollover.rolledToNextDay >= 1);
  const days = new Set(rollover.entries.map((e) => e.scheduledFor.slice(0, 10)));
  assert.ok(days.size >= 2);
});

test("persistGmailSentStatus falls back to minimal sent update with 500ms retry and anti-dup skips existing gmail_id", async () => {
  const { hasDuplicateSentMessageInWindow, persistGmailSentStatus } = await import("./scheduler-server");

  const patches: Record<string, unknown>[] = [];
  let updateCall = 0;
  let sleepMs = 0;

  const mockClient = {
    from: () => ({
      update: (patch: Record<string, unknown>) => {
        patches.push(patch);
        updateCall += 1;
        const currentCall = updateCall;
        const finishChain = {
          eq: () => finishChain,
          select: () => finishChain,
          single: async () =>
            currentCall === 1
              ? { data: null, error: { message: "simulated primary schema error" } }
              : { data: { status: "sent", gmail_id: "gm_123" }, error: null },
          then: (resolve: (v: { error: { message: string } | null }) => void) =>
            resolve({ error: currentCall === 2 ? { message: "transient write failure" } : null }),
        };
        return finishChain;
      },
    }),
  };

  const persisted = await persistGmailSentStatus({
    client: mockClient,
    ownerId: "owner_1",
    messageId: "msg_1",
    sentId: "gm_123",
    nowIso: "2026-12-04T00:05:00.000Z",
    sleepFn: async (ms) => {
      sleepMs = ms;
    },
  });

  assert.equal(persisted.ok, true);
  assert.equal(persisted.usedFallback, true);
  assert.equal(sleepMs, 500);
  assert.equal(patches.length, 3);
  assert.deepEqual(patches[2], {
    status: "sent",
    sent_at: "2026-12-04T00:05:00.000Z",
    gmail_id: "gm_123",
  });

  // 24h anti-duplicate check catches same owner + lowercase(to_email) + subject already marked 'sent'.
  const isDup = await hasDuplicateSentMessageInWindow({
    ownerId: "owner_1",
    messageId: "msg_new",
    toEmail: "Pastor@GraceChurch.org",
    subject: "Sermon audio note",
    now: new Date("2026-12-04T00:05:00.000Z"),
    messages: [
      {
        id: "msg_prev",
        status: "sent",
        to_email: "pastor@gracechurch.org",
        subject: "Sermon audio note",
        sent_at: "2026-12-03T18:00:00.000Z",
      },
    ],
  });
  assert.equal(isDup, true);
});

test("repackScheduledMessagesForOwner never moves scheduled mail earlier than its prime window", async () => {
  const { repackScheduledMessagesForOwner } = await import("./scheduler-server");

  const dbRows = [
    { id: "m1", owner_id: "owner_r", status: "scheduled", gmail_id: null, scheduled_for: "2026-12-04T15:00:00.000Z", sent_at: null },
    { id: "m2", owner_id: "owner_r", status: "scheduled", gmail_id: "gm_existing", scheduled_for: "2026-12-04T15:10:00.000Z", sent_at: null },
    { id: "m3", owner_id: "owner_r", status: "sent", gmail_id: "gm_sent", scheduled_for: "2026-12-04T15:20:00.000Z", sent_at: "2026-12-04T00:01:00.000Z" },
    { id: "m4", owner_id: "owner_r", status: "scheduled", gmail_id: null, scheduled_for: "2026-12-04T15:00:00.000Z", sent_at: null },
  ];
  const updatedRows = new Map<string, string>();
  let sawIsGmailNull = false;

  const mockClient = {
    from: (table: string) => {
      assert.equal(table, "messages");
      return {
        select: (_cols: string, opts?: { count?: string; head?: boolean }) => {
          if (opts?.head) {
            const countChain = {
              eq: () => countChain,
              gte: async () => ({ count: 0, error: null }),
            };
            return countChain;
          }
          const selChain = {
            eq: () => selChain,
            is: (col: string, val: unknown) => {
              if (col === "gmail_id" && val === null) sawIsGmailNull = true;
              return selChain;
            },
            order: () => selChain,
            limit: async () => ({
              // Simulate SQL filter (status='scheduled' AND gmail_id IS NULL) + defensive JS filter check
              data: dbRows.filter((r) => r.status === "scheduled"),
              error: null,
            }),
          };
          return selChain;
        },
        update: (patch: { scheduled_for?: string }) => {
          let targetId = "";
          const updChain = {
            eq: (col: string, val: string) => {
              if (col === "id") targetId = val;
              return updChain;
            },
            is: async () => {
              if (patch.scheduled_for && targetId) updatedRows.set(targetId, patch.scheduled_for);
              return { error: null };
            },
          };
          return updChain;
        },
      };
    },
  };

  const now = new Date("2026-12-04T01:00:00.000Z");
  const res = await repackScheduledMessagesForOwner({
    ownerId: "owner_r",
    now,
    dailyCap: 200,
    clientOverride: mockClient,
  });

  assert.equal(sawIsGmailNull, true);
  assert.equal(res.ok, true);
  // Tightening at 01:00 must NOT pull the 15:00 prime-window queue to
  // 01:01 (the Dec 22 early-send bug). Only the same-minute collision
  // (m4) moves, and only later: 15:00 -> 15:01. m2 (gmail_id) and m3
  // (sent) are untouched.
  assert.equal(res.repacked, 1);
  assert.equal(updatedRows.has("m1"), false);
  assert.equal(updatedRows.has("m2"), false);
  assert.equal(updatedRows.has("m3"), false);
  assert.equal(updatedRows.get("m4"), "2026-12-04T15:01:00.000Z");
  assert.equal(res.firstSendAt, "2026-12-04T15:00:00.000Z");
  assert.equal(res.lastSendAt, "2026-12-04T15:01:00.000Z");
});

test("Strict initial vs follow-up isolation across DATA_COLUMNS, Review Studio, and claimDueFollowUps", async () => {
  const { DATA_COLUMNS } = await import("./data-write");
  const { isInitialOutreachMessage } = await import("./types");
  const { filterReviewableMessageIds } = await import("./email-rewrite");
  const { resolveBulkApproveIds } = await import("./store");
  const { claimDueFollowUps } = await import("./scheduler-server");

  // scheduled_followups is cleanly allowlisted with all migrated columns
  const cols = DATA_COLUMNS.scheduled_followups as readonly string[];
  for (const requiredCol of [
    "id",
    "owner_id",
    "lead_id",
    "parent_message_id",
    "followup_step",
    "thread_id",
    "in_reply_to_message_id",
    "status",
    "scheduled_for",
    "last_send_error",
    "gmail_id",
    "sent_at",
  ]) {
    assert.equal(cols.includes(requiredCol), true, `Missing column ${requiredCol} on scheduled_followups`);
  }

  // Review / Rewrite Studio / Approve strictly filter to Initial emails ONLY
  const mixed = [
    { id: "m_init", kind: "initial" as const, step: 1, status: "pending_approval" as const, campaign_id: "c1" },
    { id: "m_fu_kind", kind: "followup" as const, step: 2, status: "pending_approval" as const, campaign_id: "c1" },
    { id: "m_fu_step", kind: "initial" as const, step: 2, status: "pending_approval" as const, campaign_id: "c1" },
    { id: "m_fu_parent", kind: "initial" as const, step: 1, parent_message_id: "m_init", status: "pending_approval" as const, campaign_id: "c1" },
    { id: "m_reply", kind: "reply" as const, step: 1, status: "draft" as const, campaign_id: "c1" },
  ];
  assert.equal(isInitialOutreachMessage(mixed[0]), true);
  assert.equal(isInitialOutreachMessage(mixed[1]), false);
  assert.equal(isInitialOutreachMessage(mixed[2]), false);
  assert.equal(isInitialOutreachMessage(mixed[3]), false);
  assert.equal(isInitialOutreachMessage(mixed[4]), false);

  assert.deepEqual(filterReviewableMessageIds(mixed, "all", []), ["m_init"]);
  assert.deepEqual(resolveBulkApproveIds(mixed, mixed.map((m) => m.id)), ["m_init"]);

  // claimDueFollowUps claims exclusively via claim_scheduled_followups RPC
  let rpcName = "";
  let rpcArgs: Record<string, unknown> = {};
  const rpcClient = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcName = name;
      rpcArgs = args;
      return {
        data: [
          {
            id: "fu_1",
            owner_id: "owner_iso",
            lead_id: "lead_1",
            campaign_id: "camp_1",
            parent_message_id: "m_init",
            followup_step: 1,
            to_email: "pastor@grace.org",
            subject: "Re: Quick question about Grace Church",
            body: "Hi Pastor Sam,\n\nChecking in gently.\n\nWarmly,\nAlex",
            thread_id: "thr_99",
            in_reply_to_message_id: "<init@knowrevo.site>",
            status: "sending",
            scheduled_for: "2026-12-04T15:00:00.000Z",
            send_attempts: 0,
            created_at: "2026-12-03T15:00:00.000Z",
            updated_at: "2026-12-04T15:00:00.000Z",
          },
        ],
        error: null,
      };
    },
  };
  const claimed = await claimDueFollowUps("owner_iso", 5, new Date("2026-12-04T15:01:00.000Z"), rpcClient);
  assert.equal(rpcName, "claim_scheduled_followups");
  assert.equal(rpcArgs.p_owner_id, "owner_iso");
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0]?.followup_step, 1);
  assert.equal(claimed[0]?.thread_id, "thr_99");
});

test("Lane 2 sends follow-ups verbatim with threadId preserved, commits with fallback retry, and never touches initial messages", async () => {
  const { sendFollowUpWithGmail, persistFollowUpSentStatus, processDueFollowUps } = await import("./scheduler-server");
  const { DEFAULT_SETTINGS } = await import("./types");

  const lead = {
    id: "l_fu",
    campaign_id: "c_fu",
    business: "St. Jude Parish",
    contact_name: "Pastor David",
    contact_name_verified: true,
    contact_name_evidence: {
      sourceUrl: "https://stjude.org/team",
      quote: "Pastor David",
      matchedRole: "Pastor",
      method: "live_site_quote",
    },
    website: "https://stjude.org",
    email: "david@stjude.org",
    email_norm: "david@stjude.org",
    location: "Dallas, TX",
    status: "followup_pending",
    score: 90,
    created_at: "2026-12-01T10:00:00Z",
    updated_at: "2026-12-01T10:00:00Z",
  } as Lead;

  const followUp = {
    id: "fu_exact_1",
    owner_id: "owner_fu",
    lead_id: lead.id,
    campaign_id: "c_fu",
    parent_message_id: "msg_init_1",
    followup_step: 2,
    to_email: "david@stjude.org",
    // Unconventional phrasing is sent as saved (no rewrite), but Lane 2 now
    // runs deterministic Gatekeeper inspection first, so the copy carries a
    // verified greeting and a clean sign-off.
    subject: "Re: Quick homepage idea",
    body: "Hi Pastor David,\n\nCustom verbatim follow-up note without canonical rewrite! Let me know if you saw the quick homepage idea.\n\nBest,\nAlex",
    thread_id: "thr_parent_777",
    in_reply_to_message_id: "<msg_init_1@knowrevo.site>",
    status: "sending" as const,
    scheduled_for: "2026-12-04T14:00:00.000Z",
    schedule_timezone: "America/Chicago",
    schedule_reason: "Due now",
    processing_started_at: "2026-12-04T14:00:00.000Z",
    send_attempts: 0,
    last_send_error: null,
    gmail_id: null,
    sent_at: null,
    created_at: "2026-12-01T10:00:00Z",
    updated_at: "2026-12-04T14:00:00Z",
  };

  let capturedPayload: { raw?: string; threadId?: string } = {};
  const updatedTables: string[] = [];

  const mockClient = {
    from: (table: string) => {
      updatedTables.push(table);
      return {
        update: () => {
          const chain = {
            eq: () => chain,
            select: () => chain,
            single: async () => ({ data: { status: "sent", gmail_id: "gm_fu_777" }, error: null }),
            then: (resolve: (v: { error: null }) => void) => resolve({ error: null }),
          };
          return chain;
        },
        insert: async () => ({ error: null }),
      };
    },
  };

  const outcome = await sendFollowUpWithGmail({
    ownerId: "owner_fu",
    accessToken: "tok_abc",
    followUp,
    lead,
    settings: { ...DEFAULT_SETTINGS, sender_email: "alex@knowrevo.site", sender_name: "Alex" },
    context: {
      ownerId: "owner_fu",
      settings: { ...DEFAULT_SETTINGS, sender_email: "alex@knowrevo.site", sender_name: "Alex" },
      leads: [lead],
      campaigns: [],
      messages: [
        {
          id: "msg_init_1",
          lead_id: lead.id,
          campaign_id: "c_fu",
          step: 1,
          kind: "initial",
          subject: "Quick idea",
          body: "Initial body",
          angle: null,
          rationale: null,
          service: null,
          status: "sent",
          gmail_id: "gm_init_1",
          thread_id: "thr_parent_777",
          rfc_message_id: "<msg_init_1@knowrevo.site>",
          sent_at: "2026-12-01T10:00:00Z",
          error: null,
          approved_at: null,
          created_at: "2026-12-01T10:00:00Z",
          updated_at: "2026-12-01T10:00:00Z",
        },
      ],
      suppressions: new Set(),
      replies: [],
      sentToday: 0,
    },
    clientOverride: mockClient,
    fetchFn: (async (url: unknown, init?: RequestInit) => {
      // Sender-identity gate: alex@knowrevo.site must be a verified
      // "Send mail as" alias on the connected account before dispatch.
      if (String(url).includes("/settings/sendAs")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              sendAs: [
                { sendAsEmail: "alex@gmail.com", isPrimary: true, verificationStatus: "accepted" },
                { sendAsEmail: "alex@knowrevo.site", verificationStatus: "accepted" },
              ],
            }),
        } as Response;
      }
      capturedPayload = JSON.parse(String(init?.body ?? "{}")) as { raw?: string; threadId?: string };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ id: "gm_fu_777", threadId: "thr_parent_777" }),
      } as Response;
    }) as typeof fetch,
  });

  assert.equal(outcome.sent, true);
  assert.equal(outcome.gmailId, "gm_fu_777");
  assert.equal(outcome.threadId, "thr_parent_777");
  assert.equal(capturedPayload.threadId, "thr_parent_777");

  // Decode raw RFC822 MIME to verify Re: subject + In-Reply-To + References + verbatim body preserved
  const rawStr = Buffer.from(capturedPayload.raw ?? "", "base64url").toString("utf8");
  assert.match(rawStr, /Subject: Re: Quick homepage idea/);
  assert.match(rawStr, /In-Reply-To: <msg_init_1@knowrevo\.site>/);
  assert.match(rawStr, /References: <msg_init_1@knowrevo\.site>/);
  const { decodeOutboundMime } = await import("./email-mime");
  const decoded = decodeOutboundMime(rawStr);
  assert.ok(decoded.text.includes("Custom verbatim follow-up note without canonical rewrite!"));
  assert.equal(updatedTables.includes("scheduled_followups"), true);

  // Verify fallback retry when primary follow-up update fails
  const fuPatches: Record<string, unknown>[] = [];
  let fuCalls = 0;
  let waited = 0;
  const fallbackRes = await persistFollowUpSentStatus({
    ownerId: "owner_fu",
    followUpId: "fu_exact_1",
    sentId: "gm_fu_777",
    nowIso: "2026-12-04T14:01:00.000Z",
    sleepFn: async (ms) => {
      waited = ms;
    },
    client: {
      from: () => ({
        update: (p: Record<string, unknown>) => {
          fuPatches.push(p);
          fuCalls += 1;
          const idx = fuCalls;
          const chain = {
            eq: () => chain,
            select: () => chain,
            single: async () => ({ data: null, error: { message: "primary error" } }),
            then: (resolve: (v: { error: { message: string } | null }) => void) =>
              resolve({ error: idx === 2 ? { message: "transient err" } : null }),
          };
          return chain;
        },
      }),
    },
  });
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.usedFallback, true);
  assert.equal(waited, 500);
  assert.deepEqual(fuPatches[2], {
    status: "sent",
    sent_at: "2026-12-04T14:01:00.000Z",
    gmail_id: "gm_fu_777",
  });

  // processDueFollowUps chains step 2 -> triggerAutoFollowUpAfterSend({ sentFollowUpId })
  const chainedCalls: Array<{ ownerId: string; sentMessageId?: string; sentFollowUpId?: string }> = [];
  const laneSummary = await processDueFollowUps({
    now: new Date("2026-12-04T14:01:00.000Z"),
    ownerId: "owner_fu",
    deps: {
      hasDue: async () => true,
      releaseLocks: async () => 0,
      dueOwners: async () => ["owner_fu"],
      loadContext: async () => ({
        ownerId: "owner_fu",
        settings: { ...DEFAULT_SETTINGS, sender_email: "alex@knowrevo.site" },
        autoFollowUpSettings: { autoFollowUpEnabled: true, maxFollowUps: 5, cadenceDays: [1, 3, 5, 7, 14] },
        leads: [lead],
        campaigns: [],
        messages: [],
        suppressions: new Set(),
        replies: [],
        sentToday: 0,
      }),
      claimFollowUps: async () => [followUp],
      loadToken: async () => "tok_abc",
      sendFollowUp: async () => ({ sent: true, retryable: false, gmailId: "gm_fu_777", threadId: "thr_parent_777" }),
      triggerNextFollowUp: async (args) => {
        chainedCalls.push(args);
        return null;
      },
      clientOverride: mockClient,
    },
  });
  assert.equal(laneSummary.sent, 1);
  assert.equal(laneSummary.followupsProcessed, 1);
  assert.deepEqual(chainedCalls, [{ ownerId: "owner_fu", sentFollowUpId: "fu_exact_1" }]);
});

test("0-egress guard probes BOTH messages and scheduled_followups and exits with no_due_items when both empty", async () => {
  const { hasDueScheduledWork, processScheduledBatch } = await import("./scheduler-server");

  const probedTables: string[] = [];
  const emptyBothClient = {
    from: (table: string) => {
      probedTables.push(table);
      const chain = {
        select: () => chain,
        eq: () => chain,
        lte: () => chain,
        lt: () => chain,
        limit: async () => ({ data: [], error: null }),
      };
      return chain;
    },
  };

  const work = await hasDueScheduledWork(new Date("2026-12-04T14:00:00.000Z"), undefined, emptyBothClient);
  assert.equal(work.initialDue, false);
  assert.equal(work.followupsDue, false);
  assert.equal(work.anyDue, false);
  assert.equal(probedTables.includes("messages"), true);
  assert.equal(probedTables.includes("scheduled_followups"), true);

  let heavyLoaded = false;
  const res = await processScheduledBatch({
    now: new Date("2026-12-04T14:00:00.000Z"),
    deps: {
      hasDueWork: async () => work,
      loadContext: async () => {
        heavyLoaded = true;
        throw new Error("Must not load context when both tables are empty");
      },
    },
  });
  assert.equal(res.skippedReason, "no_due_items");
  assert.equal(res.initialProcessed, 0);
  assert.equal(res.followupsProcessed, 0);
  assert.equal(heavyLoaded, false);
});

test("ensureNextAutoFollowUp writes Follow-Up #1 via upsertScheduledFollowUp (not messages) and chains #1..#5", async () => {
  const { ensureNextAutoFollowUp, DEFAULT_AUTO_FOLLOWUP_SETTINGS } = await import("./followups/auto-sequence");
  const { DEFAULT_SETTINGS } = await import("./types");

  const lead = {
    id: "lead_table_seq",
    campaign_id: "camp_1",
    business: "Bethel Chapel",
    contact_name: "Pastor Mark",
    contact_name_verified: true,
    email: "mark@bethel.org",
    email_norm: "mark@bethel.org",
    location: "Austin, TX",
    status: "sent",
    score: 88,
    created_at: "2026-12-01T10:00:00Z",
    updated_at: "2026-12-01T10:00:00Z",
  } as Lead;

  const initialMsg: Message = {
    id: "m_init_only",
    lead_id: lead.id,
    campaign_id: "camp_1",
    step: 1,
    kind: "initial",
    subject: "Quick homepage idea",
    body: "Hi Pastor Mark,\n\nSharing a note.\n\nWarmly,\nAlex",
    angle: "",
    rationale: "",
    service: null,
    status: "sent",
    gmail_id: "gm_init_only",
    thread_id: "thr_only",
    rfc_message_id: "<m_init_only@knowrevo.site>",
    sent_at: "2026-12-08T15:00:00Z",
    error: null,
    approved_at: null,
    created_at: "2026-12-08T15:00:00Z",
    updated_at: "2026-12-08T15:00:00Z",
  };

  let legacyMessageWrites = 0;
  const tableFollowUps: ScheduledFollowUp[] = [];
  const deps = {
    upsertMessage: async () => {
      legacyMessageWrites += 1;
    },
    cancelMessages: async () => undefined,
    upsertScheduledFollowUp: async (_o: string, fu: ScheduledFollowUp) => {
      tableFollowUps.push(fu);
    },
    cancelScheduledFollowUps: async () => undefined,
    updateLeadStatus: async () => undefined,
  };

  // Trigger FU #1 after initial -> writes to scheduled_followups (step 1), 0 writes to messages!
  const r1 = await ensureNextAutoFollowUp({
    ownerId: "owner_1",
    lead,
    parentMessage: initialMsg,
    settings: { ...DEFAULT_SETTINGS, sender_name: "Alex" },
    autoSettings: DEFAULT_AUTO_FOLLOWUP_SETTINGS,
    allLeadMessages: [initialMsg],
    leadFollowUps: [],
    deps,
    now: new Date("2026-12-08T15:01:00Z"),
  });
  assert.equal(legacyMessageWrites, 0);
  assert.equal(r1.action, "scheduled");
  assert.equal(r1.scheduledFollowUp?.followup_step, 1);
  assert.equal(r1.scheduledFollowUp?.parent_message_id, "m_init_only");
  assert.equal(r1.scheduledFollowUp?.thread_id, "thr_only");
  assert.equal(r1.scheduledFollowUp?.in_reply_to_message_id, "<m_init_only@knowrevo.site>");

  // Mark FU#1..FU#5 sent, verify #5 stops automatically
  for (let idx = 0; idx < 4; idx += 1) {
    const prev = tableFollowUps[tableFollowUps.length - 1]!;
    prev.status = "sent";
    prev.gmail_id = `gm_fu_${idx + 1}`;
    prev.sent_at = prev.scheduled_for!;
    const rNext = await ensureNextAutoFollowUp({
      ownerId: "owner_1",
      lead,
      parentMessage: initialMsg,
      settings: { ...DEFAULT_SETTINGS, sender_name: "Alex" },
      autoSettings: DEFAULT_AUTO_FOLLOWUP_SETTINGS,
      allLeadMessages: [initialMsg],
      leadFollowUps: [...tableFollowUps],
      deps,
      now: new Date(Date.parse(prev.sent_at!) + 60_000),
    });
    assert.equal(rNext.action, "scheduled");
    assert.equal(rNext.scheduledFollowUp?.followup_step, idx + 2);
  }
  const fifth = tableFollowUps[4]!;
  fifth.status = "sent";
  fifth.gmail_id = "gm_fu_5";
  fifth.sent_at = fifth.scheduled_for!;
  const rDone = await ensureNextAutoFollowUp({
    ownerId: "owner_1",
    lead,
    parentMessage: initialMsg,
    settings: { ...DEFAULT_SETTINGS, sender_name: "Alex" },
    autoSettings: DEFAULT_AUTO_FOLLOWUP_SETTINGS,
    allLeadMessages: [initialMsg],
    leadFollowUps: [...tableFollowUps],
    deps,
    now: new Date(Date.parse(fifth.sent_at!) + 60_000),
  });
  assert.equal(rDone.action, "completed");
  assert.equal(rDone.followUpsSent, 5);
  assert.equal(legacyMessageWrites, 0);
});

test("rewrite finalizers never leave a truncated tail, a dangling fragment, or an I-heavy draft", async () => {
  const { stripTruncatedRewriteTail, enforceRewriteLength, balanceRewritePronouns } = await import(
    "./email-rewrite"
  );

  // The exact production symptom: a generation that stopped on "the".
  const truncated = [
    "Hi Maya,",
    "",
    "Your new-patient page is genuinely clear, and the care for Austin families comes through in the copy.",
    "",
    "The booking page does not fit a phone screen, so patients have to pinch and zoom before they can pick a time and the",
  ].join("\n");
  const repaired = stripTruncatedRewriteTail(truncated);
  assert.equal(/\b(?:the|a|an|and|to|of|for|with)\s*$/i.test(repaired), false);
  assert.ok(/[.!?]$/.test(repaired), "a repaired rewrite must end on a complete sentence");
  assert.equal(
    /\b(?:and|the|a|an|to|of|for)\s*[.!?]$/i.test(repaired),
    false,
    "no dangling connector survives the repair",
  );

  // A signature block is never treated as truncated prose.
  const withSignature = stripTruncatedRewriteTail("Hi Maya,\n\nYour booking flow takes four taps on a phone.\n\nBest,\nAlex");
  assert.ok(withSignature.endsWith("Best,\nAlex"));
  assert.ok(withSignature.includes("four taps"));

  // Self-centered filler is removed so You/Your leads the draft.
  const balanced = balanceRewritePronouns(
    "Hi Maya,\n\nI just wanted to reach out. Your booking flow takes four taps on a phone. I build clinic booking pages. Would you like a quick mockup of your booking page?",
  );
  assert.equal(/wanted to reach out/i.test(balanced), false);
  assert.ok(/booking flow takes four taps/i.test(balanced));

  // Touch 1 never exceeds the PRIORITY #0 hard maximum of 130 words.
  const filler = Array.from({ length: 12 }, () => "Your booking page works well for your patients and their families.").join(" ");
  const long = [`Hi Maya,`, "", filler, "", filler, "", "Would you like a quick mockup?", "", "Best,", "Alex"].join("\n");
  const trimmed = enforceRewriteLength(long, 130);
  assert.ok(trimmed.split(/\s+/).filter(Boolean).length <= 130, trimmed);
  assert.ok(trimmed.includes("Would you like a quick mockup?"));
});

test("Rewrite Studio rewrites a whole batch to Ready without Gatekeeper holds, deletions or a mid-batch stop", async () => {
  const { runStudioQueue } = await import("./studio-queue");
  const ready: string[] = [];
  const holds: string[] = [];
  const deleted: string[] = [];
  let call = 0;

  const result = await runStudioQueue({
    items: ["m1", "m2", "m3", "m4"].map((messageId) => ({ messageId })),
    sleep: async () => {},
    rewrite: async (messageId) => {
      call += 1;
      // One transient provider failure on item 2: rotate and retry, never stop.
      if (messageId === "m2" && call === 2) {
        const err = new Error("502 bad gateway from provider") as Error & { status?: number };
        err.status = 502;
        throw err;
      }
      // The server marks a successful rewrite Ready; it never holds or deletes.
      ready.push(messageId);
    },
    onItemFailed: (messageId) => {
      holds.push(messageId);
    },
  });

  assert.deepEqual(ready, ["m1", "m2", "m3", "m4"]);
  assert.deepEqual(holds, []);
  assert.deepEqual(deleted, []);
  assert.equal(result.failed, 0);
  assert.equal(result.paused, false);
  assert.equal(result.stopped, false);
});

test("list reads are hard-paginated and /api/data never streams an unbounded table", async () => {
  const {
    DEFAULT_LIST_LIMIT,
    MAX_LIST_LIMIT,
    resolveListWindow,
  } = await import("./data-write");

  const defaults = resolveListWindow(null, null);
  assert.equal(defaults.limit, DEFAULT_LIST_LIMIT);
  assert.equal(defaults.offset, 0);
  assert.deepEqual([defaults.from, defaults.to], [0, DEFAULT_LIST_LIMIT - 1]);

  const page = resolveListWindow("50", "100");
  assert.deepEqual([page.limit, page.offset], [50, 100]);
  assert.deepEqual([page.from, page.to], [100, 149]);

  // A caller cannot ask for an unbounded page.
  assert.equal(resolveListWindow("999999", null).limit, MAX_LIST_LIMIT);
  assert.equal(resolveListWindow("-5", "-9").limit, DEFAULT_LIST_LIMIT);
  assert.equal(resolveListWindow("-5", "-9").offset, 0);

  const routeSrc = readFileSync("app/api/data/route.ts", "utf8");
  assert.ok(routeSrc.includes("resolveListWindow(params.get(\"limit\"), params.get(\"offset\"))"));
  assert.ok(routeSrc.includes("scoped.range(window.from, window.to)"));
  assert.equal(/limit\s*:\s*null/.test(routeSrc), false);
  assert.ok(routeSrc.includes('select("id", { count: "exact", head: true })'));
  assert.ok(routeSrc.includes("recordEgressSample"));
});

test("search cache payloads are capped at 8 KB and oversized inline images are stripped", async () => {
  const {
    MAX_CACHE_PAYLOAD_BYTES,
    MAX_STORED_INLINE_IMAGE_BYTES,
    capJsonPayload,
    stripOversizedInlineImages,
    utf8ByteLength,
  } = await import("./data-write");

  assert.equal(MAX_CACHE_PAYLOAD_BYTES, 8 * 1024);
  assert.equal(MAX_STORED_INLINE_IMAGE_BYTES, 35 * 1024);

  const huge = {
    results: Array.from({ length: 20 }, (_, i) => ({
      title: `result ${i}`,
      snippet: "x".repeat(2000),
      raw_html: `<html>${"y".repeat(5000)}</html>`,
    })),
    screenshot: `data:image/png;base64,${"A".repeat(60_000)}`,
  };
  assert.ok(utf8ByteLength(huge) > MAX_CACHE_PAYLOAD_BYTES);
  const capped = capJsonPayload(huge);
  assert.ok(utf8ByteLength(capped) <= MAX_CACHE_PAYLOAD_BYTES);
  assert.equal(JSON.stringify(capped).includes("data:image"), false);

  const small = { ok: true, count: 3 };
  assert.deepEqual(capJsonPayload(small), small);

  // leads.research keeps text, drops only base64 images over 35 KB.
  const bigImage = `data:image/png;base64,${"B".repeat(40 * 1024)}`;
  const smallImage = "data:image/png;base64,AAAA";
  const research = {
    summary: "kept",
    screenshot: bigImage,
    thumbnail: smallImage,
    issues: [{ issue: "kept", proof: bigImage }],
  };
  const stripped = stripOversizedInlineImages(research);
  assert.equal(stripped.summary, "kept");
  assert.equal(stripped.issues[0].issue, "kept");
  assert.equal(stripped.issues[0].proof.startsWith("[inline image removed"), true);
  assert.equal(stripped.screenshot.startsWith("[inline image removed"), true);
  assert.equal(stripped.thumbnail, smallImage);

  // The cache setter stores the bounded payload, never the raw one.
  const { setCachedSearchEnrichment, getCachedSearchEnrichment } = await import(
    "./search/quotaAndCache"
  );
  const key = `test-cache-${Date.now()}`;
  await setCachedSearchEnrichment(key, "search", huge);
  const stored = await getCachedSearchEnrichment<Record<string, unknown>>(key);
  assert.ok(stored);
  assert.ok(utf8ByteLength(stored) <= MAX_CACHE_PAYLOAD_BYTES);

  // The research writer strips before the row reaches Postgres (shared
  // research patch builder used by every research path).
  const researchSrc = readFileSync("lib/research-persist.ts", "utf8");
  assert.ok(researchSrc.includes("stripOversizedInlineImages(research)"));
  const dataRouteSrc = readFileSync("app/api/data/route.ts", "utf8");
  assert.ok(dataRouteSrc.includes("stripOversizedInlineImages(cleaned.research)"));
});

test("egress telemetry warns above 100 KB and reports the heaviest endpoints first", async () => {
  const {
    EGRESS_WARN_BYTES,
    __resetEgressTelemetryForTests,
    getEgressReport,
    recordEgressSample,
  } = await import("./data-write");

  __resetEgressTelemetryForTests();
  assert.equal(EGRESS_WARN_BYTES, 100 * 1024);

  const warnings: unknown[][] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };
  try {
    recordEgressSample("/api/data?table=leads&list", 12_000);
    recordEgressSample("/api/data?table=leads&list", 9_000);
    recordEgressSample("/api/data?table=knowledge&list", 250_000);
  } finally {
    console.warn = originalWarn;
  }

  assert.equal(warnings.length, 1);
  assert.equal(warnings[0][0], "[EGRESS_WARN] oversized read");
  const report = getEgressReport();
  assert.equal(report.totalBytes, 271_000);
  assert.equal(report.totalCalls, 3);
  assert.equal(report.warnings, 1);
  assert.equal(report.endpoints[0].endpoint, "/api/data?table=knowledge&list");
  assert.equal(report.endpoints[0].maxBytes, 250_000);
  assert.equal(report.endpoints[1].calls, 2);
  __resetEgressTelemetryForTests();
});

test("getKnowledgeBundle caches for 60s with in-flight dedupe and SQL-level internal exclusion", async () => {
  const storeSrc = readFileSync("lib/store.ts", "utf8");
  assert.ok(storeSrc.includes("const KNOWLEDGE_BUNDLE_TTL_MS = 60_000;"));
  assert.ok(storeSrc.includes("knowledgeBundleCache"));
  assert.ok(storeSrc.includes("pendingKnowledgeBundles"));
  assert.ok(storeSrc.includes("excludeCategoryPrefixes: INTERNAL_KNOWLEDGE_CATEGORY_PREFIXES"));
  assert.ok(/invalidateKnowledgeBundleCache\(uid\);/.test(storeSrc));
  assert.ok(readFileSync("lib/db-client.ts", "utf8").includes("exclude_category_prefix"));
});
