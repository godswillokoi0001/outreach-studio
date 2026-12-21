"use client";

import { useRef, useState } from "react";
import { ShieldCheck } from "lucide-react";
import { authedPost, errorMessage } from "@/lib/client";
import { confirmDialog, useToast } from "@/components/Feedback";
import { invalidateDataCache } from "@/lib/db-client";

interface ChunkResult {
  processed: number;
  verified: number;
  recovered: number;
  risky: number;
  unverifiable: number;
  invalid: number;
  skipped: number;
  remaining: number;
}

/**
 * Bulk Verify contacts with progress + cancel. Loops bounded server chunks
 * (SMTP/MX + deep hunt), saves as it goes, and reports honest counts.
 * Stops after checking the initial needs-contact total once, so
 * unverifiable leads are not re-checked in an endless loop.
 */
export function BulkVerifyContacts({
  needsContact,
  campaignId,
  leadIds,
  disabled,
  onDone,
  compact,
}: {
  needsContact: number;
  campaignId?: string | null;
  leadIds?: string[];
  disabled?: boolean;
  onDone?: () => void | Promise<void>;
  compact?: boolean;
}) {
  const toast = useToast();
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number; verified: number } | null>(null);
  const stopRef = useRef(false);

  const run = async () => {
    if (running || needsContact <= 0) return;
    const proceed = await confirmDialog({
      title: needsContact === 1 ? "Verify this contact?" : `Verify ${needsContact} contacts?`,
      message:
        "Each prospect gets an SMTP/MX mailbox check, then a deep hunt for a published address on their own website. Verified contacts unlock Qualify and Write. Anything that cannot be confirmed stays Needs contact with the reason recorded — nothing is deleted or sent.",
      confirmLabel: "Verify contacts",
      tone: "info",
    });
    if (!proceed) return;
    stopRef.current = false;
    setRunning(true);
    const total = needsContact;
    let done = 0;
    let verified = 0;
    let recovered = 0;
    let invalid = 0;
    let unverifiable = 0;
    let risky = 0;
    setProgress({ done: 0, total, verified: 0 });
    try {
      while (!stopRef.current && done < total) {
        const chunk = await authedPost<ChunkResult>(
          "/api/leads/verify-contacts",
          { campaignId: campaignId ?? undefined, leadIds, limit: 5 },
          { timeoutMs: 90_000 },
        );
        if (chunk.processed === 0) break;
        done += chunk.processed;
        verified += chunk.verified;
        recovered += chunk.recovered;
        invalid += chunk.invalid;
        unverifiable += chunk.unverifiable;
        risky += chunk.risky;
        setProgress({ done: Math.min(done, total), total, verified: verified + recovered });
        invalidateDataCache();
      }
      const unlocked = verified + recovered;
      const summary = `${unlocked} verified${recovered ? ` (${recovered} recovered)` : ""} · ${unverifiable} unverifiable · ${risky} risky · ${invalid} invalid`;
      if (done === 0 && total > 0 && !stopRef.current) {
        toast.error(
          "Verification checked nobody",
          `${total} contacts are waiting but the server returned an empty batch. Nothing was verified — please retry; if it repeats, this is a bug, not a result.`,
        );
      } else if (stopRef.current) {
        toast.info("Verification stopped", `${done} of ${total} checked. ${summary}. Progress is saved.`);
      } else if (unlocked > 0) {
        toast.success("Contacts verified — Qualify is unlocked", summary);
      } else {
        toast.info("Verification finished — none could be confirmed", summary);
      }
    } catch (err) {
      toast.error("Contact verification stopped", `${errorMessage(err)} Progress so far is saved; run again to continue.`);
    } finally {
      setRunning(false);
      setProgress(null);
      await onDone?.();
    }
  };

  if (needsContact <= 0 && !running) return null;

  return (
    <span className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "center" }}>
      <button
        type="button"
        className={`btn ${compact ? "btn-sm" : ""} btn-primary`}
        disabled={disabled || running}
        onClick={() => void run()}
        title="SMTP/MX check plus deep hunt for a published address; verified contacts unlock Qualify and Write"
      >
        <ShieldCheck size={14} aria-hidden="true" />
        {running && progress
          ? `Verifying ${progress.done} of ${progress.total} · ${progress.verified} verified…`
          : needsContact === 1 ? "Verify contact" : `Verify contacts (${needsContact})`}
      </button>
      {running && (
        <button
          type="button"
          className="btn btn-sm btn-ghost"
          onClick={() => {
            stopRef.current = true;
          }}
        >
          Stop after this batch
        </button>
      )}
      {running && progress && (
        <span className="progress-track" role="progressbar" aria-label="Contact verification progress" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.done} data-determinate="true" style={{ width: 160 }}>
          <span style={{ width: `${progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0}%`, animation: "none", transform: "none" }} />
        </span>
      )}
    </span>
  );
}
