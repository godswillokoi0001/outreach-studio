export interface ImportReport {
  created: number;
  duplicates: number;
  skipped: number;
  held: number;
  rejected: { row: number; email: string | null; state: string; reason: string }[];
}

/**
 * One honest sentence for an import result, shared by Sheets, the
 * verification tool and campaign creation. `created` includes the held
 * needs-contact rows, so verified is created − held — never report the
 * held rows as verified.
 */
export function formatImportReport(result: ImportReport, opts?: { rejectedDetail?: number }): string {
  const verified = Math.max(0, result.created - result.held);
  const parts = [
    `Added ${result.created} prospect${result.created === 1 ? "" : "s"} (${verified} verified, ${result.held} held as needs-contact)`,
    `${result.duplicates} duplicate${result.duplicates === 1 ? "" : "s"} skipped`,
  ];
  if (result.skipped > 0) {
    parts.push(`${result.skipped} empty row${result.skipped === 1 ? "" : "s"} skipped`);
  }
  let text = `${parts.join(", ")}.`;
  if (result.rejected.length > 0) {
    const detail = opts?.rejectedDetail ?? 8;
    const shown = result.rejected
      .slice(0, detail)
      .map((r) => `row ${r.row} ${r.email ?? "no email"} — ${r.state}: ${r.reason}`)
      .join("; ");
    text += ` ${result.rejected.length} row${result.rejected.length === 1 ? "" : "s"} not added (email verification): ${shown}${result.rejected.length > detail ? "; …" : ""}`;
  }
  return text;
}
