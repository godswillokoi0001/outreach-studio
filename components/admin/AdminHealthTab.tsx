"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Database,
  Download,
  HardDrive,
  MemoryStick,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { BrandLoader } from "@/components/BrandLoader";
import { Badge, Banner, Card } from "@/components/ui";
import { ResponsiveDataList } from "@/components/ui/ResponsiveDataList";
import type { AdminRole, PlatformAlert } from "@/lib/platform/types";
import { adminFetch } from "./admin-client";

interface HealthOverviewPayload {
  health: {
    errorRatePct: number;
    avgLatencyMs: number;
    failedJobsCount: number;
    providerStatus: {
      provider: string;
      label: string;
      enabled: boolean;
      hasKey: boolean;
      requests: number;
      errors: number;
      avgLatencyMs: number;
      status: "healthy" | "degraded" | "unconfigured";
    }[];
    alerts: PlatformAlert[];
  };
}

interface DbHealthPayload {
  generatedAt: string;
  database: {
    name: string;
    sizeMb: number;
    freeQuotaMb: number;
    diskCeilingMb: number;
    usedPctOfQuota: number;
    usedPctOfDisk: number;
    warning: boolean;
  } | null;
  bufferCache: { hitRatioPct: number } | null;
  connections: { active: number; idle: number; max: number } | null;
  tables: { tableName: string; estimatedRows: number; totalMb: number; indexMb: number }[];
  searchCache: { totalRows: number; expiredRows: number; payloadMb: number } | null;
  server: {
    rssMb: number;
    heapUsedMb: number;
    heapTotalMb: number;
    uptimeSeconds: number;
    nodeVersion: string;
  };
  vm: { configured: boolean; ramPct: number | null; swapPct: number | null; cpuPct: number | null; note: string };
  migrationRequired: boolean;
  egress?: {
    totalBytes: number;
    totalCalls: number;
    warnings: number;
    thresholdBytes: number;
    endpoints: {
      endpoint: string;
      calls: number;
      totalBytes: number;
      maxBytes: number;
      warnings: number;
      lastAt: string;
    }[];
  };
  note?: string;
}

function kb(bytes: number): string {
  if (bytes >= 1048576) return `${Math.round((bytes / 1048576) * 100) / 100} MB`;
  if (bytes >= 1024) return `${Math.round((bytes / 1024) * 10) / 10} KB`;
  return `${bytes} B`;
}

function pctTone(value: number): "bad" | "warn" | "ok" | undefined {
  if (value >= 90) return "bad";
  if (value >= 80) return "warn";
  return "ok";
}

export function AdminHealthTab({ role }: { role: AdminRole }) {
  const [data, setData] = useState<HealthOverviewPayload["health"] | null>(null);
  const [db, setDb] = useState<DbHealthPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [dbLoading, setDbLoading] = useState(true);
  const [pruning, setPruning] = useState(false);
  const [pruneResult, setPruneResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [backingUp, setBackingUp] = useState(false);

  const loadHealth = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await adminFetch<HealthOverviewPayload>("/api/admin/overview?range=24h");
      setData(res.health);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load system health.");
    } finally {
      setLoading(false);
    }
  }, []);

  const loadDbHealth = useCallback(async () => {
    setDbLoading(true);
    try {
      const res = await adminFetch<DbHealthPayload>("/api/admin/db-health");
      setDb(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load database health.");
    } finally {
      setDbLoading(false);
    }
  }, []);

  useEffect(() => {
    const t = window.setTimeout(() => {
      void loadHealth();
      void loadDbHealth();
    }, 0);
    return () => window.clearTimeout(t);
  }, [loadDbHealth, loadHealth, role]);

  const prune = async () => {
    setPruning(true);
    setPruneResult(null);
    try {
      const res = await adminFetch<{ deletedCacheRows: number; deletedLogRows: number }>(
        "/api/admin/db-health",
        { method: "POST", body: { action: "prune" } },
      );
      setPruneResult(
        `Removed ${res.deletedCacheRows} expired cache row(s) and ${res.deletedLogRows} old log row(s).`,
      );
      await loadDbHealth();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Cleanup failed.");
    } finally {
      setPruning(false);
    }
  };

  const downloadBackup = async () => {
    setBackingUp(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/backup", { credentials: "same-origin", cache: "no-store" });
      if (!res.ok) throw new Error(`Backup failed (HTTP ${res.status}).`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `outreach-studio-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Backup failed.");
    } finally {
      setBackingUp(false);
    }
  };

  if (loading && !data && dbLoading && !db) return <BrandLoader />;

  const dbCard = db?.database;
  const dbPct = dbCard?.usedPctOfQuota ?? 0;

  return (
    <div className="stack" style={{ gap: 16 }}>
      {error && <Banner tone="bad">{error}</Banner>}
      {pruneResult && <Banner tone="ok">{pruneResult}</Banner>}

      <div className="grid grid-3" style={{ gap: 12 }}>
        <div className="stat">
          <div className="stat-label">API Error Rate (24h)</div>
          <div className="stat-value">{data?.errorRatePct ?? 0}%</div>
          <div className="stat-note">Failed AI requests relative to total traffic</div>
        </div>
        <div className="stat">
          <div className="stat-label">Avg AI Latency</div>
          <div className="stat-value">{data?.avgLatencyMs ?? 0}ms</div>
          <div className="stat-note">Mean model round-trip time</div>
        </div>
        <div className="stat">
          <div className="stat-label">Recent Failed Requests</div>
          <div className="stat-value">{data?.failedJobsCount ?? 0}</div>
          <div className="stat-note">Provider / timeout / fallback events</div>
        </div>
      </div>

      <Card
        title="Database & Cache Telemetry"
        sub="Live Postgres storage, buffer-cache hit ratio, connections and app-server memory."
        actions={
          <div className="row" style={{ gap: 8 }}>
            <button type="button" className="btn btn-sm" onClick={() => void loadDbHealth()} disabled={dbLoading}>
              <RefreshCw size={12} /> Refresh
            </button>
            <button type="button" className="btn btn-sm btn-danger" onClick={() => void prune()} disabled={pruning}>
              <Trash2 size={12} /> {pruning ? "Pruning…" : "Prune expired cache & old logs"}
            </button>
          </div>
        }
      >
        {db?.migrationRequired && <Banner tone="warn">{db.note}</Banner>}
        {db?.note && !db.migrationRequired && <Banner tone="muted">{db.note}</Banner>}

        <div className="grid grid-3" style={{ gap: 12, marginBottom: 14 }}>
          <div className="stat">
            <div className="stat-label">
              <Database size={12} /> Database storage
            </div>
            <div className="stat-value">{dbCard ? `${dbCard.sizeMb} MB` : "—"}</div>
            <div className="stat-note">
              {dbCard
                ? `${dbCard.usedPctOfQuota}% of 500 MB free quota · ${dbCard.usedPctOfDisk}% of 2 GB disk ceiling`
                : "Awaiting telemetry"}
            </div>
            {dbCard && (
              <Badge tone={pctTone(dbPct)}>{dbCard.warning ? "Above 80% — prune soon" : "Healthy"}</Badge>
            )}
          </div>
          <div className="stat">
            <div className="stat-label">
              <Activity size={12} /> Buffer cache hit ratio
            </div>
            <div className="stat-value">{db?.bufferCache ? `${db.bufferCache.hitRatioPct}%` : "—"}</div>
            <div className="stat-note">pg_stat_database blks_hit ratio (higher is better)</div>
          </div>
          <div className="stat">
            <div className="stat-label">
              <HardDrive size={12} /> Active DB connections
            </div>
            <div className="stat-value">
              {db?.connections ? `${db.connections.active} / ${db.connections.max}` : "—"}
            </div>
            <div className="stat-note">
              {db?.connections ? `${db.connections.idle} idle · max_connections ${db.connections.max}` : "—"}
            </div>
          </div>
        </div>

        <div className="grid grid-2" style={{ gap: 12, marginBottom: 14 }}>
          <div className="stat">
            <div className="stat-label">
              <MemoryStick size={12} /> App server memory
            </div>
            <div className="stat-value">{db ? `${db.server.heapUsedMb} MB` : "—"}</div>
            <div className="stat-note">
              {db
                ? `Heap ${db.server.heapUsedMb}/${db.server.heapTotalMb} MB · RSS ${db.server.rssMb} MB · uptime ${Math.round(db.server.uptimeSeconds / 60)}m`
                : "—"}
            </div>
          </div>
          <div className="stat">
            <div className="stat-label">Search & site cache</div>
            <div className="stat-value">{db?.searchCache ? `${db.searchCache.totalRows} rows` : "—"}</div>
            <div className="stat-note">
              {db?.searchCache
                ? `${db.searchCache.expiredRows} expired · ${db.searchCache.payloadMb} MB payload`
                : "—"}
            </div>
          </div>
        </div>

        <div className="grid grid-3" style={{ gap: 12 }}>
          <div className="stat">
            <div className="stat-label">Host VM RAM</div>
            <div className="stat-value">{db?.vm.ramPct != null ? `${db.vm.ramPct}%` : "—"}</div>
            <div className="stat-note">Supabase host memory utilisation</div>
          </div>
          <div className="stat">
            <div className="stat-label">Host Swap</div>
            <div className="stat-value">{db?.vm.swapPct != null ? `${db.vm.swapPct}%` : "—"}</div>
            <div className="stat-note">Swap usage on the database host</div>
          </div>
          <div className="stat">
            <div className="stat-label">Host CPU</div>
            <div className="stat-value">{db?.vm.cpuPct != null ? `${db.vm.cpuPct}%` : "—"}</div>
            <div className="stat-note">Live CPU utilisation</div>
          </div>
        </div>

        {!db?.vm.configured && (
          <p className="tiny muted" style={{ marginTop: 10, lineHeight: 1.6 }}>
            {db?.vm.note}{" "}
            <a
              className="link"
              href="https://supabase.com/dashboard/project/_/observability/database"
              target="_blank"
              rel="noreferrer"
            >
              Open Supabase Observability → Database Health
            </a>
            . Postgres buffer-cache and app-server memory above are live and need no extra credentials.
          </p>
        )}

        <div style={{ marginTop: 14 }}>
          <ResponsiveDataList
            rows={db?.tables ?? []}
            getKey={(t) => t.tableName}
            ariaLabel="Largest database tables"
            empty={
              <p className="tiny muted" style={{ margin: 0 }}>
                {db?.migrationRequired
                  ? "Apply the DB health migration to list table sizes."
                  : "No tables reported yet."}
              </p>
            }
            columns={[
              { key: "table", header: "Largest table", primary: true, render: (t) => t.tableName },
              {
                key: "total",
                header: "Data + indexes",
                align: "right",
                side: true,
                meta: true,
                width: "150px",
                render: (t) => `${t.totalMb} MB`,
              },
              {
                key: "rows",
                header: "Estimated rows",
                align: "right",
                meta: true,
                width: "150px",
                render: (t) => t.estimatedRows.toLocaleString(),
              },
              {
                key: "indexes",
                header: "Indexes",
                align: "right",
                meta: true,
                width: "110px",
                render: (t) => `${t.indexMb} MB`,
              },
            ]}
          />
        </div>
      </Card>

      <Card
        title="Egress watch"
        sub="Every read this server has served since it started, with anything over 100 KB flagged."
        actions={
          <div className="row" style={{ gap: 8 }}>
            <button type="button" className="btn btn-sm" onClick={() => void loadDbHealth()} disabled={dbLoading}>
              <RefreshCw size={12} /> Refresh
            </button>
            <button type="button" className="btn btn-sm" onClick={() => void downloadBackup()} disabled={backingUp}>
              <Download size={12} /> {backingUp ? "Building backup…" : "Download JSON backup"}
            </button>
          </div>
        }
      >
        <div className="grid grid-3" style={{ gap: 12, marginBottom: 14 }}>
          <div className="stat">
            <div className="stat-label">Rows sent</div>
            <div className="stat-value">{kb(db?.egress?.totalBytes ?? 0)}</div>
            <div className="stat-note">{(db?.egress?.totalCalls ?? 0).toLocaleString()} reads this process</div>
          </div>
          <div className="stat">
            <div className="stat-label">Oversized reads</div>
            <div className="stat-value">{db?.egress?.warnings ?? 0}</div>
            <div className="stat-note">Above {kb(db?.egress?.thresholdBytes ?? 102400)} — investigate if this grows</div>
          </div>
          <div className="stat">
            <div className="stat-label">Portable backup</div>
            <div className="stat-value">JSON</div>
            <div className="stat-note">leads, campaigns, knowledge, messages & settings</div>
          </div>
        </div>
        <ResponsiveDataList
          rows={db?.egress?.endpoints ?? []}
          getKey={(e) => e.endpoint}
          ariaLabel="Heaviest database endpoints"
          empty={
            <p className="tiny muted" style={{ margin: 0 }}>
              No reads recorded yet. Hydrate a screen and refresh.
            </p>
          }
          columns={[
            { key: "endpoint", header: "Endpoint", primary: true, render: (e) => e.endpoint },
            {
              key: "total",
              header: "Total",
              align: "right",
              side: true,
              meta: true,
              width: "110px",
              render: (e) => kb(e.totalBytes),
            },
            {
              key: "calls",
              header: "Reads",
              align: "right",
              meta: true,
              width: "90px",
              render: (e) => e.calls.toLocaleString(),
            },
            {
              key: "max",
              header: "Largest",
              align: "right",
              meta: true,
              width: "110px",
              render: (e) => kb(e.maxBytes),
            },
            {
              key: "warnings",
              header: "Warnings",
              align: "right",
              meta: true,
              width: "100px",
              render: (e) => (e.warnings > 0 ? <Badge tone="warn">{e.warnings}</Badge> : "0"),
            },
          ]}
        />
      </Card>

      <Card
        title="Provider Health Status"
        sub="Live connectivity and recent failure rate across configured platform AI providers."
        actions={
          <button type="button" className="btn btn-sm" onClick={() => void loadHealth()} disabled={loading}>
            <RefreshCw size={12} /> Refresh
          </button>
        }
      >
        <ResponsiveDataList
          rows={data?.providerStatus ?? []}
          getKey={(p) => p.provider}
          ariaLabel="Provider health"
          empty={<p className="tiny muted">No providers reported yet.</p>}
          columns={[
            { key: "provider", header: "Provider", primary: true, render: (p) => p.label },
            {
              key: "latency",
              header: "Avg Latency",
              align: "right",
              side: true,
              meta: true,
              width: "120px",
              render: (p) => `${p.avgLatencyMs}ms`,
            },
            {
              key: "status",
              header: "Status",
              meta: true,
              width: "120px",
              render: (p) => (
                <Badge tone={p.status === "healthy" ? "ok" : p.status === "degraded" ? "bad" : undefined}>
                  {p.status}
                </Badge>
              ),
            },
            {
              key: "key",
              header: "Key Configured",
              meta: true,
              width: "140px",
              render: (p) => <Badge tone={p.hasKey ? "ok" : undefined}>{p.hasKey ? "Yes" : "No"}</Badge>,
            },
            {
              key: "requests",
              header: "Requests (24h)",
              align: "right",
              meta: true,
              width: "140px",
              render: (p) => p.requests,
            },
            {
              key: "errors",
              header: "Failures",
              align: "right",
              meta: true,
              width: "100px",
              render: (p) => p.errors,
            },
          ]}
        />
      </Card>

      <Card title="Recent Failures & Alerts" sub="Threshold spikes, lockouts, and provider degradations">
        {!data?.alerts || data.alerts.length === 0 ? (
          <div className="row tiny muted" style={{ gap: 8 }}>
            <CheckCircle2 size={15} style={{ color: "var(--ok)" }} />
            <span>No active health alerts. All monitored services are operating normally.</span>
          </div>
        ) : (
          <div className="stack" style={{ gap: 8 }}>
            {data.alerts.map((a) => (
              <Banner key={a.id} tone={a.severity === "high" ? "bad" : a.severity === "medium" ? "warn" : "info"}>
                <div className="row" style={{ gap: 8, alignItems: "flex-start" }}>
                  <AlertTriangle size={15} style={{ marginTop: 2, flexShrink: 0 }} />
                  <div>
                    <strong className="tiny">{a.title}</strong>
                    <div className="tiny muted">{a.detail}</div>
                  </div>
                </div>
              </Banner>
            ))}
          </div>
        )}
      </Card>

      <div className="tiny muted row" style={{ gap: 6 }}>
        <Activity size={13} />
        <span>Automated platform diagnostics can be run anytime under Advanced → System Diagnostics.</span>
      </div>
    </div>
  );
}
