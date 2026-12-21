import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import { verifyEmailsSmtp } from "@/lib/email-verification/smtpVerify";

export const maxDuration = 60;

/** Import gate: SMTP/MX verification for sheet prospects before adding. */
export async function POST(req: NextRequest) {
  try {
    await verifyRequest(req);
    const body = (await req.json()) as { emails?: string[] };
    const emails = Array.isArray(body.emails) ? body.emails.slice(0, 500) : [];
    const results = await verifyEmailsSmtp(emails);
    return NextResponse.json({ results });
  } catch (err) {
    return handleApiError(err);
  }
}
