/**
 * Route transition placeholder.
 *
 * A calm page skeleton, not a full-screen brand overlay: the shell stays
 * visible, so navigation never looks like the whole app reloaded.
 */
export default function Loading() {
  return (
    <main className="page" aria-busy="true" aria-label="Loading page">
      <div className="wk">
        <div className="wk-head">
          <div className="wk-head-main" style={{ maxWidth: 560 }}>
            <div className="skeleton" style={{ height: 10, width: 74 }} />
            <div className="skeleton" style={{ height: 26, width: "48%", marginTop: 12 }} />
            <div className="skeleton" style={{ height: 12, width: "82%", marginTop: 12 }} />
          </div>
        </div>

        <div className="card">
          <div className="skeleton" style={{ height: 12, width: 132 }} />
          <div className="stack" style={{ gap: 12, marginTop: 18 }}>
            {[0, 1, 2, 3, 4].map((row) => (
              <div className="skeleton" key={row} style={{ height: 28 }} />
            ))}
          </div>
        </div>
      </div>
    </main>
  );
}
