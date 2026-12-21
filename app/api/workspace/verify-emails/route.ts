import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { verifyRequest } from "@/lib/server-auth";
import {
  VERIFY_CONCURRENCY,
  VERIFY_DEADLINE_MS,
  VERIFY_PER_EMAIL_TIMEOUT_MS,
  verifyEmailsSmtpDetailed,
} from "@/lib/email-verification/smtpVerify";

export const maxDuration = 60;

/**
 * Import gate: SMTP/MX verification for sheet prospects before adding.
 * Bounded so the function is never killed mid-chunk: concurrency 10,
 * ~4s per mailbox, and a ~50s overall deadline (under maxDuration 60)
 * after which unfinished addresses return as unverifiable/timeout
 * partial results with `partial: true` instead of hanging.
 */
export async function POST(req: NextRequest) {
  try {
    await verifyRequest(req);
    const body = (await req.json()) as { emails?: string[] };
    const emails = Array.isArray(body.emails) ? body.emails.slice(0, 500) : [];
    const detailed = await verifyEmailsSmtpDetailed(emails, {
      concurrency: VERIFY_CONCURRENCY,
      timeoutMs: VERIFY_PER_EMAIL_TIMEOUT_MS,
      deadlineMs: VERIFY_DEADLINE_MS,
    });
    return NextResponse.json({
      results: detailed.results,
      partial: detailed.partial,
      timedOutCount: detailed.timedOutCount,
      elapsedMs: detailed.elapsedMs,
      deadlineMs: detailed.deadlineMs,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
