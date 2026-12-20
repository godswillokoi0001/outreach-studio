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
      throw new Error(
        "Gmail cannot send because this Google connection was granted without send permission. Reconnect Gmail and Sheets from Settings → Integrations to re-grant the send scope.",
      );
    }

    if (res.status === 401 || /invalid_grant|invalid credentials|unauthenticated/i.test(rawErrMsg)) {
      throw new Error(
        "The Gmail connection expired or was revoked. Reconnect Gmail and Sheets from Settings \u2192 Integrations, then retry — nothing was sent.",
      );
    }
    throw new Error(rawErrMsg);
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
      action: "profile" | "send" | "list" | "get" | "findSentByRfc";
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

    if (body.action === "send") {
      if (!body.email) {
        return NextResponse.json({ error: "Email payload is required." }, { status: 400 });
      }
      const tracking = body.email.tracking;

      // 1. Self-Send Guard: prevent sending from X -> X
      let resolvedFrom = String(body.email.from ?? "").trim();
      if (!resolvedFrom) {
        try {
          const profile = await gmailFetch<{ emailAddress: string }>(token, "/profile");
          resolvedFrom = profile.emailAddress;
        } catch {
          /* ignore */
        }
      }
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
      let linkedMessageSubject: string | null = null;
      let linkedMessageBody: string | null = null;
      if (supabaseServer && (tracking?.leadId || tracking?.messageId)) {
        let leadRow: Partial<Lead> | null = null;
        let campRow: Partial<Campaign> | null = null;
        let msgKind = "initial";

        if (tracking.messageId) {
          const { data: msgData } = await supabaseServer
            .from("messages")
            .select("lead_id, campaign_id, kind, subject, body, to_email, gatekeeper_report, tracking_id, gatekeeper_status, gmail_id, sent_at, status")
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
              .select("*")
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
            .select("*")
            .eq("owner_id", user.ownerId)
            .eq("id", tracking.leadId)
            .maybeSingle();
          leadRow = (lData as Partial<Lead> | null) ?? null;
        }

        isColdTouch = msgKind !== "reply";
        const { data: supRows } = await supabaseServer
          .from("suppressions")
          .select("email")
          .eq("owner_id", user.ownerId);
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
          if (!["approved", "scheduled", "sending"].includes(linkedMessageStatus ?? "")) {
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
      let accountFooter = "";
      let accountSignature = "";
      let template = "executive_clean";
      let senderName = "";
      let senderRole = "";
      let senderCompany = "";
      try {
        const account = await getSupabaseSettingsServer(user.ownerId);
        accountFooter = account?.email_footer ?? "";
        accountSignature = account?.signature ?? "";
        template = normalizeEmailTemplate(account?.email_template);
        senderName = account?.sender_name ?? "";
        senderRole = account?.sender_role ?? "";
        senderCompany = account?.sender_company ?? "";
      } catch {
        accountFooter = "";
      }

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

      const raw = buildRawEmail({
        ...body.email,
        to: recipient,
        body: finalBody,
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
        if (isColdTouch && tracking?.messageId) {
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

      // Ensure tracking_id + sender_ip_hash remain persisted post-send.
      if (tracking?.messageId && supabaseServer) {
        try {
          await supabaseServer
            .from("messages")
            .update({
              sender_ip_hash: hashSenderIp(clientIpFromHeaders(req.headers)),
              ...(trackingId ? { tracking_id: trackingId } : {}),
            } as never)
            .eq("owner_id", user.ownerId)
            .eq("id", tracking.messageId);
        } catch {
          /* non-blocking */
        }
      }
      return NextResponse.json({
        ...sent,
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
