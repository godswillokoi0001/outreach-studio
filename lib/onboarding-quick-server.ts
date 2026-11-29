import { saveUserBusinessProfileServer } from "./global-knowledge/user-context";
import { saveSupabaseSettingsServer, supabaseServer } from "./supabase-server";
import { validateEmailQuality } from "./compose";
import {
  quickSampleResearch,
  type QuickCompileResult,
  type QuickOnboardingInput,
  type QuickSampleEmail,
} from "./onboarding-quick";

/** Run the same Priority #0 gate compose/rewrite use against the reveal sample. */
export function scoreQuickSample(
  input: QuickOnboardingInput,
  sample: QuickSampleEmail,
): QuickSampleEmail {
  const check = validateEmailQuality({
    subject: sample.subject,
    body: sample.body,
    kind: "initial",
    leadBusiness: sample.prospect,
    includeOptOutFooter: false,
    research: quickSampleResearch(input),
  });
  return { ...sample, check: { passed: check.passed, issues: check.issues } };
}

export interface PersistQuickResult {
  persisted: boolean;
  warnings: string[];
}

/**
 * Saves the lean onboarding output in place. Never deletes leads, campaigns or
 * the account; only owner-scoped profile, settings, onboarding state and
 * knowledge rows are updated so existing accounts can re-run Quick Setup.
 */
export async function persistQuickOnboarding(
  ownerId: string,
  input: QuickOnboardingInput,
  compiled: QuickCompileResult,
): Promise<PersistQuickResult> {
  const warnings: string[] = [];
  if (!supabaseServer || !ownerId) return { persisted: false, warnings: ["No server database configured."] };
  const nowIso = new Date().toISOString();
  const { answers, profile, sections, missingGaps, masterKnowledge } = compiled;

  // 1. Onboarding state (completed) so the app never re-asks on next login.
  await supabaseServer
    .from("knowledge")
    .upsert(
      {
        id: `system_onboarding_${ownerId}`,
        owner_id: ownerId,
        category: "system_onboarding_state",
        title: "Onboarding Progress & Answers",
        content: JSON.stringify({
          status: "completed",
          currentStep: 4,
          answers,
          startedAt: nowIso,
          updatedAt: nowIso,
          completedAt: nowIso,
          quick: { input, profile, missingGaps },
        }),
        sort: 999,
        is_master: false,
        updated_at: nowIso,
      } as never,
      { onConflict: "id" },
    )
    .then(({ error }) => {
      if (error) warnings.push("Could not save onboarding state.");
    });

  // 2. Structured business profile (feeds resolveUserBusinessVariables etc.).
  try {
    await saveUserBusinessProfileServer(ownerId, {
      user_name: profile.sender_name,
      user_role: input.identity === "team" ? "Team" : "Independent specialist",
      user_company: "",
      user_offer: profile.offer_category,
      user_mechanism: profile.core_outcome,
      user_lead_magnet: profile.preferred_hook,
      user_proof: profile.proof_link_or_fact,
      user_icp: `${profile.icp_targets.join(", ")}${
        profile.target_locations.length ? ` | ${profile.target_locations.join(", ")}` : ""
      }`,
      user_exclusions: "",
      user_tone: input.identity === "team" ? "we" : "I",
      user_custom_rules: "",
    });
  } catch {
    warnings.push("Could not save the structured business profile.");
  }

  // 3. Sender identity in settings (single canonical sign-off).
  const settingsOk = await saveSupabaseSettingsServer(ownerId, {
    sender_name: profile.sender_name,
    sender_company: "",
    sender_role: "",
    physical_address: "",
  }).catch(() => false);
  if (!settingsOk) warnings.push("Could not update the sender name setting.");

  // 4. Master knowledge: lean, results-only, no invented proof.
  try {
    const { data: masterRows } = await supabaseServer
      .from("knowledge")
      .select("id")
      .eq("owner_id", ownerId);
    const ids = ((masterRows ?? []) as { id?: string }[])
      .map((row) => String(row.id ?? ""))
      .filter(Boolean);
    const existing = ids.filter((id) => id === "master" || id === `master_${ownerId}`);
    if (existing.length > 0) {
      for (const id of existing) {
        await supabaseServer
          .from("knowledge")
          .update({ content: masterKnowledge, updated_at: nowIso } as never)
          .eq("id", id)
          .eq("owner_id", ownerId);
      }
    } else {
      await supabaseServer.from("knowledge").upsert(
        {
          id: `master_${ownerId}`,
          owner_id: ownerId,
          category: "master",
          title: "Master knowledge",
          content: masterKnowledge,
          sort: 0,
          is_master: true,
          updated_at: nowIso,
        } as never,
        { onConflict: "id" },
      );
    }
  } catch {
    warnings.push("Could not save Master knowledge.");
  }

  // 5. Structured KB mirror (history + /knowledge page).
  try {
    await supabaseServer.from("knowledge").upsert(
      {
        id: `system_kb_structured_${ownerId}`,
        owner_id: ownerId,
        category: "system_kb_structured",
        title: "Structured Knowledge Base & History",
        content: JSON.stringify({
          sections,
          missingGaps,
          versions: [],
          generatedAt: nowIso,
          updatedAt: nowIso,
        }),
        sort: 999,
        is_master: false,
        updated_at: nowIso,
      } as never,
      { onConflict: "id" },
    );
  } catch {
    warnings.push("Could not save the structured Knowledge Base.");
  }

  return { persisted: warnings.length === 0, warnings };
}
