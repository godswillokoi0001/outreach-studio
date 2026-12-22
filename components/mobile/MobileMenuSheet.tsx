"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";
import {
  BarChart3,
  BookOpen,
  CheckSquare,
  ChevronRight,
  Clock,
  FileSpreadsheet,
  Flag,
  LayoutGrid,
  LifeBuoy,
  LogOut,
  MessageSquare,
  Plug,
  Search,
  Send,
  Settings,
  ShieldCheck,
  TrendingUp,
  Users,
  X,
} from "lucide-react";
import { UserAvatar } from "@/components/UserAvatar";
import { ThemeSegmented } from "@/components/ThemeToggle";

/* Same groups, same order as the desktop sidebar, so a destination never
   moves between the phone menu and the desktop rail. */
const GROUPS: {
  label: string;
  items: { href: string; label: string; icon: React.ComponentType<{ size?: number }> }[];
}[] = [
  {
    label: "Work",
    items: [
      { href: "/", label: "Dashboard", icon: LayoutGrid },
      { href: "/leads", label: "Leads", icon: Users },
    ],
  },
  {
    label: "Outreach",
    items: [
      { href: "/review", label: "Email Review", icon: CheckSquare },
      { href: "/sent", label: "Sent emails", icon: Send },
      { href: "/conversations", label: "Conversations", icon: MessageSquare },
      { href: "/follow-ups", label: "Follow-ups", icon: Clock },
    ],
  },
  {
    label: "Plan",
    items: [
      { href: "/research", label: "Prospect research", icon: Search },
      { href: "/campaigns", label: "Campaigns", icon: Flag },
      { href: "/growth-advisor", label: "Growth Advisor", icon: TrendingUp },
      { href: "/analytics", label: "Analytics", icon: BarChart3 },
      { href: "/knowledge", label: "Knowledge base", icon: BookOpen },
    ],
  },
  {
    label: "Setup",
    items: [
      { href: "/sheets", label: "Google Sheets", icon: FileSpreadsheet },
      { href: "/integrations", label: "Integrations", icon: Plug },
      { href: "/settings", label: "Settings", icon: Settings },
      { href: "/help", label: "Help", icon: LifeBuoy },
      { href: "/admin", label: "Admin", icon: ShieldCheck },
    ],
  },
];

/** Full-screen menu sheet with every destination, grouped like the sidebar. */
export function MobileMenuSheet({
  open,
  onClose,
  displayName,
  email,
  photoURL,
  workspaceConnected,
  workspaceEmail,
  sendingAs,
  senderWarning,
  onSignOut,
  counts,
}: {
  open: boolean;
  onClose: () => void;
  displayName: string;
  email?: string;
  photoURL?: string | null;
  workspaceConnected: boolean;
  workspaceEmail?: string | null;
  /** Effective sending address when it differs from the connected account. */
  sendingAs?: string | null;
  /** True when the saved sender is unverified and sending is blocked. */
  senderWarning?: boolean;
  syncing: boolean;
  onSync: () => void;
  onSignOut: () => void;
  counts: { review: number; replies: number; followups: number };
}) {
  const pathname = usePathname();
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  // A sheet that declares itself modal must behave like one: focus moves into it,
  // Tab stays inside, Escape closes, and focus returns to the trigger on close.
  useEffect(() => {
    if (!open) return undefined;
    restoreFocusRef.current = (document.activeElement as HTMLElement | null) ?? null;

    const focusable = () => {
      const sheet = sheetRef.current;
      if (!sheet) return [];
      return Array.from(
        sheet.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => element.offsetParent !== null);
    };

    focusable()[0]?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const items = focusable();
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement as HTMLElement | null;
      const inside = Boolean(active && sheetRef.current?.contains(active));
      if (event.shiftKey && (!inside || active === first)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (!inside || active === last)) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      restoreFocusRef.current?.focus?.();
    };
  }, [open]);

  if (!open) return null;

  return (
    <>
      <div className="m-sheet-backdrop" onClick={onClose} role="presentation" />
      <div ref={sheetRef} className="m-sheet" role="dialog" aria-modal="true" aria-label="Menu">
        <div className="m-sheet-head">
          <span className="m-sheet-title">Menu</span>
          <button
            type="button"
            className="m-icon-btn btn-icon"
            style={{ marginLeft: "auto" }}
            onClick={onClose}
            aria-label="Close menu"
          >
            <X size={20} />
          </button>
        </div>

        <div className="m-sheet-body">
          <Link href="/settings" className="m-profile" onClick={onClose}>
            <UserAvatar photoURL={photoURL ?? undefined} name={displayName} email={email} size={44} />
            <span className="m-profile-copy">
              <span className="m-profile-name">{displayName}</span>
              <span className="m-profile-meta">{email ?? "Signed in"}</span>
            </span>
            <ChevronRight size={18} aria-hidden="true" style={{ marginLeft: "auto" }} />
          </Link>

          <div className="m-menu-group">
            <div className="m-menu-group-label">Appearance</div>
            <ThemeSegmented />
          </div>

          <div className="m-menu-list" style={{ marginBottom: 18 }}>
            <div className="m-menu-item" style={{ cursor: "default" }}>
              <span className="m-menu-icon">
                <Plug size={17} />
              </span>
              <span className="m-menu-text">
                <span className="m-status">
                  <span className="m-dot" data-tone={workspaceConnected ? "ok" : "warn"} />
                  {workspaceConnected ? "Gmail connected" : "Google not connected"}
                </span>
                {workspaceConnected && (
                  <span className="m-profile-meta" style={{ display: "block" }}>
                    {workspaceEmail || "Connected account email unavailable"}
                    {senderWarning
                      ? " · Sender not verified — sending blocked"
                      : sendingAs && sendingAs.toLowerCase() !== (workspaceEmail ?? "").toLowerCase()
                        ? ` · Sending as ${sendingAs}`
                        : ""}
                  </span>
                )}
              </span>
              <Link
                href="/integrations"
                className="m-menu-meta"
                onClick={onClose}
                style={{ textDecoration: "none" }}
              >
                {workspaceConnected ? "Manage" : "Connect"}
              </Link>
            </div>
          </div>

          {GROUPS.map((group) => (
            <div className="m-menu-group" key={group.label}>
              <div className="m-menu-group-label">{group.label}</div>
              <div className="m-menu-list">
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const active =
                    item.href === "/" ? pathname === "/" : pathname.startsWith(item.href);
                  const count =
                    item.href === "/review"
                      ? counts.review
                      : item.href === "/conversations"
                        ? counts.replies
                        : item.href === "/follow-ups"
                          ? counts.followups
                          : 0;
                  return (
                    <Link
                      key={item.href}
                      href={item.href}
                      className="m-menu-item"
                      data-active={active ? "true" : "false"}
                      aria-current={active ? "page" : undefined}
                      aria-label={count > 0 ? `${item.label}, ${count} waiting` : item.label}
                      onClick={onClose}
                    >
                      <span className="m-menu-icon">
                        <Icon size={17} />
                      </span>
                      <span className="m-menu-text">{item.label}</span>
                      {count > 0 ? (
                        <span className="m-tab-badge">{count > 99 ? "99+" : count}</span>
                      ) : (
                        <ChevronRight size={16} aria-hidden="true" style={{ opacity: 0.45 }} />
                      )}
                    </Link>
                  );
                })}
              </div>
            </div>
          ))}

          <div className="m-menu-list">
            <button
              type="button"
              className="m-menu-item"
              data-tone="danger"
              onClick={() => {
                onClose();
                onSignOut();
              }}
            >
              <span className="m-menu-icon">
                <LogOut size={17} />
              </span>
              <span className="m-menu-text">Sign out</span>
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
