/**
 * Latest-request guard for page reloads.
 *
 * Reloads race in real use: a slow first load (or a poll) can resolve after
 * a faster manual refresh and silently overwrite fresher state, and its
 * `finally` clears the loading flag for the request still in flight. Every
 * reload takes a token; only the newest token may write state.
 */
export interface LatestRequestGuard {
  /** Start a request; returns its token. Invalidates every older token. */
  begin: () => number;
  /** True only while `token` is still the newest request. */
  isCurrent: (token: number) => boolean;
  /** Invalidate whatever is in flight (unmount, account switch, clear). */
  invalidate: () => void;
}

export function createLatestRequestGuard(): LatestRequestGuard {
  let current = 0;
  return {
    begin: () => {
      current += 1;
      return current;
    },
    isCurrent: (token) => token === current,
    invalidate: () => {
      current += 1;
    },
  };
}
