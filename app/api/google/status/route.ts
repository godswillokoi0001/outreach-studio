import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import { TOKEN_COOKIE, openRecord, oauthConfigured, type RefreshRecord } from "@/lib/google-oauth";
import { deleteGoogleConnection } from "@/lib/scheduler-server";

export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const configured = oauthConfigured();
    const record = configured ? await openRecord<RefreshRecord>(req.cookies.get(TOKEN_COOKIE)?.value) : null;
    const connected = Boolean(record && record.uid === user.id);
    return NextResponse.json({
      configured,
      connected,
      email: connected ? record!.email : null,
    });
  } catch (err) {
    return handleApiError(err);
  }
}

/** Disconnect: forget the refresh token for this browser. */
export async function DELETE(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    try {
      await deleteGoogleConnection(user.ownerId);
    } catch (err) {
      console.warn("[google/status] could not remove the scheduled-send connection:", err);
    }
    const res = NextResponse.json({ ok: true });
    res.cookies.set({ name: TOKEN_COOKIE, value: "", path: "/", maxAge: 0 });
    return res;
  } catch (err) {
    return handleApiError(err);
  }
}
