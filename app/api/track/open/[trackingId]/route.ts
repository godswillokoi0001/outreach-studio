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
 * 1x1 open-tracking pixel (path form: /api/track/open/<trackingId>).
 *
 * Sent inside the HTML part of every outreach email. Mail clients that load
 * remote images hit this route, which records the first real prospect open.
 *
 * The pixel always returns a 43-byte GIF. Nothing is written when the hit is
 * the sender's own authenticated browser session, comes from an app Referer/Origin,
 * matches any active hashed IP of the sender, hits a prefetch/scanner, or arrives
 * inside the 5-minute post-send grace window — while Gmail's GoogleImageProxy
 * opens after 5 minutes are recorded reliably.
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
