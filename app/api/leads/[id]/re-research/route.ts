import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import { supabaseServer } from "@/lib/supabase-server";
import { composeInitialServer } from "@/lib/compose";
import { runIndependentProspectResearch } from "@/lib/research";
import type { CampaignConfig, Lead, ReResearchResponse, Settings } from "@/lib/types";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Deep re-research on demand: re-inspects the live site (bypassing the stale
 * cache), persists the verified problems/fixes/proof, and redrafts the email
 * from those verified findings only.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const body = (await req.json().catch(() => ({}))) as {
      lead?: Lead;
      messageId?: string | null;
      campaign?: CampaignConfig | null;
      settings?: Settings | null;
      knowledge?: string;
    };

    if (!body.lead || typeof body.lead !== "object" || !body.lead.id) {
      return NextResponse.json({ error: "A lead record with an id is required." }, { status: 400 });
    }

    const user = await verifyRequest(req);
    const { id } = await ctx.params;
    const lead: Lead = { ...body.lead, id };

    // Force independent live research (Layer A multi-page + Layer B web search)
    // so a stale/shallow record on an existing lead is never recycled.
    const deep = await runIndependentProspectResearch(
      { ...lead, ownerId: lead.ownerId ?? user.ownerId },
      { ownerId: user.ownerId, forceFresh: true },
    );

    // Persist the refreshed research (proof included) on the owner's lead row.
    if (supabaseServer) {
      try {
        await supabaseServer
          .from("leads")
          .update({
            research: deep.research,
            research_at: new Date().toISOString(),
            research_ok: deep.research.research_status === "verified",
            status: deep.needsManualResearch ? "needs_manual_research" : undefined,
          } as never)
          .eq("id", id)
          .eq("owner_id", user.ownerId);
      } catch {
        /* a mirror table without research columns must not block the redraft */
      }
    }

    let subject: string | null = null;
    let bodyText: string | null = null;

    // Refuse-trash rule: no verified facts means no draft, never filler.
    if (!deep.needsManualResearch && body.messageId && body.campaign && body.settings) {
      try {
        const composed = await composeInitialServer(
          { ...lead, research: deep.research },
          deep.research,
          body.campaign,
          body.settings,
          body.knowledge ?? "",
          undefined,
          { ownerId: user.ownerId },
        );
        subject = composed.subject;
        bodyText = composed.body;

        if (supabaseServer) {
          await supabaseServer
            .from("messages")
            .update({
              subject: composed.subject.slice(0, 200),
              body: composed.body.slice(0, 12_000),
              angle: composed.angle ?? null,
              rationale: composed.rationale ?? null,
              updated_at: new Date().toISOString(),
            } as never)
            .eq("id", body.messageId)
            .eq("owner_id", user.ownerId);
        }
      } catch {
        // Research is still valid and persisted; the UI reports "not redrafted".
        subject = null;
        bodyText = null;
      }
    }

    const response: ReResearchResponse = {
      research: deep.research,
      issues: deep.issues,
      subject,
      body: bodyText,
      redrafted: Boolean(subject && bodyText),
      needs_manual_research: deep.needsManualResearch,
      manual_research_reason: deep.manualResearchReason,
      appreciation_hooks: deep.appreciationHooks,
      decision_maker: deep.decisionMaker,
    };
    return NextResponse.json(response);
  } catch (err) {
    return handleApiError(err);
  }
}
