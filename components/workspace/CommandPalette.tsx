"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { CornerDownLeft, Plug, RefreshCw, Search, Users } from "lucide-react";
import { NAV_ITEMS } from "@/lib/navigation";
import { listLeadIndex } from "@/lib/store";
import type { Lead } from "@/lib/types";

interface PaletteEntry {
  id: string;
  group: string;
  label: string;
  hint: string;
  icon: React.ComponentType<{ size?: number }>;
  run: () => void;
  keywords: string;
}

/**
 * A real command surface: every workspace destination, plus live search across
 * the signed-in owner's leads. Leads open the leads screen with the query
 * already applied — no second search box to retype into.
 */
export function CommandPalette({
  open,
  onClose,
  uid,
  onSync,
  onConnectGoogle,
  workspaceConnected,
}: {
  open: boolean;
  onClose: () => void;
  uid: string;
  onSync: () => void;
  onConnectGoogle: () => void;
  workspaceConnected: boolean;
}) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [leads, setLeads] = useState<Lead[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  // The shell mounts this component only while it is open, so each opening
  // starts from an empty query. This effect only moves focus.
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open]);

  // Leads are read once per open, from the same owner-scoped API every screen uses.
  useEffect(() => {
    if (!open || !uid) return;
    let alive = true;
    listLeadIndex(uid)
      .then((rows) => {
        if (!alive) return;
        setLeads(rows);
        setLoadFailed(false);
      })
      .catch(() => {
        if (alive) setLoadFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [open, uid]);

  const entries = useMemo<PaletteEntry[]>(() => {
    const go = (href: string) => () => {
      onClose();
      router.push(href);
    };
    const pages: PaletteEntry[] = NAV_ITEMS.map((item) => ({
      id: `page:${item.href}`,
      group: "Go to",
      label: item.label,
      hint: item.hint,
      icon: item.icon,
      run: go(item.href),
      keywords: `${item.label} ${item.hint} ${item.href}`,
    }));

    const actions: PaletteEntry[] = [
      {
        id: "action:sync",
        group: "Actions",
        label: "Sync replies from Gmail",
        hint: "Read the inbox now and classify new replies",
        icon: RefreshCw,
        run: () => {
          onClose();
          onSync();
        },
        keywords: "sync replies gmail inbox refresh",
      },
      {
        id: "action:google",
        group: "Actions",
        label: workspaceConnected ? "Reconnect Google" : "Connect Google",
        hint: "Gmail and Sheets access for this workspace",
        icon: Plug,
        run: () => {
          onClose();
          onConnectGoogle();
        },
        keywords: "connect reconnect google gmail sheets oauth",
      },
      {
        id: "action:add-lead",
        group: "Actions",
        label: "Add a lead",
        hint: "Open the leads screen to add a prospect",
        icon: Users,
        run: go("/leads"),
        keywords: "new add lead prospect create",
      },
    ];

    const needle = query.trim().toLowerCase();
    const leadEntries: PaletteEntry[] = (needle ? leads : []).slice(0, 40).map((lead) => ({
      id: `lead:${lead.id}`,
      group: "Leads",
      label: lead.business || lead.contact_name || lead.email || "Untitled lead",
      hint: [lead.contact_name, lead.email, lead.location].filter(Boolean).join(" · ") || "No contact details yet",
      icon: Users,
      run: () => {
        onClose();
        router.push(`/leads?q=${encodeURIComponent(lead.business || lead.email || "")}`);
      },
      keywords: `${lead.business ?? ""} ${lead.contact_name ?? ""} ${lead.email ?? ""} ${lead.industry ?? ""} ${lead.location ?? ""}`.toLowerCase(),
    }));

    const pool = [...pages, ...actions, ...leadEntries];
    if (!needle) return pool.filter((entry) => entry.group !== "Leads");
    const matchedLeads = leadEntries.filter((entry) => entry.keywords.includes(needle));
    return [
      ...pool
        .filter((entry) => entry.group !== "Leads")
        .filter((entry) => entry.keywords.toLowerCase().includes(needle)),
      ...matchedLeads,
    ];
  }, [leads, query, router, onClose, onSync, onConnectGoogle, workspaceConnected]);

  const run = useCallback(
    (entry: PaletteEntry | undefined) => {
      if (!entry) return;
      entry.run();
    },
    [],
  );

  if (!open) return null;

  const grouped: { group: string; items: PaletteEntry[] }[] = [];
  for (const entry of entries) {
    const bucket = grouped.find((group) => group.group === entry.group);
    if (bucket) bucket.items.push(entry);
    else grouped.push({ group: entry.group, items: [entry] });
  }

  return (
    <div className="pal-backdrop" role="presentation" onClick={onClose}>
      <div
        className="pal"
        role="dialog"
        aria-modal="true"
        aria-label="Search the workspace"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="pal-input-row">
          <Search size={16} aria-hidden="true" />
          <input
            ref={inputRef}
            className="pal-input"
            value={query}
            placeholder="Search pages, leads and actions…"
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                onClose();
                return;
              }
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setActive((index) => Math.min(index + 1, entries.length - 1));
                return;
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                setActive((index) => Math.max(index - 1, 0));
                return;
              }
              if (event.key === "Enter") {
                event.preventDefault();
                run(entries[active]);
              }
            }}
            aria-label="Search query"
          />
          <button type="button" className="btn btn-sm btn-ghost" onClick={onClose}>
            Esc
          </button>
        </div>

        <div className="pal-list">
          {entries.length === 0 ? (
            <div className="pal-empty">
              {loadFailed
                ? "Leads could not be read. Pages and actions still work — try again in a moment."
                : query
                  ? `Nothing matches “${query}”.`
                  : "Nothing to search yet. Import prospects first."}
            </div>
          ) : (
            grouped.map((group) => (
              <div key={group.group}>
                <div className="pal-group">{group.group}</div>
                {group.items.map((entry) => {
                  const index = entries.indexOf(entry);
                  const Icon = entry.icon;
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      className="pal-item"
                      data-active={index === active ? "true" : "false"}
                      onMouseEnter={() => setActive(index)}
                      onClick={() => run(entry)}
                    >
                      <span className="pal-item-icon">
                        <Icon size={14} />
                      </span>
                      <span className="pal-item-copy">
                        <span className="pal-item-label">{entry.label}</span>
                        <span className="pal-item-hint">{entry.hint}</span>
                      </span>
                      {index === active ? <CornerDownLeft size={13} aria-hidden="true" /> : null}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <div className="pal-foot">
          <span>
            <span className="sh-kbd">↑</span>
            <span className="sh-kbd">↓</span> move
          </span>
          <span>
            <span className="sh-kbd">↵</span> open
          </span>
          <span>
            <span className="sh-kbd">esc</span> close
          </span>
          <span style={{ marginLeft: "auto" }}>{leads.length > 0 ? `${leads.length} leads indexed` : ""}</span>
        </div>
      </div>
    </div>
  );
}
