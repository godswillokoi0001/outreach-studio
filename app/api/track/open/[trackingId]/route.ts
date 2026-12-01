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
 * 1x1 open-tracking pixel (path form: /api/track/open/<trackingId>).
 *
 * Sent inside the HTML part of every outreach email. Mail clients that load
 * remote images hit this route, which records the first real prospect open.
 *
 * The pixel always returns a 43-byte GIF. Nothing is written when the hit is
 * the sender's own authenticated browser, a prefetch/scanner, a same-IP render
 * or anything inside the 60-second post-send grace window — which is exactly
 * where the sender's Sent-folder render and instant image proxies land.
 */

function safeId(value: string | null): string | null {
  if (!value) return null;
  return /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : null;
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ trackingId: string }> | { trackingId: string } },
) {
  const resolved = await Promise.resolve(context?.params);
  const trackingId = safeId(resolved?.trackingId ?? null);
  const userAgent = req.headers.get("user-agent");

  if (trackingId) {
    try {
      const message = await findTrackedMessage({ trackingId });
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
