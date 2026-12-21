"use client";

import { useMemo, useRef, useState } from "react";
import { Badge, Banner, Card, Empty, Field } from "@/components/ui";
import { authedPost, errorMessage } from "@/lib/client";
import { importSheetRows } from "@/lib/store";
import { useToast } from "@/components/Feedback";
import { formatImportReport } from "@/lib/import-report";
import type { Campaign } from "@/lib/types";
import {
  VERIFY_CHUNK_SIZE,
  chunkEmails,
  countByState,
  countUnverifiableMx,
  formatVerifyError,
  importRowsFor,
  importableResults,
  parsePastedEmails,
  resultsToCsv,
  smtpAppearsBlocked,
  verifiedCsv,
  type VerificationResultRow,
  type VerificationState,
} from "@/lib/email-verification/tool";

const STATE_LABEL: Record<VerificationState, string> = {
  verified: "Verified",
  risky: "Risky",
  unverifiable: "Unverifiable",
  invalid: "Invalid",
};

const STATE_TONE: Record<VerificationState, string> = {
  verified: "ok",
  risky: "warn",
  unverifiable: "warn",
  invalid: "bad",
};

function downloadCsv(filename: string, content: string) {
  const blob = new Blob([content], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * Email Verification tool: paste (or upload CSV/TXT) -> SMTP/MX verification
 * in chunks with progress -> honest states -> download verified CSV or
 * import verified addresses into a campaign through the same import gate.
 */
export function EmailVerificationTool({
  uid,
  campaigns,
  onImported,
}: {
  uid: string;
  campaigns: Campaign[];
  onImported?: () => void | Promise<void>;
}) {
  const [text, setText] = useState("");
  const [results, setResults] = useState<VerificationResultRow[]>([]);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [filter, setFilter] = useState<VerificationState | "all">("all");
  const [includeRisky, setIncludeRisky] = useState(false);
  const [includeUnverifiableMx, setIncludeUnverifiableMx] = useState(false);
  const [campaignId, setCampaignId] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const toast = useToast();

  const parsed = useMemo(() => parsePastedEmails(text), [text]);
  const counts = useMemo(() => countByState(results), [results]);
  const visible = filter === "all" ? results : results.filter((r) => r.state === filter);
  const importable = importableResults(results, includeRisky, includeUnverifiableMx);
  const unverifiableMx = countUnverifiableMx(results);
  const blocked = smtpAppearsBlocked(results);

  // Editing the list invalidates earlier results: importing from a stale
  // result set would add addresses the user no longer sees.
  const changeText = (next: string) => {
    setText(next);
    setResults([]);
    setFilter("all");
    setNotice(null);
    setError(null);
  };

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      const content = await file.text();
      changeText(text ? `${text}\n${content}` : content);
    } catch (err) {
      const message = errorMessage(err);
      setError(`Could not read that file: ${message}`);
      toast.error("Could not read that file", message);
    }
  };

  const verify = async () => {
    if (parsed.length === 0) return;
    setBusy("verify");
    setError(null);
    setNotice(null);
    setResults([]);
    setProgress({ done: 0, total: parsed.length });
    const collected: VerificationResultRow[] = [];
    const chunkErrors: string[] = [];
    let timedOut = 0;
    let attempted = 0;
    try {
      // Small chunks (20) so no single request can blow the server time
      // limit; a failed chunk no longer loses the whole run — remaining
      // chunks still verify and the server error detail is surfaced.
      for (const chunk of chunkEmails(parsed, VERIFY_CHUNK_SIZE)) {
        try {
          const res = await authedPost<{
            results: VerificationResultRow[];
            partial?: boolean;
            timedOutCount?: number;
          }>("/api/workspace/verify-emails", { emails: chunk });
          collected.push(...res.results);
          if (res.partial) timedOut += res.timedOutCount ?? 0;
          setResults([...collected]);
        } catch (err) {
          chunkErrors.push(formatVerifyError(err));
        }
        attempted += chunk.length;
        setProgress({ done: attempted, total: parsed.length });
      }
      const c = countByState(collected);
      if (collected.length > 0) {
        setNotice(
          `Checked ${collected.length} addresses: ${c.verified} verified, ${c.risky} risky, ${c.unverifiable} unverifiable, ${c.invalid} invalid.` +
            (timedOut > 0
              ? ` ${timedOut} hit the verification deadline and are marked unverifiable — re-run those to retry.`
              : "") +
            " No email was sent.",
        );
      }
      if (chunkErrors.length > 0) {
        const message = `${chunkErrors.length} verification ${chunkErrors.length === 1 ? "batch" : "batches"} failed (${collected.length} of ${parsed.length} checked). Server error: ${chunkErrors[0]}`;
        setError(message);
        toast.error("Some addresses could not be checked", message);
      }
    } catch (err) {
      const message = errorMessage(err);
      setError(message);
      toast.error("Verification failed", message);
    } finally {
      setBusy(null);
      setProgress(null);
    }
  };

  const importVerified = async () => {
    if (!campaignId || importable.length === 0 || busy !== null) return;
    // Snapshot everything the import uses, so edits during the import
    // cannot change what gets added halfway through.
    const snapshot = {
      campaignId,
      rows: importRowsFor(results, includeRisky, includeUnverifiableMx),
      limit: importable.length,
      includeUnverifiableMx,
    };
    setBusy("import");
    setError(null);
    setNotice(null);
    try {
      const result = await importSheetRows(uid, {
        spreadsheetId: "email-verification-tool",
        tab: "verified",
        rows: snapshot.rows,
        campaignId: snapshot.campaignId,
        limit: snapshot.limit,
        includeUnverifiableMx: snapshot.includeUnverifiableMx,
      });
      setNotice(formatImportReport(result, { rejectedDetail: 5 }));
      toast.success("Import finished", `${result.created} added, ${result.duplicates} duplicates skipped.`);
      await onImported?.();
    } catch (err) {
      const message = errorMessage(err);
      setError(message);
      toast.error("Import failed", message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card
      title="Email verification"
      sub="Check addresses before they enter a campaign: syntax, MX records and an SMTP mailbox handshake. No email is sent."
    >
      <div className="stack" style={{ gap: 14 }}>
        {error && <Banner tone="bad">{error}</Banner>}
        {notice && <Banner tone="ok">{notice}</Banner>}
        {blocked && (
          <Banner tone="warn">
            <strong>SMTP verification appears blocked on the server.</strong> Addresses with working
            MX records came back unverifiable — that does not mean they are bad. Nothing here was
            marked verified without proof. You can import the MX-present addresses as
            needs-contact below; research must confirm each address before it can be qualified,
            drafted or sent to.
          </Banner>
        )}

        <Field
          label="Email addresses"
          hint="Paste one per line, or a whole CSV. Duplicates are removed. Up to 2,000 at a time."
        >
          <textarea
            className="input"
            rows={6}
            placeholder={"info@examplechurch.org\npastor@examplechurch.org"}
            value={text}
            disabled={busy !== null}
            onChange={(e) => changeText(e.target.value)}
            style={{ width: "100%", resize: "vertical", fontFamily: "inherit" }}
          />
        </Field>

        <div className="row" style={{ alignItems: "center", flexWrap: "wrap", gap: 10 }}>
          <button
            className="btn btn-primary"
            type="button"
            disabled={parsed.length === 0 || busy !== null}
            onClick={() => void verify()}
          >
            {busy === "verify"
              ? `Verifying… ${progress?.done ?? 0} of ${progress?.total ?? parsed.length}`
              : `Verify ${parsed.length || ""} ${parsed.length === 1 ? "address" : "addresses"}`.trim()}
          </button>
          <button className="btn" type="button" disabled={busy !== null} onClick={() => fileRef.current?.click()}>
            Upload CSV/TXT
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".csv,.txt,text/csv,text/plain"
            style={{ display: "none" }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              void onFile(file);
            }}
          />
          {parsed.length > 0 && (
            <span className="tiny muted">{parsed.length} unique addresses ready</span>
          )}
        </div>

        {progress && (
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={progress.total}
            aria-valuenow={progress.done}
            style={{ height: 6, borderRadius: 999, background: "var(--line-soft)", overflow: "hidden" }}
          >
            <div
              style={{
                height: "100%",
                width: `${progress.total ? Math.round((progress.done / progress.total) * 100) : 0}%`,
                background: "var(--accent, #0f766e)",
                transition: "width .3s ease",
              }}
            />
          </div>
        )}

        {results.length > 0 && (
          <>
            <div className="row" style={{ flexWrap: "wrap", gap: 8 }} aria-label="Filter results">
              {(["all", "verified", "risky", "unverifiable", "invalid"] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  className={`btn btn-sm${filter === s ? " btn-primary" : ""}`}
                  disabled={busy !== null}
                  onClick={() => setFilter(s)}
                >
                  {s === "all" ? `All (${results.length})` : `${STATE_LABEL[s]} (${counts[s]})`}
                </button>
              ))}
              <span style={{ flex: 1 }} />
              <button
                className="btn btn-sm"
                type="button"
                disabled={counts.verified === 0}
                onClick={() => downloadCsv("verified-emails.csv", verifiedCsv(results))}
              >
                Download verified CSV ({counts.verified})
              </button>
              <button
                className="btn btn-sm"
                type="button"
                onClick={() => downloadCsv("email-verification-results.csv", resultsToCsv(results))}
              >
                Download all results
              </button>
            </div>

            {visible.length === 0 ? (
              <Empty title="No addresses in this state" />
            ) : (
              <div style={{ overflowX: "auto" }}>
                <table className="table" style={{ width: "100%", fontSize: 13.5 }}>
                  <thead>
                    <tr>
                      <th style={{ textAlign: "left" }}>Email</th>
                      <th style={{ textAlign: "left" }}>State</th>
                      <th style={{ textAlign: "left" }}>Reason</th>
                      <th style={{ textAlign: "left" }}>MX</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visible.slice(0, 500).map((r) => (
                      <tr key={r.email}>
                        <td>{r.email}</td>
                        <td>
                          <Badge tone={STATE_TONE[r.state]}>{STATE_LABEL[r.state]}</Badge>
                        </td>
                        <td className="muted">{r.reason}</td>
                        <td className="muted">{(r.mxRecords ?? [])[0] ?? "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {visible.length > 500 && (
                  <p className="tiny muted">Showing first 500 — download the CSV for the full list.</p>
                )}
              </div>
            )}

            <div
              className="row"
              style={{ alignItems: "flex-end", flexWrap: "wrap", gap: 12, borderTop: "1px solid var(--line-soft)", paddingTop: 14 }}
            >
              <Field label="Import to campaign">
                <select
                  className="select"
                  style={{ width: 320, maxWidth: "100%" }}
                  value={campaignId}
                  disabled={busy !== null || campaigns.length === 0}
                  onChange={(e) => setCampaignId(e.target.value)}
                >
                  <option value="">{campaigns.length === 0 ? "No campaigns yet" : "Select a campaign…"}</option>
                  {campaigns.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </Field>
              <label className="row" style={{ gap: 8, alignItems: "center", paddingBottom: 10, fontSize: 13.5 }}>
                <input
                  type="checkbox"
                  checked={includeRisky}
                  disabled={busy !== null || counts.risky === 0}
                  onChange={(e) => setIncludeRisky(e.target.checked)}
                />
                Also import risky as needs-contact ({counts.risky})
              </label>
              <label className="row" style={{ gap: 8, alignItems: "center", paddingBottom: 10, fontSize: 13.5 }}>
                <input
                  type="checkbox"
                  checked={includeUnverifiableMx}
                  disabled={busy !== null || unverifiableMx === 0}
                  onChange={(e) => setIncludeUnverifiableMx(e.target.checked)}
                />
                Import unverifiable (MX present) as Needs contact ({unverifiableMx})
              </label>
              <button
                className="btn btn-primary"
                type="button"
                disabled={!campaignId || importable.length === 0 || busy !== null}
                onClick={() => void importVerified()}
                style={{ marginBottom: 2 }}
              >
                {busy === "import" ? "Importing…" : `Import ${importable.length} to campaign`}
              </button>
            </div>
            <p className="tiny muted" style={{ margin: 0 }}>
              Import re-verifies through the same gate as sheet import: verified addresses join the
              research queue; risky and (only if ticked) unverifiable MX-present addresses are held
              as needs-contact — never qualified, drafted or sent to until verified. Invalid/no-MX
              addresses are never added.
            </p>
          </>
        )}
      </div>
    </Card>
  );
}
