import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { requireAdmin } from "@/lib/platform/admin-auth";
import { appendAdminAuditLog } from "@/lib/platform/store-server";
import { getEgressReport } from "@/lib/data-write";
import { supabaseServer } from "@/lib/supabase-server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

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
  searchCache: {
    totalRows: number;
    expiredRows: number;
    payloadMb: number;
    cacheHitsSaved: number;
  } | null;
  server: {
    rssMb: number;
    heapUsedMb: number;
    heapTotalMb: number;
    uptimeSeconds: number;
    nodeVersion: string;
  };
  vm: {
    configured: boolean;
    ramPct: number | null;
    swapPct: number | null;
    cpuPct: number | null;
    note: string;
  };
  migrationRequired: boolean;
  /** In-process read-size telemetry (heaviest endpoints first). */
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

function mb(bytes: number): number {
  return Math.round((bytes / 1048576) * 100) / 100;
}

function readServerMemory(): DbHealthPayload["server"] {
  const usage = process.memoryUsage();
  return {
    rssMb: mb(usage.rss),
    heapUsedMb: mb(usage.heapUsed),
    heapTotalMb: mb(usage.heapTotal),
    uptimeSeconds: Math.round(process.uptime()),
    nodeVersion: process.version,
  };
}

/**
 * Optional Supabase host telemetry. The public Postgres endpoint does not
 * expose VM RAM/CPU, so an operator can point SUPABASE_METRICS_URL at any
 * authenticated endpoint (Management API proxy, vector, Grafana) that returns
 * ram/swap/cpu percentages. Without it we clearly say "not configured" rather
 * than inventing numbers.
 */
async function readVmMetrics(): Promise<DbHealthPayload["vm"]> {
  const url = process.env.SUPABASE_METRICS_URL?.trim();
  const token = process.env.SUPABASE_METRICS_TOKEN?.trim();
  if (!url) {
    return {
      configured: false,
      ramPct: null,
      swapPct: null,
      cpuPct: null,
      note: "Host VM RAM/CPU is not exposed by Supabase's public API. Add SUPABASE_METRICS_URL + SUPABASE_METRICS_TOKEN to show it here, or open Supabase → Observability → Database Health.",
    };
  }
  try {
    const res = await fetch(url, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      cache: "no-store",
      signal: AbortSignal.timeout(6_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const raw = (await res.json()) as Record<string, unknown>;
    const pick = (...keys: string[]): number | null => {
      for (const key of keys) {
        const value = raw[key];
        if (typeof value === "number" && Number.isFinite(value)) return Math.round(value * 10) / 10;
      }
      return null;
    };
    return {
      configured: true,
      ramPct: pick("ram_pct", "ramPct", "memory_pct", "memoryPct"),
      swapPct: pick("swap_pct", "swapPct"),
      cpuPct: pick("cpu_pct", "cpuPct"),
      note: "Live host metrics from SUPABASE_METRICS_URL.",
    };
  } catch (err) {
    return {
      configured: true,
      ramPct: null,
      swapPct: null,
      cpuPct: null,
      note: `Metrics endpoint unreachable (${err instanceof Error ? err.message : "unknown error"}).`,
    };
  }
}

export async function GET(req: NextRequest) {
  try {
    await requireAdmin(req, "admin");

    const server = readServerMemory();
    const vm = await readVmMetrics();

    if (!supabaseServer) {
      return NextResponse.json(
        {
          generatedAt: new Date().toISOString(),
          database: null,
          bufferCache: null,
          connections: null,
          tables: [],
          searchCache: null,
          server,
          vm,
          migrationRequired: false,
          egress: getEgressReport(),
          note: "Supabase is not configured on this deployment.",
        } satisfies DbHealthPayload,
        { headers: { "Cache-Control": "private, no-store, max-age=0" } },
      );
    }

    const rpc = adminRpcClient();
    if (!rpc) {
      return NextResponse.json(
        { error: "Supabase is not configured on this deployment." },
        { status: 503 },
      );
    }
    const { data, error } = await rpc.rpc("get_admin_db_health");
    if (error || !data) {
      return NextResponse.json(
        {
          generatedAt: new Date().toISOString(),
          database: null,
          bufferCache: null,
          connections: null,
          tables: [],
          searchCache: null,
          server,
          vm,
          migrationRequired: true,
          egress: getEgressReport(),
          note: `Database telemetry RPC unavailable (${error?.message ?? "no data"}). Apply supabase/migrations/20261130010000_admin_db_health_rpc.sql in Supabase, then refresh.`,
        } satisfies DbHealthPayload,
        { headers: { "Cache-Control": "private, no-store, max-age=0" } },
      );
    }

    const raw = data as Record<string, unknown>;
    const db = (raw.database ?? {}) as Record<string, unknown>;
    const buffer = (raw.buffer_cache ?? {}) as Record<string, unknown>;
    const conns = (raw.connections ?? {}) as Record<string, unknown>;
    const cache = (raw.search_cache ?? {}) as Record<string, unknown>;
    const tables = Array.isArray(raw.tables) ? (raw.tables as Record<string, unknown>[]) : [];

    const payload: DbHealthPayload = {
      generatedAt: String(raw.generated_at ?? new Date().toISOString()),
      database: {
        name: String(db.name ?? "postgres"),
        sizeMb: Number(db.size_mb ?? 0),
        freeQuotaMb: Number(db.free_db_quota_mb ?? 500),
        diskCeilingMb: Number(db.free_disk_ceiling_mb ?? 2048),
        usedPctOfQuota: Number(db.used_pct_of_quota ?? 0),
        usedPctOfDisk: Number(db.used_pct_of_disk ?? 0),
        warning: Number(db.used_pct_of_quota ?? 0) >= 80,
      },
      bufferCache: { hitRatioPct: Number(buffer.hit_ratio_pct ?? 0) },
      connections: {
        active: Number(conns.active ?? 0),
        idle: Number(conns.idle ?? 0),
        max: Number(conns.max ?? 0),
      },
      tables: tables.map((t) => ({
        tableName: String(t.table_name ?? ""),
        estimatedRows: Number(t.estimated_rows ?? 0),
        totalMb: Number(t.total_mb ?? 0),
        indexMb: Number(t.index_mb ?? 0),
      })),
      searchCache: {
        totalRows: Number(cache.total_rows ?? 0),
        expiredRows: Number(cache.expired_rows ?? 0),
        payloadMb: Number(cache.payload_mb ?? 0),
        cacheHitsSaved: Number(cache.payload_bytes ?? 0) > 0 ? Number(cache.total_rows ?? 0) : 0,
      },
      server,
      vm,
      migrationRequired: false,
      egress: getEgressReport(),
    };

    return NextResponse.json(payload, {
      headers: { "Cache-Control": "private, no-store, max-age=0" },
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requireAdmin(req, "admin");
    const body = (await req.json().catch(() => ({}))) as {
      action?: "prune";
      logRetentionDays?: number;
    };
    if (body.action !== "prune") {
      return NextResponse.json({ error: "Unknown action." }, { status: 400 });
    }
    if (!supabaseServer) {
      return NextResponse.json({ error: "Supabase is not configured." }, { status: 503 });
    }
    const retention = Math.max(1, Math.min(365, Number(body.logRetentionDays) || 30));
    const rpc = adminRpcClient();
    if (!rpc) {
      return NextResponse.json({ error: "Supabase is not configured." }, { status: 503 });
    }
    const { data, error } = await rpc.rpc("prune_admin_expired_cache", {
      p_log_retention_days: retention,
    });
    if (error) {
      return NextResponse.json(
        {
          error: `Cleanup RPC unavailable. Apply supabase/migrations/20261130010000_admin_db_health_rpc.sql first (${error.message}).`,
        },
        { status: 500 },
      );
    }
    const result = (data ?? {}) as Record<string, unknown>;
    await appendAdminAuditLog({
      actorId: ctx.admin.id,
      actorEmail: ctx.admin.email,
      actorRole: ctx.admin.role,
      action: "admin_cache_pruned",
      targetType: "database",
      targetId: currentDatabaseLabel(),
      details: result,
      req,
    });
    return NextResponse.json(
      {
        ok: true,
        deletedCacheRows: Number(result.deleted_cache_rows ?? 0),
        deletedLogRows: Number(result.deleted_log_rows ?? 0),
        logRetentionDays: Number(result.log_retention_days ?? retention),
      },
      { headers: { "Cache-Control": "private, no-store, max-age=0" } },
    );
  } catch (err) {
    return handleApiError(err);
  }
}

function currentDatabaseLabel(): string {
  return "postgres";
}

/** Admin RPCs are new, so the generated Database type does not list them. */
type AdminRpcClient = {
  rpc: (
    fn: string,
    args?: Record<string, unknown>,
  ) => Promise<{ data: unknown; error: { message: string } | null }>;
};

export function adminRpcClient(): AdminRpcClient | null {
  if (!supabaseServer) return null;
  return supabaseServer as unknown as AdminRpcClient;
}
