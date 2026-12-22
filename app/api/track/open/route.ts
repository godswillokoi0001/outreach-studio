import { NextRequest, NextResponse } from "next/server";
import {
  findTrackedMessage,
  loadActiveOwnerFingerprints,
  loadActiveSenderIpHashes,
  recordTrackedOpen,
} from "@/lib/open-tracking";
import { resolveOwnerIdFromCookies } from "@/lib/server-auth";
import {
  clientIpFromHeaders,
  decideOpen,
  hashSenderIp,
  hashUserAgent,
  hasSenderSessionCookie,
  isMailImageProxyUserAgent,
  openPixelBytes,
  OPEN_PIXEL_HEADERS,
} from "@/lib/tracking-guard";

/**
 * Legacy 1x1 open-tracking pixel (`/api/track/open?u=…&m=…`).
 *
 * Pixels already sitting in inboxes use this query form. It applies the exact
 * same guard as the path route and returns the same 43-byte GIF: nothing is
 * recorded inside the 5-minute grace window, for the sender's own session,
 * app Referer/Origin, active sender IP, or a security scanner.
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
        const cookies = req.cookies.getAll();
        const cookieNames = cookies.map((cookie) => cookie.name);
        const requestIpHash = hashSenderIp(clientIpFromHeaders(req.headers));
        const cookieOwnerId = hasSenderSessionCookie(cookieNames)
          ? await resolveOwnerIdFromCookies(cookies)
          : null;
        const senderIpHashes =
          !isMailImageProxyUserAgent(userAgent) && requestIpHash
            ? await loadActiveSenderIpHashes(message.owner_id)
            : [];
        const ownerFingerprints =
          !isMailImageProxyUserAgent(userAgent) && requestIpHash
            ? await loadActiveOwnerFingerprints(message.owner_id)
            : [];
        const decision = decideOpen({
          cookieNames,
          cookieOwnerId,
          ownerId: message.owner_id,
          headers: req.headers,
          userAgent,
          sentAt: message.sent_at,
          senderIpHash: message.sender_ip_hash,
          senderIpHashes,
          ownerFingerprints,
          requestIpHash,
          requestUaHash: hashUserAgent(userAgent),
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
