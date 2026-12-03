import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import {
  applyRewriteItemAction,
  enqueueRewriteItems,
  scheduleStudioRewrites,
} from "@/lib/email-rewrite-server";
import { verifyRequest } from "@/lib/server-auth";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const body = (await req.json().catch(() => ({}))) as {
      action?:
        | "accept"
        | "accept_all_passed"
        | "approve"
        | "approve_all"
        | "edit"
        | "enqueue"
        | "schedule"
        | "reject"
        | "regenerate"
        | "restore_version"
        | "hold"
        | "remove"
        | "dismiss";
      messageId?: string;
      messageIds?: unknown;
      /** sha256 of copy that apply-fix already verified (Schedule after a fix). */
      trustedHashes?: unknown;
      subject?: string;
      body?: string;
      instruction?: string;
      versionId?: string;
      reason?: string;
      autoDeleteUnfixable?: boolean;
    };

    const allowed = new Set([
      "accept",
      "accept_all_passed",
      "approve",
      "approve_all",
      "edit",
      "enqueue",
      "schedule",
      "reject",
      "regenerate",
      "restore_version",
      "hold",
      "remove",
      "dismiss",
    ]);
    if (!body.action || !allowed.has(body.action)) {
      return NextResponse.json({ error: "Invalid rewrite action." }, { status: 400 });
    }

    const messageIds = Array.isArray(body.messageIds)
      ? body.messageIds.map((id) => String(id ?? "").trim()).filter(Boolean)
      : undefined;
    if (body.action === "approve_all" && (!messageIds || messageIds.length === 0)) {
      return NextResponse.json(
        { error: "Select at least one rewritten email to approve.", code: "protocol_unscoped" },
        { status: 400 },
      );
    }

    // One Studio entry point for "load these emails" (no rewrite yet) and
    // "save + Gatekeeper + schedule them". Both reject an empty id list.
    if (body.action === "enqueue" || body.action === "schedule") {
      if (!messageIds || messageIds.length === 0) {
        return NextResponse.json(
          {
            error:
              body.action === "enqueue"
                ? "Select at least one email to load into the Studio."
                : "Select at least one rewritten email to schedule.",
            code: "protocol_unscoped",
          },
          { status: 400 },
        );
      }
      const rawHashes =
        body.trustedHashes && typeof body.trustedHashes === "object"
          ? (body.trustedHashes as Record<string, unknown>)
          : {};
      const trustedHashes: Record<string, string> = {};
      for (const [id, hash] of Object.entries(rawHashes)) {
        if (typeof hash === "string" && hash.trim()) trustedHashes[id] = hash.trim();
      }
      const result =
        body.action === "enqueue"
          ? await enqueueRewriteItems({ ownerId: user.ownerId, messageIds })
          : await scheduleStudioRewrites({ ownerId: user.ownerId, messageIds, trustedHashes });
      return NextResponse.json(result, {
        headers: { "Cache-Control": "private, no-store, max-age=0" },
      });
    }

    const res = await applyRewriteItemAction({
      ownerId: user.ownerId,
      action: body.action,
      messageId: body.messageId,
      messageIds,
      subject: body.subject,
      body: body.body,
      instruction: body.instruction,
      versionId: body.versionId,
      reason: typeof body.reason === "string" ? body.reason.slice(0, 500) : undefined,
      autoDeleteUnfixable: body.autoDeleteUnfixable === true,
    });

    return NextResponse.json(res, {
      headers: { "Cache-Control": "private, no-store, max-age=0" },
    });
  } catch (err) {
    return handleApiError(err);
  }
}
