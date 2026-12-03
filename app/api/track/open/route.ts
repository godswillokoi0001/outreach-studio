import { NextRequest, NextResponse } from "next/server";
import { findTrackedMessage, recordTrackedOpen } from "@/lib/open-tracking";
import {
  clientIpFromHeaders,
  decideOpen,
  hashSenderIp,
  openPixelBytes,
  OPEN_PIXEL_HEADERS,
} from "@/lib/tracking-guard";

/**
 * Legacy 1x1 open-tracking pixel (`/api/track/open?u=…&m=…`).
 *
 * Pixels already sitting in inboxes use this query form. It applies the exact
 * same guard as the path route and returns the same 43-byte GIF: nothing is
 * recorded inside the 45-second grace window, for the sender's own session, or
 * for a security scanner.
 */

function safeId(value: string | null): string | null {
  if (!value) return null;
  return /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : null;
}

export async function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;
  const ownerId = safeId(params.get("u"));
  const messageId = safeId(params.get("m"));
  const trackingId = safeId(params.get("t"));
  const userAgent = req.headers.get("user-agent");

  if ((ownerId && messageId) || trackingId) {
    try {
      const message = await findTrackedMessage({
        ownerId,
        messageId,
        trackingId: trackingId ?? messageId,
      });
      if (message) {
        const decision = decideOpen({
          cookieNames: req.cookies.getAll().map((cookie) => cookie.name),
          headers: req.headers,
          userAgent,
          sentAt: message.sent_at,
          senderIpHash: message.sender_ip_hash,
          requestIpHash: hashSenderIp(clientIpFromHeaders(req.headers)),
        });
        if (decision.record) await recordTrackedOpen(message, userAgent);
      }
    } catch (err) {
      console.warn("[track/open] could not record open", err instanceof Error ? err.message : err);
    }
  }

  return new NextResponse(openPixelBytes().buffer as ArrayBuffer, {
    status: 200,
    headers: OPEN_PIXEL_HEADERS,
  });
}
