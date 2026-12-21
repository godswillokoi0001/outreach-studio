/**
 * Planning for client write batches.
 *
 * The `/api/data` endpoint applies one table per request, but callers such as
 * prospect deletion legitimately span several tables (messages, replies,
 * lead events, then the lead). A batch therefore commits as a sequence of
 * same-table runs in the exact order the caller queued them — children queued
 * before their parent are still deleted first — chunked so one request never
 * carries an unbounded number of operations.
 */

export interface BatchOperation {
  type: "upsert" | "delete";
  table: string;
  id: string;
  values: Record<string, unknown>;
}

export interface BatchCommit {
  table: string;
  ops: { type: "upsert" | "delete"; id: string; values: Record<string, unknown> }[];
}

export const BATCH_COMMIT_CHUNK_SIZE = 100;

/** Group queued operations into ordered, same-table commit requests. */
export function planBatchCommits(
  operations: readonly BatchOperation[],
  chunkSize: number = BATCH_COMMIT_CHUNK_SIZE,
): BatchCommit[] {
  const size = Math.max(1, Math.floor(chunkSize) || BATCH_COMMIT_CHUNK_SIZE);
  const commits: BatchCommit[] = [];
  for (const op of operations) {
    const last = commits[commits.length - 1];
    if (last && last.table === op.table && last.ops.length < size) {
      last.ops.push({ type: op.type, id: op.id, values: op.values });
    } else {
      commits.push({
        table: op.table,
        ops: [{ type: op.type, id: op.id, values: op.values }],
      });
    }
  }
  return commits;
}

/**
 * A multi-request batch is not atomic: if a later commit fails, earlier ones
 * have already landed. Say so plainly instead of implying nothing happened,
 * so the caller can retry (deletes and upserts here are idempotent).
 */
export function batchFailureError(applied: number, total: number, cause: unknown): Error {
  const reason = cause instanceof Error ? cause.message : String(cause);
  if (applied <= 0) return cause instanceof Error ? cause : new Error(reason);
  return new Error(
    `Partly applied: ${applied} of ${total} changes were saved before this failed (${reason}). ` +
      "Nothing was rolled back; retrying is safe.",
  );
}
