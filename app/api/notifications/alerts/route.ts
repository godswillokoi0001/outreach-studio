import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import {
  getAlertsReadState,
  loadUserAlerts,
  saveAlertsReadState,
} from "@/lib/notifications-server";
import { verifyRequest } from "@/lib/server-auth";

export const dynamic = "force-dynamic";
export const maxDuration = 20;

export async function GET(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const feed = await loadUserAlerts(user.ownerId);
    return NextResponse.json(feed, {
      headers: { "Cache-Control": "private, no-store, max-age=0" },
    });
  } catch (err) {
    return handleApiError(err, "/api/notifications/alerts");
  }
}

export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const body = (await req.json().catch(() => ({}))) as {
      action?: "mark_all_read" | "mark_read";
      alertId?: string;
    };

    const current = await getAlertsReadState(user.ownerId);
    if (body.action === "mark_read" && typeof body.alertId === "string" && body.alertId.trim()) {
      const next = await saveAlertsReadState(user.ownerId, {
        lastReadAt: current.lastReadAt,
        readIds: [...current.readIds, body.alertId.trim()],
      });
      return NextResponse.json({ ok: true, ...next });
    }

    const nowIso = new Date().toISOString();
    const next = await saveAlertsReadState(user.ownerId, {
      lastReadAt: nowIso,
      readIds: [],
    });
    return NextResponse.json({ ok: true, ...next });
  } catch (err) {
    return handleApiError(err, "/api/notifications/alerts");
  }
}
