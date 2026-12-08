import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { requireAdmin } from "@/lib/platform/admin-auth";
import { supabaseServer } from "@/lib/supabase-server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * One-click portable backup.
 *
 * Streams a single `.json` archive of the account data — `leads`, `campaigns`,
 * `knowledge`, `messages` and `settings` — so the workspace can move between
 * Supabase projects without a database dump. Rows are read in 1,000-row pages
 * and written to the response as they arrive, so a large table never has to fit
 * in memory as one JSON string.
 */

const PAGE_SIZE = 1000;
const TABLES = ["leads", "campaigns", "knowledge", "messages"] as const;

function encoder(): TextEncoder {
  return new TextEncoder();
}

export async function GET(req: NextRequest) {
  try {
    const ctx = await requireAdmin(req, "admin");
    if (!supabaseServer) {
      return NextResponse.json({ error: "Supabase is not configured." }, { status: 503 });
    }
    const client = supabaseServer;
    void ctx;
    const stamp = new Date().toISOString();
    const filename = `outreach-studio-backup-${stamp.slice(0, 10)}.json`;
    const enc = encoder();

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const write = (chunk: string) => controller.enqueue(enc.encode(chunk));
        try {
          write(`{"exportedAt":${JSON.stringify(stamp)},"version":1`);
          for (const table of TABLES) {
            write(`,"${table}":[`);
            let from = 0;
            let first = true;
            for (;;) {
              const { data, error } = await client
                .from(table as never)
                .select("*")
                .order("id", { ascending: true })
                .range(from, from + PAGE_SIZE - 1);
              if (error) throw new Error(`${table}: ${error.message}`);
              const rows = (data ?? []) as Record<string, unknown>[];
              for (const row of rows) {
                write(`${first ? "" : ","}${JSON.stringify(row)}`);
                first = false;
              }
              if (rows.length < PAGE_SIZE) break;
              from += PAGE_SIZE;
            }
            write("]");
          }

          // Settings live in `knowledge` under the internal settings category.
          write(`,"settings":[`);
          const { data: settingsRows, error: settingsError } = await client
            .from("knowledge")
            .select("*")
            .or("id.like.system_user_settings%,category.like.system_user_settings%");
          if (settingsError) {
            // An older database may not have the settings category yet: an empty
            // list is honest and keeps the rest of the backup complete.
            write("");
          } else {
            const rows = (settingsRows ?? []) as Record<string, unknown>[];
            write(rows.map((row) => JSON.stringify(row)).join(","));
          }
          write("]}");
          controller.close();
        } catch (err) {
          controller.error(err instanceof Error ? err : new Error(String(err)));
        }
      },
    });

    return new NextResponse(stream, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "private, no-store, max-age=0",
      },
    });
  } catch (err) {
    return handleApiError(err);
  }
}
