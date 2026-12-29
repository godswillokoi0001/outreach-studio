import { NextRequest, NextResponse } from "next/server";
import { extractWorkspaceToken, handleApiError } from "@/lib/api-helpers";
import { fromB64url } from "@/lib/crypto";
import {
  checkSendingTierDeliverability,
  evaluateLeadSendEligibility,
  isSelfSendEmail,
  resolveUserSendingTier,
} from "@/lib/guardrails";
import { verifyRequest } from "@/lib/server-auth";
import {
  buildOpenPixelUrl,
  buildRawEmail,
  createRfcMessageId,
  encodeBase64Url,
  resolveProductionAppUrl,
  type RawEmailInput,
} from "@/lib/outreach-utils";
import { enforceSingleCanonicalSignOff } from "@/lib/outreach-rules";
import { receiptReasons, runProtocol, type ProtocolLead } from "@/lib/protocol/pipeline";
import { getSupabaseSettingsServer, supabaseServer } from "@/lib/supabase-server";
import { clientIpFromHeaders, hashSenderIp } from "@/lib/tracking-guard";
import { gateScheduledSend } from "@/lib/gatekeeper/inspect";
import { sendGateRefusal } from "@/lib/gatekeeper/approval-gate";
import { sanitizeRecipientEmail } from "@/lib/scheduled-repair";
import {
  verifyOrRecoverRealEmail,
  RECOVERY_NOT_FOUND_REASON,
  type VerifyLeadLike,
} from "@/lib/email-verification/verifyAndRecover";
import {
  classifySendFailure,
  getLeadBouncedEmails,
  mergeDiagnosisIntoGatekeeperReport,
  type SendFailureDiagnosis,
} from "@/lib/send-failure";
import {
  buildOutgoingEmailHtml,
  buildOutgoingEmailText,
  normalizeEmailTemplate,
} from "@/lib/email-template";
import type { Campaign, Lead } from "@/lib/types";
import {
  BLOCKED_AUTH_REASON,
  classifyGmailHttpFailure,
  classifyGmailThrownError,
  SEND_UNKNOWN_REASON,
} from "@/lib/send-safety";
import {
  assessSenderIdentity,
  fetchSendAsAliases,
  resolveSenderForSend,
  type SenderAssessment,
} from "@/lib/gmail-sender";

const GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users/me";

interface GmailPart {
  mimeType?: string;
  body?: { data?: string };
  parts?: GmailPart[];
}

interface GmailMessagePayload {
  id: string;
  threadId: string;
  snippet?: string;
  internalDate?: string;
  payload?: {
    mimeType?: string;
    headers?: { name: string; value: string }[];
    body?: { data?: string };
    parts?: GmailPart[];
  };
}

function isInsufficientScopeError(errMsg: string): boolean {
  return /insufficient authentication scopes/i.test(errMsg);
}

async function persistGmailSendFailure(input: {
  ownerId: string;
  messageId?: string;
  existingReport?: unknown;
  diagnosis: SendFailureDiagnosis;
}): Promise<void> {
  if (!supabaseServer || !input.messageId) return;
  const nowIso = new Date().toISOString();
  const patch: Record<string, unknown> = {
    status: "failed",
    scheduled_for: null,
    processing_started_at: null,
    error: input.diagnosis.failureReason,
    last_send_error: input.diagnosis.failureReason,
    gatekeeper_report: mergeDiagnosisIntoGatekeeperReport(input.existingReport, input.diagnosis),
    updated_at: nowIso,
  };
  try {
    const { error } = await supabaseServer
      .from("messages")
      .update(patch as never)
      .eq("owner_id", input.ownerId)
      .eq("id", input.messageId);
    if (error && /gatekeeper_report/.test(error.message)) {
      delete patch.gatekeeper_report;
      await supabaseServer
        .from("messages")
        .update(patch as never)
        .eq("owner_id", input.ownerId)
        .eq("id", input.messageId);
    }
  } catch {
    /* non-blocking */
  }
}

async function gmailFetch<T>(token: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${GMAIL_API}${path}`, {
    signal: AbortSignal.timeout(20_000),
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const rawErrMsg =
      json && typeof json === "object" && "error" in json
        ? String((json as { error?: { message?: string } }).error?.message ?? `Gmail API error (${res.status})`)
        : `Gmail request failed (${res.status}).`;

    // The app cannot force Google to re-grant scopes to an existing refresh
    // token, so the only recovery path for a scope-short token is to drop the
    // in-memory workspace token for this session and ask the user to
    // reconnect. The reconnect route (/api/google/connect -> /api/google/
    // callback -> exchangeCode) already requests `gmail.send`, so a fresh
    // consent round will give a correctly-scoped token.
    if (res.status === 403 && isInsufficientScopeError(rawErrMsg)) {
      const { clearWorkspaceToken } = await import("@/lib/workspace-token");
      try {
        clearWorkspaceToken();
      } catch {
        /* best-effort: the token cache is in-process only */
      }
      throw Object.assign(
        new Error(
          "Gmail cannot send because this Google connection was granted without send permission. Reconnect Gmail and Sheets from Settings → Integrations to re-grant the send scope.",
        ),
        { status: res.status, gmailDetail: rawErrMsg },
      );
    }

    if (res.status === 401 || /invalid_grant|invalid credentials|unauthenticated/i.test(rawErrMsg)) {
      throw Object.assign(
        new Error(
          "The Gmail connection expired or was revoked. Reconnect Gmail and Sheets from Settings \u2192 Integrations, then retry — nothing was sent.",
        ),
        { status: res.status, gmailDetail: rawErrMsg },
      );
    }
    throw Object.assign(new Error(rawErrMsg), { status: res.status, gmailDetail: rawErrMsg });
  }
  return json as T;
}

function decodeGmailBody(payload?: GmailPart): string {
  if (!payload) return "";
  if (payload.mimeType === "text/plain" && payload.body?.data) {
    return new TextDecoder().decode(fromB64url(payload.body.data));
  }
  for (const part of payload.parts ?? []) {
    const plain = decodeGmailBody(part);
    if (plain) return plain;
  }
  if (payload.body?.data) {
    return new TextDecoder()
      .decode(fromB64url(payload.body.data))
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
  return "";
}

function decodeMessage(msg: GmailMessagePayload) {
  const headers: Record<string, string> = {};
  for (const h of msg.payload?.headers ?? []) {
    headers[h.name.toLowerCase()] = h.value;
  }
  return {
    id: msg.id,
    threadId: msg.threadId,
    snippet: msg.snippet ?? "",
    internalDate: msg.internalDate ?? String(Date.now()),
    headers,
    body: decodeGmailBody(msg.payload),
  };
}

export async function POST(req: NextRequest) {
  try {
    const user = await verifyRequest(req);
    const token = extractWorkspaceToken(req);
    const body = (await req.json()) as {
      action: "profile" | "send" | "list" | "get" | "findSentByRfc" | "sendAs";
      email?: RawEmailInput & {
        threadId?: string | null;
        tracking?: { messageId?: string; leadId?: string | null; enabled?: boolean };
      };
      q?: string;
      maxResults?: number;
      id?: string;
      rfcMessageId?: string;
    };

    if (body.action === "profile") {
      const profile = await gmailFetch<{ emailAddress: string; messagesTotal?: number }>(token, "/profile");
      return NextResponse.json(profile);
    }

    if (body.action === "sendAs") {
      // Settings UI: which addresses Gmail will really send from on the
      // connected account, and how the saved sending address assesses.
      // A failed alias read returns aliases: null + an `unknown` assessment
      // rather than pretending the address is (or is not) verified.
      const profile = await gmailFetch<{ emailAddress: string }>(token, "/profile");
      const account = await getSupabaseSettingsServer(user.ownerId).catch(() => null);
      const { aliases, error: checkError } = await fetchSendAsAliases({ accessToken: token });
      const assessment = assessSenderIdentity({
        configured: account?.sender_email ?? "",
        connectedEmail: profile.emailAddress,
        aliases,
      });
      return NextResponse.json({
        connectedEmail: profile.emailAddress,
        aliases,
        assessment,
        ...(checkError ? { checkError } : {}),
      });
    }

    if (body.action === "send") {
      if (!body.email) {
        return NextResponse.json({ error: "Email payload is required." }, { status: 400 });
      }
      const tracking = body.email.tracking;

      // 0. Authoritative sender identity, checked before any claim or
      // dispatch. The From address comes from server-side Settings
      // (sender_email), never blindly from the client payload, and Gmail
      // only honours it when it is the connected account or a verified
      // "Send mail as" alias — otherwise Gmail silently sends as the
      // connected account. An unverified or unchecked sender is refused
      // here with nothing sent and the message row untouched (a config
      // error must not mark the email failed).
      const accountSettings = await getSupabaseSettingsServer(user.ownerId).catch(() => null);
      let connectedEmail = "";
      try {
        const profile = await gmailFetch<{ emailAddress: string }>(token, "/profile");
        connectedEmail = profile.emailAddress?.trim() ?? "";
      } catch {
        /* the send-as check below still runs and refuses if it cannot verify */
      }
      const clientFrom = String(body.email.from ?? "").trim();
      let senderAssessment: SenderAssessment;
      if (!accountSettings && supabaseServer && clientFrom && clientFrom.toLowerCase() !== connectedEmail.toLowerCase()) {
        // Settings could not be read but the client expects a non-default
        // sender: the authoritative address is unknowable, so refuse
        // rather than guess an identity.
        senderAssessment = {
          state: "unknown",
          ok: false,
          configured: clientFrom,
          connectedEmail,
          effectiveFrom: connectedEmail,
          message:
            `Sender not verified: Knowrevo could not read your saved sending address, so nothing was sent ` +
            `rather than risk it leaving from the wrong address. Try again in a moment; if it persists, ` +
            `check Settings → Sender identity and the Google connection in Settings → Integrations.`,
        };
      } else {
        senderAssessment = await resolveSenderForSend({
          // Without a server database (local dev) there is no authoritative
          // settings row; the client address is still verified against
          // Gmail's alias list before it may send.
          configured: accountSettings ? accountSettings.sender_email : supabaseServer ? "" : clientFrom,
          connectedEmail,
          accessToken: token,
        });
      }
      if (!senderAssessment.ok || !senderAssessment.effectiveFrom) {
        return NextResponse.json(
          { error: senderAssessment.message, code: "SENDER_NOT_VERIFIED", sender: senderAssessment },
          { status: 400 },
        );
      }
      const resolvedFrom = senderAssessment.effectiveFrom;

      // 1. Self-Send Guard: prevent sending from X -> X
      if (isSelfSendEmail(resolvedFrom, body.email.to)) {
        return NextResponse.json(
          {
            error: `Self-send blocked: sender (${resolvedFrom}) and recipient (${body.email.to}) are identical. Test deliverability using a separate external inbox.`,
          },
          { status: 400 },
        );
      }

      // 2. Hard Qualification, Kill-Switch & Suppression Firewall when linked to a campaign/lead
      let isColdTouch = true;
      let linkedKind: "initial" | "followup" | "reply" = "initial";
      let gateLead: Parameters<typeof gateScheduledSend>[0]["lead"] = null;
      let existingGatekeeperReport: unknown = null;
      let existingTrackingId: string | null = null;
      let resolvedRecipientInput = body.email.to;
      let linkedMessageGatekeeperStatus: string | null = null;
      let linkedMessageAlreadySent = false;
      let linkedMessageFound = false;
      let linkedMessageStatus: string | null = null;
      let linkedMessageRfcId: string | null = null;
      let linkedMessageSubject: string | null = null;
      let linkedMessageBody: string | null = null;
      if (supabaseServer && (tracking?.leadId || tracking?.messageId)) {
        let leadRow: Partial<Lead> | null = null;
        let campRow: Partial<Campaign> | null = null;
        let msgKind = "initial";

        if (tracking.messageId) {
          const { data: msgData } = await supabaseServer
            .from("messages")
            .select("lead_id, campaign_id, kind, subject, body, to_email, gatekeeper_report, tracking_id, gatekeeper_status, gmail_id, sent_at, status, rfc_message_id, processing_started_at")
            .eq("owner_id", user.ownerId)
            .eq("id", tracking.messageId)
            .maybeSingle();
          const msgObj = msgData as {
            lead_id?: string;
            campaign_id?: string;
            kind?: string;
            to_email?: string | null;
            gatekeeper_report?: unknown;
            tracking_id?: string | null;
            gatekeeper_status?: string | null;
            gmail_id?: string | null;
            sent_at?: string | null;
            status?: string | null;
            subject?: string | null;
            body?: string | null;
          } | null;
          linkedMessageFound = Boolean(msgObj);
          linkedMessageStatus = msgObj?.status ? String(msgObj.status) : null;
          linkedMessageRfcId = (msgObj as { rfc_message_id?: string | null } | null)?.rfc_message_id ?? null;
          linkedMessageSubject = msgObj?.subject ?? null;
          linkedMessageBody = msgObj?.body ?? null;
          if (msgObj?.kind) msgKind = msgObj.kind;
          if (msgKind === "followup" || msgKind === "reply") linkedKind = msgKind;
          existingGatekeeperReport = msgObj?.gatekeeper_report ?? null;
          existingTrackingId = msgObj?.tracking_id?.trim() || null;
          linkedMessageGatekeeperStatus = msgObj?.gatekeeper_status ? String(msgObj.gatekeeper_status) : null;
          linkedMessageAlreadySent = Boolean(
            msgObj?.gmail_id || msgObj?.sent_at || msgObj?.status === "sent",
          );
          if (msgObj?.to_email && !resolvedRecipientInput) resolvedRecipientInput = msgObj.to_email;
          const targetLeadId = tracking.leadId ?? msgObj?.lead_id;
          if (targetLeadId) {
            const { data: lData } = await supabaseServer
              .from("leads")
              .select("id, campaign_id, email, status, do_not_contact")
              .eq("owner_id", user.ownerId)
              .eq("id", targetLeadId)
              .maybeSingle();
            leadRow = (lData as Partial<Lead> | null) ?? null;
          }
          const campId = msgObj?.campaign_id ?? leadRow?.campaign_id;
          if (campId) {
            const { data: cData } = await supabaseServer
              .from("campaigns")
              .select("id, config, status")
              .eq("owner_id", user.ownerId)
              .eq("id", campId)
              .maybeSingle();
            campRow = (cData as Partial<Campaign> | null) ?? null;
          }
        } else if (tracking.leadId) {
          const { data: lData } = await supabaseServer
            .from("leads")
            .select("id, campaign_id, email, status, do_not_contact")
            .eq("owner_id", user.ownerId)
            .eq("id", tracking.leadId)
            .maybeSingle();
          leadRow = (lData as Partial<Lead> | null) ?? null;
        }

        isColdTouch = msgKind !== "reply";
        const { data: supRows } = await supabaseServer
          .from("suppressions")
          .select("email")
          .eq("owner_id", user.ownerId)
          .limit(2000);
        const supList = ((supRows ?? []) as { email: string }[]).map((r) => r.email);

        // Always-on pre-dispatch verification: replace invalid, guessed, or
        // bounced addresses seamlessly right before Gmail dispatch.
        if (leadRow && isColdTouch) {
          const bouncedList = getLeadBouncedEmails(leadRow);
          const verification = await verifyOrRecoverRealEmail({
            ownerId: user.ownerId,
            lead: leadRow as unknown as VerifyLeadLike,
            currentEmail: resolvedRecipientInput || leadRow.email || null,
            excludedEmails: bouncedList,
            timeoutMs: 8_000,
          }).catch(() => null);

          if (verification?.ok && verification.email) {
            resolvedRecipientInput = verification.email;
            leadRow = {
              ...leadRow,
              email: verification.email,
              email_norm: verification.email,
              email_verified: true,
              ...(leadRow.status === "bounced" ? { status: "approved", do_not_contact: false } : {}),
            };
          } else if (verification && !verification.ok) {
            const reason =
              verification.reason === RECOVERY_NOT_FOUND_REASON
                ? "No verified email found on website or online"
                : verification.reason ?? RECOVERY_NOT_FOUND_REASON;
            const diagnosis = classifySendFailure(reason, {
              email: resolvedRecipientInput || leadRow.email,
              bouncedEmails: bouncedList,
            });
            await persistGmailSendFailure({
              ownerId: user.ownerId,
              messageId: tracking?.messageId,
              existingReport: existingGatekeeperReport,
              diagnosis,
            });
            return NextResponse.json(
              { error: diagnosis.failureReason, code: "INVALID_EMAIL", diagnosis },
              { status: 400 },
            );
          }
        }

        gateLead = (leadRow ?? null) as Parameters<typeof gateScheduledSend>[0]["lead"];

        if (leadRow && isColdTouch) {
          const gate = evaluateLeadSendEligibility({
            lead: leadRow,
            campaign: campRow,
            senderEmail: resolvedFrom,
            suppressedEmails: supList,
          });
          if (!gate.eligible) {
            const diagnosis = classifySendFailure(
              gate.reason || "Prospect failed qualification or deliverability gate.",
              { email: resolvedRecipientInput || leadRow.email },
            );
            await persistGmailSendFailure({
              ownerId: user.ownerId,
              messageId: tracking?.messageId,
              existingReport: existingGatekeeperReport,
              diagnosis,
            });
            return NextResponse.json(
              { error: gate.reason || "Prospect failed qualification or deliverability gate.", code: gate.code, diagnosis },
              { status: 400 },
            );
          }
        }
      }

      // 2b. Server-side idempotency + Gatekeeper firewall. A sent email is never
      // sent twice, and a held/blocked email cannot bypass the Gatekeeper from
      // any frontend route that reaches this single dispatch endpoint.
      if (!tracking?.messageId && !body.email.threadId) {
        // Cold outreach must be a stored, approved, Gatekeeper-passed email.
        // An unlinked payload can never bypass approval/Gatekeeper; replies
        // are the only unlinked sends and they must be in an existing thread.
        return NextResponse.json(
          {
            error: "This send is not linked to an approved email, so it was blocked. Approve the email in Email Review first.",
            code: "UNLINKED_SEND_BLOCKED",
          },
          { status: 400 },
        );
      }
      if (tracking?.messageId) {
        if (!linkedMessageFound) {
          return NextResponse.json(
            { error: "The linked email no longer exists, so nothing was sent.", code: "MESSAGE_NOT_FOUND" },
            { status: 404 },
          );
        }
        if (linkedKind !== "reply") {
          if (!["approved", "scheduled", "sending", "blocked_auth"].includes(linkedMessageStatus ?? "")) {
            return NextResponse.json(
              {
                error: `This email is ${String(linkedMessageStatus ?? "not approved").replace(/_/g, " ")}, so it cannot be sent. Approve it first.`,
                code: "NOT_APPROVED",
              },
              { status: 400 },
            );
          }
          if (
            String(body.email.subject ?? "") !== String(linkedMessageSubject ?? "") ||
            String(body.email.body ?? "") !== String(linkedMessageBody ?? "")
          ) {
            return NextResponse.json(
              {
                error: "The copy being sent differs from the approved copy. Save it and re-run the Gatekeeper before sending.",
                code: "COPY_CHANGED_SINCE_APPROVAL",
              },
              { status: 400 },
            );
          }
        }
        if (linkedMessageAlreadySent) {
          return NextResponse.json(
            {
              error: "This email was already sent; duplicate sending is blocked.",
              code: "ALREADY_SENT",
            },
            { status: 409 },
          );
        }
        if (linkedKind !== "reply") {
          const gateRefusal = sendGateRefusal({
            gatekeeperStatus: linkedMessageGatekeeperStatus,
            subject: body.email.subject,
            body: body.email.body,
            recipientEmail: body.email.to ?? null,
          });
          if (gateRefusal) {
            return NextResponse.json(
              {
                error: gateRefusal,
                code: linkedMessageGatekeeperStatus === "blocked" ? "GATEKEEPER_BLOCKED" : "GATEKEEPER_HELD",
              },
              { status: 400 },
            );
          }
        }
      }

      // 3. Sending-Tier Deliverability Enforcement
      const sendingTier = resolveUserSendingTier(resolvedFrom);
      const delivCheck = checkSendingTierDeliverability({
        tier: sendingTier,
        subject: body.email.subject,
        body: body.email.body,
        isColdTouch1: isColdTouch,
      });

      const enforcePlainText =
        Boolean(body.email.plainTextOnly) || (delivCheck.preferPlainText && isColdTouch);

      // Always embed the open-tracking pixel on initial and follow-up emails using
      // the production origin (never localhost) and a UUID tracking_id saved BEFORE send.
      const publicOrigin = resolveProductionAppUrl(req.nextUrl.origin);
      const shouldTrackOpen = tracking?.enabled !== false && linkedKind !== "reply" && Boolean(tracking?.messageId);
      const trackingId = shouldTrackOpen ? existingTrackingId || crypto.randomUUID() : null;
      if (shouldTrackOpen && trackingId && tracking?.messageId && supabaseServer) {
        try {
          await supabaseServer
            .from("messages")
            .update({
              tracking_id: trackingId,
              sender_ip_hash: hashSenderIp(clientIpFromHeaders(req.headers)),
            } as never)
            .eq("owner_id", user.ownerId)
            .eq("id", tracking.messageId);
        } catch {
          /* non-blocking */
        }
      }
      const pixelUrl =
        shouldTrackOpen && trackingId && tracking?.messageId
          ? buildOpenPixelUrl(publicOrigin, {
              ownerId: user.ownerId,
              messageId: tracking.messageId,
              trackingId,
              leadId: tracking.leadId ?? null,
            })
          : null;
      // 4. Account footer: the one footer saved in Settings is appended here, on
      // the server, so every email that leaves the app carries it — initial,
      // follow-up and reply alike — no matter which page triggered the send.
      // Reuse the settings row already loaded for the sender-identity gate.
      const accountFooter = accountSettings?.email_footer ?? "";
      const accountSignature = accountSettings?.signature ?? "";
      const template = normalizeEmailTemplate(accountSettings?.email_template);
      const senderName = accountSettings?.sender_name ?? "";
      const senderRole = accountSettings?.sender_role ?? "";
      const senderCompany = accountSettings?.sender_company ?? "";

      // The last exit point before Gmail: Stage 4 always canonicalises the copy,
      // and a tracked cold email runs the full protocol on exactly what sends.
      let finalBody = enforceSingleCanonicalSignOff(body.email.body, senderName || "", {
        company: senderCompany,
        role: senderRole,
      });
      if (gateLead && linkedKind !== "reply") {
        const protocol = runProtocol({
          message: {
            id: tracking?.messageId ?? "manual-send",
            subject: body.email.subject ?? "",
            body: finalBody,
            kind: linkedKind,
            status: "approved",
          },
          lead: gateLead as unknown as ProtocolLead,
          senderName,
          senderCompany,
          senderRole,
          intent: "send",
        });
        if (!protocol.passed) {
          const reason = receiptReasons(protocol)[0] ?? "This email needs a fix before it can be sent.";
          if (tracking?.messageId && supabaseServer) {
            try {
              await supabaseServer
                .from("messages")
                .update({
                  gatekeeper_status: "held",
                  gatekeeper_report: protocol,
                  last_send_error: reason,
                } as never)
                .eq("owner_id", user.ownerId)
                .eq("id", tracking.messageId);
            } catch {
              /* the hold is reported to the user regardless */
            }
          }
          return NextResponse.json(
            { error: `Held by the outreach protocol before sending: ${reason}`, code: "PROTOCOL_HELD", protocol },
            { status: 400 },
          );
        }
        finalBody = protocol.body || finalBody;
      }

      const templateInput = {
        body: finalBody,
        // Free-form signature text is treated as footer copy, then rendered as
        // clean text links (never an icon or an SVG) by the template renderer.
        footer: [accountFooter, accountSignature].filter(Boolean).join("\n\n"),
        includeOptOutFooter: linkedKind !== "reply" && accountSettings?.include_opt_out_footer === true,
        template,
        appUrl: publicOrigin,
        senderName,
        senderRole,
        senderCompany,
      };

      // Phase 4: an old `gatekeeper_status = 'passed'` is never trusted. Layer 1
      // runs fresh here, on the exact copy about to leave, so a polluted greeting,
      // parroted copy, jargon or a broken link can never reach Gmail.
      if (tracking?.messageId && gateLead && linkedKind !== "reply") {
        const gate = gateScheduledSend({
          message: {
            id: tracking.messageId,
            lead_id: gateLead.id ?? tracking.leadId ?? "",
            subject: body.email.subject ?? "",
            body: body.email.body ?? "",
            kind: linkedKind,
            status: "approved",
          },
          lead: gateLead,
          senderName,
          senderCompany,
          allowCallAsk: false,
        });
        if (!gate.allowed) {
          return NextResponse.json(
            {
              error: `Held by the Gatekeeper before sending: ${gate.reason ?? "this email needs a fix"}`,
              code: "GATEKEEPER_HELD",
              report: gate.report,
            },
            { status: 400 },
          );
        }
      }

      // A stored address can carry angle brackets, a newline or a trailing
      // period from a spreadsheet import. Gmail rejects that as a 400, so the
      // one dispatch route trims it before building the message.
      const recipient = sanitizeRecipientEmail(resolvedRecipientInput);
      if (!recipient) {
        const diagnosis = classifySendFailure("The recipient email address is missing or not valid.", {
          email: resolvedRecipientInput,
        });
        if (isColdTouch) {
          await persistGmailSendFailure({
            ownerId: user.ownerId,
            messageId: tracking?.messageId,
            existingReport: existingGatekeeperReport,
            diagnosis,
          });
        }
        return NextResponse.json(
          { error: diagnosis.failureReason, diagnosis },
          { status: 400 },
        );
      }

      // Deterministic RFC Message-ID: the stored one if present, else
      // derived from the message id — identical across retries so an
      // ambiguous outcome can be reconciled via rfc822msgid search.
      const rfcMessageId =
        tracking?.messageId && linkedKind !== "reply"
          ? linkedMessageRfcId?.trim() || createRfcMessageId(tracking.messageId, resolvedFrom)
          : body.email.rfcMessageId;

      // Atomic claim before dispatch. The browser may already have marked
      // the row `sending` (without a processing lease); the first server
      // claim stamps processing_started_at and wins. A concurrent send
      // (double-click, second tab, cron) matches zero rows and gets 409 —
      // it can never dispatch a duplicate. Gatekeeper-passed is re-asserted
      // in the claim itself.
      let claimed = false;
      if (tracking?.messageId && linkedKind !== "reply") {
        if (!supabaseServer) {
          return NextResponse.json(
            { error: "Server database unavailable; nothing was sent.", code: "DB_UNAVAILABLE" },
            { status: 503 },
          );
        }
        const claimPatch = {
          status: "sending",
          processing_started_at: new Date().toISOString(),
          rfc_message_id: rfcMessageId,
          ...(trackingId ? { tracking_id: trackingId } : {}),
          updated_at: new Date().toISOString(),
        };
        const claimBase = () =>
          supabaseServer!
            .from("messages")
            .update(claimPatch as never)
            .eq("owner_id", user.ownerId)
            .eq("id", tracking.messageId!)
            .eq("gatekeeper_status", "passed")
            .is("gmail_id", null);
        const { data: claimRows, error: claimError } = await claimBase()
          .in("status", ["approved", "scheduled", "blocked_auth"])
          .select("id");
        if (claimError) throw new Error(claimError.message);
        claimed = Array.isArray(claimRows) && claimRows.length > 0;
        if (!claimed && linkedMessageStatus === "sending") {
          const { data: leaseRows, error: leaseError } = await claimBase()
            .eq("status", "sending")
            .is("processing_started_at", null)
            .select("id");
          if (leaseError) throw new Error(leaseError.message);
          claimed = Array.isArray(leaseRows) && leaseRows.length > 0;
        }
        if (!claimed) {
          return NextResponse.json(
            {
              error:
                "This email is already being sent or has changed state, so this send was blocked to prevent a duplicate.",
              code: "ALREADY_SENDING",
            },
            { status: 409 },
          );
        }
      }

      const releaseClaim = async (nextStatus: string, errorText: string) => {
        if (!claimed || !tracking?.messageId || !supabaseServer) return;
        await supabaseServer
          .from("messages")
          .update({
            status: nextStatus,
            processing_started_at: null,
            last_send_error: errorText,
            error: errorText,
            updated_at: new Date().toISOString(),
          } as never)
          .eq("owner_id", user.ownerId)
          .eq("id", tracking.messageId)
          .eq("status", "sending");
      };

      const raw = buildRawEmail({
        ...body.email,
        // Verified server-side sender identity wins over the client payload.
        from: resolvedFrom,
        fromName: senderName || senderCompany || body.email.fromName || resolvedFrom,
        to: recipient,
        body: finalBody,
        rfcMessageId: rfcMessageId ?? body.email.rfcMessageId,
        htmlBody: buildOutgoingEmailHtml(templateInput),
        plainBody: buildOutgoingEmailText(templateInput),
        openPixelUrl: pixelUrl,
        plainTextOnly: enforcePlainText,
      });
      let sent: { id: string; threadId: string };
      try {
        sent = await gmailFetch<{ id: string; threadId: string }>(token, "/messages/send", {
          method: "POST",
          body: JSON.stringify({
            raw: encodeBase64Url(raw),
            ...(body.email.threadId ? { threadId: body.email.threadId } : {}),
          }),
        });
      } catch (err) {
        const status = (err as { status?: number })?.status;
        const detail = (err as { gmailDetail?: string })?.gmailDetail ?? (err instanceof Error ? err.message : String(err));
        const cls =
          typeof status === "number" ? classifyGmailHttpFailure(status, detail) : classifyGmailThrownError(err);
        if (cls.parkForReconnect) {
          await releaseClaim("blocked_auth", BLOCKED_AUTH_REASON);
        } else if (cls.needsReconciliation) {
          // Timeout/network drop: Gmail may have accepted it. Park as
          // send_unknown — never release for an automatic duplicate retry.
          await releaseClaim("send_unknown", SEND_UNKNOWN_REASON);
          return NextResponse.json(
            { error: SEND_UNKNOWN_REASON, code: "SEND_UNKNOWN", rfcMessageId },
            { status: 502 },
          );
        } else if (cls.retryable) {
          await releaseClaim(
            linkedMessageStatus === "scheduled" ? "scheduled" : "approved",
            detail,
          );
        } else if (isColdTouch && tracking?.messageId) {
          const diagnosis = classifySendFailure(err, { email: recipient });
          await persistGmailSendFailure({
            ownerId: user.ownerId,
            messageId: tracking.messageId,
            existingReport: existingGatekeeperReport,
            diagnosis,
          });
        }
        throw err;
      }

      if (!sent?.id) {
        await releaseClaim("send_unknown", SEND_UNKNOWN_REASON);
        return NextResponse.json(
          { error: SEND_UNKNOWN_REASON, code: "SEND_UNKNOWN", rfcMessageId },
          { status: 502 },
        );
      }

      // Persist the confirmed send server-side (the browser also records
      // it, but a closed tab must not leave a sent email looking unsent).
      // If this fails, park as send_unknown WITH the Gmail id and still
      // report the Gmail id — never invite a duplicate requeue.
      let persistWarning: string | null = null;
      if (tracking?.messageId && supabaseServer) {
        const nowIso = new Date().toISOString();
        const { data: sentRows, error: sentError } = await supabaseServer
          .from("messages")
          .update({
            status: "sent",
            gmail_id: sent.id,
            thread_id: sent.threadId || body.email.threadId || null,
            rfc_message_id: rfcMessageId,
            sent_at: nowIso,
            processing_started_at: null,
            last_send_error: null,
            error: null,
            sender_ip_hash: hashSenderIp(clientIpFromHeaders(req.headers)),
            ...(trackingId ? { tracking_id: trackingId } : {}),
            updated_at: nowIso,
          } as never)
          .eq("owner_id", user.ownerId)
          .eq("id", tracking.messageId)
          .select("id");
        if (sentError || !Array.isArray(sentRows) || sentRows.length === 0) {
          persistWarning = `Gmail sent the email (id ${sent.id}) but saving that fact failed; the row is parked for reconciliation and must not be resent.`;
          await supabaseServer
            .from("messages")
            .update({
              status: "send_unknown",
              gmail_id: sent.id,
              thread_id: sent.threadId || body.email.threadId || null,
              rfc_message_id: rfcMessageId,
              processing_started_at: null,
              last_send_error: persistWarning,
              updated_at: nowIso,
            } as never)
            .eq("owner_id", user.ownerId)
            .eq("id", tracking.messageId);
        }
      }
      return NextResponse.json({
        ...sent,
        // The address Gmail actually sent from (verified above).
        from: resolvedFrom,
        senderState: senderAssessment.state,
        rfcMessageId,
        ...(persistWarning ? { persistWarning, code: "SEND_PERSIST_WARNING" } : {}),
        sendingTier,
        plainTextOnly: enforcePlainText,
        deliverabilityWarnings: delivCheck.warnings,
      });
    }

    if (body.action === "findSentByRfc") {
      const rfc = body.rfcMessageId?.replace(/[<>]/g, "").trim();
      if (!rfc) return NextResponse.json({ found: null });
      const res = await gmailFetch<{ messages?: { id: string; threadId: string }[] }>(
        token,
        `/messages?q=${encodeURIComponent(`rfc822msgid:${rfc}`)}&maxResults=1`,
      );
      const hit = res.messages?.[0] ?? null;
      return NextResponse.json({ found: hit });
    }

    if (body.action === "list") {
      const q = body.q ?? "in:inbox newer_than:21d";
      const maxResults = Math.max(1, Math.min(40, Number(body.maxResults) || 20));
      const res = await gmailFetch<{ messages?: { id: string; threadId: string }[] }>(
        token,
        `/messages?q=${encodeURIComponent(q)}&maxResults=${maxResults}`,
      );
      return NextResponse.json({ messages: res.messages ?? [] });
    }

    if (body.action === "get") {
      if (!body.id) {
        return NextResponse.json({ error: "Message id is required." }, { status: 400 });
      }
      const msg = await gmailFetch<GmailMessagePayload>(
        token,
        `/messages/${encodeURIComponent(body.id)}?format=full`,
      );
      return NextResponse.json(decodeMessage(msg));
    }

    return NextResponse.json({ error: "Unknown gmail action." }, { status: 400 });
  } catch (err) {
    return handleApiError(err);
  }
}
