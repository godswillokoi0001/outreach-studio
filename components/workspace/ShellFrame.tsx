"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, type ReactNode } from "react";
import { ChevronsLeft, ChevronsRight, Search, X } from "lucide-react";
import { NAV_GROUPS, navItemFor, type BadgeKey } from "@/lib/navigation";
import { BrandLockup, BrandMark } from "@/components/BrandMark";
import { UserAvatar } from "@/components/UserAvatar";

export interface ShellUser {
  displayName?: string | null;
  email?: string | null;
  photoURL?: string | null;
}

export type ShellCounts = Record<BadgeKey, number>;

function initialsFor(value: string): string {
  const parts = value.trim().split(/[\s@._-]+/).filter(Boolean);
  if (parts.length === 0) return "K";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

/**
 * The application frame: a white navigation rail, a compact context bar and the
 * scrolling workspace. It holds no data logic — the shell passes in the live
 * counts, the signed-in identity and the top-bar actions, so the same frame can
 * be rendered in isolation for design review.
 */
export function ShellFrame({
  user,
  counts,
  workspaceConnected,
  workspaceEmail,
  collapsed,
  onToggleCollapsed,
  mobileOpen,
  onCloseMobile,
  onOpenPalette,
  topbarActions,
  mobileHeader,
  children,
}: {
  user: ShellUser;
  counts: ShellCounts;
  workspaceConnected: boolean;
  workspaceEmail?: string | null;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  onOpenPalette: () => void;
  topbarActions: ReactNode;
  mobileHeader: ReactNode;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const here = navItemFor(pathname);
  const displayName = user.displayName || user.email || "Signed in";
  const workspaceName = user.displayName ? `${user.displayName.split(/\s+/)[0]}'s workspace` : "Your workspace";

  // ⌘K / Ctrl+K opens the palette from anywhere; Escape closes the phone drawer.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        onOpenPalette();
      }
      if (event.key === "Escape" && mobileOpen) onCloseMobile();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onOpenPalette, mobileOpen, onCloseMobile]);

  return (
    <div className="app" data-collapsed={collapsed ? "true" : "false"}>
      <aside className={`sh-side${mobileOpen ? " open" : ""}`} aria-label="Workspace navigation">
        <div className="sh-brand">
          {collapsed ? (
            <BrandMark tone="brand" size={22} className="brand-collapsed-mark" />
          ) : (
            <BrandLockup tone="brand" size={22} />
          )}
          <button
            type="button"
            className="sh-toggle"
            onClick={onToggleCollapsed}
            aria-label={collapsed ? "Expand navigation" : "Collapse navigation"}
            title={collapsed ? "Expand navigation" : "Collapse navigation"}
          >
            {collapsed ? <ChevronsRight size={15} /> : <ChevronsLeft size={15} />}
          </button>
          <button
            type="button"
            className="sh-toggle mobile-only"
            onClick={onCloseMobile}
            aria-label="Close navigation"
            style={{ marginLeft: collapsed ? 0 : "auto" }}
          >
            <X size={15} />
          </button>
        </div>

        <Link href="/settings" className="sh-workspace" title="Workspace profile">
          <span className="sh-workspace-mark" aria-hidden="true">
            {initialsFor(user.displayName || user.email || "Knowrevo")}
          </span>
          <span className="sh-workspace-copy">
            <span className="sh-workspace-name">{workspaceName}</span>
            <span className="sh-workspace-meta">
              <span className="sh-workspace-dot" data-connected={workspaceConnected ? "true" : "false"} />
              {workspaceConnected
                ? workspaceEmail
                  ? workspaceEmail.split("@")[0]
                  : "Google connected"
                : "Google not connected"}
            </span>
          </span>
        </Link>

        <nav className="sh-nav">
          {NAV_GROUPS.map((group, groupIndex) => (
            <div key={group.label ?? `group-${groupIndex}`}>
              {group.label ? <div className="sh-group-label">{group.label}</div> : null}
              {group.items.map((item) => {
                const active = item.exact
                  ? pathname === item.href
                  : pathname === item.href || pathname.startsWith(`${item.href}/`);
                const count = item.badge ? counts[item.badge] : 0;
                const Icon = item.icon;
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    className="sh-link"
                    data-active={active ? "true" : "false"}
                    data-agent-nav={item.href}
                    onClick={onCloseMobile}
                    title={collapsed ? item.label : undefined}
                    aria-current={active ? "page" : undefined}
                  >
                    <Icon className="sh-link-icon" size={17} strokeWidth={active ? 2 : 1.7} aria-hidden="true" />
                    <span className="sh-link-text">{item.label}</span>
                    {count > 0 ? <span className="sh-count">{count > 99 ? "99+" : count}</span> : null}
                  </Link>
                );
              })}
            </div>
          ))}
        </nav>

        <div className="sh-foot">
          <Link href="/settings" className="sh-user" title="Profile and settings">
            <UserAvatar photoURL={user.photoURL ?? undefined} name={displayName} email={user.email ?? undefined} size={28} />
            <span className="sh-user-copy">
              <span className="sh-user-name">{displayName}</span>
              <span className="sh-user-mail">{user.email || "Signed in"}</span>
            </span>
          </Link>
        </div>
      </aside>

      <button
        type="button"
        className="sidebar-scrim"
        aria-label="Close navigation"
        tabIndex={mobileOpen ? 0 : -1}
        onClick={onCloseMobile}
      />

      <div className="sh-main">
        {mobileHeader}

        <header className="sh-top desktop-only">
          <div className="sh-crumbs">
            <span className="sh-crumb-root">Workspace</span>
            {here?.group ? (
              <>
                <span className="sh-crumb-sep" aria-hidden="true">
                  /
                </span>
                <span className="sh-crumb-group">{here.group}</span>
              </>
            ) : null}
            <span className="sh-crumb-sep" aria-hidden="true">
              /
            </span>
            <span className="sh-crumb-here">{here?.item.label ?? "Overview"}</span>
          </div>

          <button type="button" className="sh-search" onClick={onOpenPalette} aria-label="Search the workspace">
            <Search size={14} aria-hidden="true" />
            <span className="sh-search-label">Search leads, campaigns, pages…</span>
            <span className="sh-kbd">⌘K</span>
          </button>

          <div className="sh-top-actions">{topbarActions}</div>
        </header>

        {children}
      </div>
    </div>
  );
}
