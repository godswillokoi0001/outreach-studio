/**
 * Content hash used to prove that the copy the Gatekeeper verified is byte-for-byte
 * the copy that is being scheduled. It is what lets a repaired email go straight
 * to `scheduled` without a second, subjective LLM roll that could contradict the
 * fix that just passed.
 */

import { createHash } from "node:crypto";

export function contentHash(subject: string | null | undefined, body: string | null | undefined): string {
  return createHash("sha256")
    .update(`${String(subject ?? "").trim()}\n${String(body ?? "").trim()}`, "utf8")
    .digest("hex");
}
