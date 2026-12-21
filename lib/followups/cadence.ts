/**
 * Follow-up cadence validation shared by the settings UI and tests.
 * Cadence values are "days after the first email", so each step must be a
 * whole number of days, within range, and strictly later than the step
 * before it — step 2 can never be due before step 1.
 */
export function validateCadenceDays(
  cadenceDays: number[],
  maxFollowUps: number,
): string | null {
  if (!Number.isInteger(maxFollowUps) || maxFollowUps < 1 || maxFollowUps > 5) {
    return "Choose between 1 and 5 follow-ups per email.";
  }
  const active = cadenceDays.slice(0, maxFollowUps);
  if (active.length < maxFollowUps) {
    return "Set a timing for every follow-up step.";
  }
  for (let i = 0; i < active.length; i += 1) {
    const days = active[i];
    if (!Number.isInteger(days) || days < 1 || days > 30) {
      return `Step ${i + 1} must be a whole number of days between 1 and 30.`;
    }
    if (i > 0 && days <= active[i - 1]) {
      return `Step ${i + 1} must be later than step ${i}: timings are days after the first email, so each step needs a bigger number.`;
    }
  }
  return null;
}

/** "Finished" means every step sent; in-progress sequences do not count. */
export function countFinishedFollowUps(
  completed: ReadonlyArray<{ completedAll: boolean }>,
): number {
  return completed.filter((row) => row.completedAll).length;
}
