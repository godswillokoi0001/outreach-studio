"use client";

import { useCallback, useEffect, useState } from "react";
import { Database } from "lucide-react";
import { Badge, Card } from "@/components/ui";
import { adminFetch } from "./admin-client";

interface Summary {
  database: { sizeMb: number; usedPctOfQuota: number; warning: boolean } | null;
  bufferCache: { hitRatioPct: number } | null;
  connections: { active: number; max: number } | null;
  server: { heapUsedMb: number; heapTotalMb: number };
  migrationRequired: boolean;
}

/** Compact live Postgres/app-memory summary for Admin → Overview. */
export function AdminDbHealthSummaryCard() {
  const [data, setData] = useState<Summary | null>(null);
  const [error, setError] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await adminFetch<Summary>("/api/admin/db-health"));
      setError(false);
    } catch {
      setError(true);
    }
  }, []);

  useEffect(() => {
    const t = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(t);
  }, [load]);

  return (
    <Card
      title="Database and memory"
      sub="Live Supabase storage, buffer cache, connections and app-server heap."
      actions={
        <Badge tone={error ? "bad" : data?.database?.warning ? "warn" : "ok"}>
          <Database size={11} style={{ marginRight: 4 }} />
          {error ? "unavailable" : data?.migrationRequired ? "RPC pending" : "live"}
        </Badge>
      }
    >
      {error ? (
        <div className="tiny muted">Could not read database telemetry. Open System Health for details.</div>
      ) : (
        <div className="grid grid-4" style={{ gap: 10 }}>
          <div className="stat">
            <div className="stat-label">DB storage</div>
            <div className="stat-value">{data?.database ? `${data.database.sizeMb} MB` : "—"}</div>
            <div className="stat-note">{data?.database ? `${data.database.usedPctOfQuota}% of 500 MB` : "—"}</div>
          </div>
          <div className="stat">
            <div className="stat-label">Cache hit</div>
            <div className="stat-value">{data?.bufferCache ? `${data.bufferCache.hitRatioPct}%` : "—"}</div>
            <div className="stat-note">Postgres buffer cache</div>
          </div>
          <div className="stat">
            <div className="stat-label">Connections</div>
            <div className="stat-value">{data?.connections ? data.connections.active : "—"}</div>
            <div className="stat-note">{data?.connections ? `of ${data.connections.max}` : "—"}</div>
          </div>
          <div className="stat">
            <div className="stat-label">App heap</div>
            <div className="stat-value">{data ? `${data.server.heapUsedMb} MB` : "—"}</div>
            <div className="stat-note">{data ? `of ${data.server.heapTotalMb} MB` : "—"}</div>
          </div>
        </div>
      )}
    </Card>
  );
}
