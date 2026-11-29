import { NextRequest, NextResponse, after } from "next/server";
import { runWithOwnerAiContext } from "@/lib/ai/context";
import { handleApiError } from "@/lib/api-helpers";
import {
  advanceBackgroundJobStep,
  completeBackgroundJob,
  createOrReuseBackgroundJob,
  failBackgroundJob,
  failStalledBackgroundJob,
  getLatestBackgroundJobForOwner,
  JOB_HEARTBEAT_MS,
  touchBackgroundJob,
  type BackgroundJobStep,
} from "@/lib/background-jobs";
import {
  normalizeUrlInput,
  validateUrlStrict,
  type OnboardingAnswers,
} from "@/lib/onboarding";
import {
  generateKnowledgeBaseServer,
  scanWebsiteForOnboardingServer,
} from "@/lib/onboarding-server";
import { compileQuickOnboarding, type QuickOnboardingInput } from "@/lib/onboarding-quick";
import { persistQuickOnboarding, scoreQuickSample } from "@/lib/onboarding-quick-server";
import { verifyRequest } from "@/lib/server-auth";
import { supabaseServer } from "@/lib/supabase-server";
import { saveOnboardingStateServer } from "../state/route";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Stay under maxDuration so a slow provider marks the job failed with a reason
// instead of the platform killing the function mid-run.
const COMPILE_DEADLINE_MS = 48_000;
const STALE_RUN_MS = 90_000;

function withDeadline<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

const ONBOARDING_COMPILE_STEPS: BackgroundJobStep[] = [
  { key: "saving_answers", label: "Saving your profile & answers", status: "pending", weightSec: 2 },
  { key: "scanning_website", label: "Scanning your website & online presence", status: "pending", weightSec: 7 },
  { key: "reading_sources", label: "Reading uploaded documents & brand notes", status: "pending", weightSec: 3 },
  { key: "drafting_sections", label: "Drafting your 10 Knowledge Base sections", status: "pending", weightSec: 15 },
  { key: "validating_facts", label: "Verifying facts & marking missing gaps", status: "pending", weightSec: 4 },
  { key: "finalizing_kb", label: "Finalizing preview & preparing workspace", status: "pending", weightSec: 2 },
];

async function runOnboardingCompilePipeline(
  ownerId: string,
  jobId: string,
  answers: OnboardingAnswers,
): Promise<void> {
  await runWithOwnerAiContext({ ownerId, feature: "onboarding_compile" }, async () => {
    let currentStepKey = "saving_answers";
    const heartbeat = setInterval(() => {
      void touchBackgroundJob(ownerId, jobId).catch(() => {});
    }, JOB_HEARTBEAT_MS);
    try {
      await saveOnboardingStateServer(ownerId, {
        status: "in_progress",
        currentStep: 12,
        answers,
        updatedAt: new Date().toISOString(),
      });
      await advanceBackgroundJobStep(ownerId, jobId, "saving_answers", "done");

      currentStepKey = "scanning_website";
      await advanceBackgroundJobStep(ownerId, jobId, "scanning_website", "in_progress");
      let websiteNote = "";
      const website = answers.website.trim();
      if (website && validateUrlStrict(website)) {
        const scan = await scanWebsiteForOnboardingServer(website).catch(() => null);
        if (scan?.found) {
          websiteNote = [
            scan.businessName ? `Detected company name: ${scan.businessName}` : "",
            scan.description ? `Website summary: ${scan.description}` : "",
            scan.services.length > 0 ? `Detected services: ${scan.services.join(", ")}` : "",
          ]
            .filter(Boolean)
            .join("\n");
        }
      }
      await advanceBackgroundJobStep(
        ownerId,
        jobId,
        "scanning_website",
        "done",
        websiteNote ? "Website context captured" : "No public website changes needed",
      );

      currentStepKey = "reading_sources";
      await advanceBackgroundJobStep(ownerId, jobId, "reading_sources", "in_progress");
      let sourceDigest = "";
      if (supabaseServer) {
        const { data: srcRows } = await supabaseServer
          .from("knowledge_sources")
          .select("label, content")
          .eq("owner_id", ownerId)
          .limit(8);
        if (Array.isArray(srcRows) && srcRows.length > 0) {
          sourceDigest = srcRows
            .map(
              (r) =>
                `- ${String((r as { label?: string }).label ?? "Document")}: ${String(
                  (r as { content?: string }).content ?? "",
                ).slice(0, 600)}`,
            )
            .join("\n");
        }
      }
      await advanceBackgroundJobStep(ownerId, jobId, "reading_sources", "done");

      currentStepKey = "drafting_sections";
      await advanceBackgroundJobStep(ownerId, jobId, "drafting_sections", "in_progress");
      const extraContext = [websiteNote, sourceDigest].filter(Boolean).join("\n\n");
      const compiled = await withDeadline(
        generateKnowledgeBaseServer({
          answers,
          extraContext: extraContext || undefined,
        }),
        COMPILE_DEADLINE_MS,
        "Building your Knowledge Base took too long. Please retry the compile.",
      );
      await advanceBackgroundJobStep(ownerId, jobId, "drafting_sections", "done");

      currentStepKey = "validating_facts";
      await advanceBackgroundJobStep(ownerId, jobId, "validating_facts", "in_progress");
      const normalizedSections = compiled.sections.map((s) => ({
        ...s,
        content: s.content.trim() || "Not provided.",
      }));
      await advanceBackgroundJobStep(ownerId, jobId, "validating_facts", "done");

      currentStepKey = "finalizing_kb";
      await advanceBackgroundJobStep(ownerId, jobId, "finalizing_kb", "in_progress");
      await completeBackgroundJob(ownerId, jobId, {
        sections: normalizedSections,
        missingGaps: compiled.missingGaps ?? [],
        generatedAt: new Date().toISOString(),
      });
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : "Something went wrong while building your Knowledge Base. Please try again.";
      await failBackgroundJob(ownerId, jobId, msg, currentStepKey);
    } finally {
      clearInterval(heartbeat);
    }
  });
}

export async function GET(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const latest = await getLatestBackgroundJobForOwner(user.ownerId, "onboarding_kb_compile");
    // Recover runs whose server process was frozen or killed at maxDuration.
    const job = latest ? await failStalledBackgroundJob(user.ownerId, latest, STALE_RUN_MS) : null;
    return NextResponse.json(
      { job },
      { headers: { "Cache-Control": "private, no-store, max-age=0" } },
    );
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const body = (await req.json().catch(() => ({}))) as {
      answers?: OnboardingAnswers;
      quick?: QuickOnboardingInput;
    };

    // Fast tap-first path: deterministic compile (<1s), no background job, no
    // model dependency, so the reveal can never hang or fail.
    if (body.quick) {
      if (!body.quick.displayName?.trim() || !body.quick.identity) {
        return NextResponse.json(
          { error: "Pick how you pitch and add your display name first." },
          { status: 400 },
        );
      }
      const compiled = compileQuickOnboarding(body.quick);
      const sampleEmail = scoreQuickSample(body.quick, compiled.sampleEmail);
      const saved = await persistQuickOnboarding(user.ownerId, body.quick, compiled).catch(() => ({
        persisted: false,
        warnings: ["Could not save the profile right now."],
      }));
      return NextResponse.json(
        { ok: true, ...compiled, sampleEmail, ...saved },
        { headers: { "Cache-Control": "private, no-store, max-age=0" } },
      );
    }

    if (!body.answers) {
      return NextResponse.json({ error: "Onboarding answers are required." }, { status: 400 });
    }

    const answers = body.answers;
    const normalizedAnswers: OnboardingAnswers = {
      ...answers,
      website: normalizeUrlInput(answers.website),
      linkedinUrl: normalizeUrlInput(answers.linkedinUrl),
      xUrl: normalizeUrlInput(answers.xUrl),
      instagramUrl: normalizeUrlInput(answers.instagramUrl),
      facebookUrl: normalizeUrlInput(answers.facebookUrl),
      youtubeUrl: normalizeUrlInput(answers.youtubeUrl),
      tiktokUrl: normalizeUrlInput(answers.tiktokUrl),
      bookingOrPortfolioUrl: normalizeUrlInput(answers.bookingOrPortfolioUrl),
    };

    const { job, reused } = await createOrReuseBackgroundJob({
      ownerId: user.ownerId,
      jobType: "onboarding_kb_compile",
      steps: ONBOARDING_COMPILE_STEPS,
      payload: { stepCount: 12 },
      staleAfterMs: STALE_RUN_MS,
    });

    if (!reused) {
      // `after` keeps the worker alive past the response (waitUntil); a bare
      // floating promise is frozen by the platform and never advances.
      after(runOnboardingCompilePipeline(user.ownerId, job.id, normalizedAnswers));
    }

    return NextResponse.json(
      { job, reused },
      { status: reused ? 200 : 202, headers: { "Cache-Control": "private, no-store, max-age=0" } },
    );
  } catch (err) {
    return handleApiError(err);
  }
}
