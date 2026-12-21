"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { CheckSquare, Home, LayoutGrid, MessageSquare, Users } from "lucide-react";

const TABS = [
  { href: "/", label: "Home", icon: Home, exact: true },
  { href: "/leads", label: "Leads", icon: Users, exact: false },
  { href: "/review", label: "Review", icon: CheckSquare, exact: false },
  { href: "/conversations", label: "Conversations", icon: MessageSquare, exact: false },
] as const;

/** Fixed five-slot bottom navigation: four destinations and the menu sheet. */
export function MobileTabBar({
  reviewCount,
  inboxCount = 0,
  onMenu,
  menuOpen,
}: {
  reviewCount: number;
  inboxCount?: number;
  onMenu: () => void;
  menuOpen: boolean;
}) {
  const pathname = usePathname();

  const isActive = (href: string, exact: boolean) =>
    exact ? pathname === href : pathname === href || pathname.startsWith(`${href}/`);

  const badgeFor = (href: string) => {
    if (href === "/review") return reviewCount;
    if (href === "/conversations") return inboxCount;
    return 0;
  };

  return (
    <nav className="m-tabbar" aria-label="Primary">
      {TABS.map((tab) => {
        const Icon = tab.icon;
        const active = isActive(tab.href, tab.exact);
        const count = badgeFor(tab.href);
        return (
          <Link
            key={tab.href}
            href={tab.href}
            className={`m-tab${active ? " active" : ""}`}
            data-active={active ? "true" : "false"}
            aria-current={active ? "page" : undefined}
            aria-label={count > 0 ? `${tab.label}, ${count} waiting` : tab.label}
          >
            <span className="m-tab-icon">
              <Icon size={21} strokeWidth={active ? 2.1 : 1.7} aria-hidden="true" />
              {count > 0 ? (
                <span className="m-tab-badge">{count > 99 ? "99+" : count}</span>
              ) : null}
            </span>
            <span>{tab.label}</span>
          </Link>
        );
      })}
      <button
        type="button"
        className={`m-tab${menuOpen ? " active" : ""}`}
        data-active={menuOpen ? "true" : "false"}
        onClick={onMenu}
        aria-expanded={menuOpen}
        aria-label="Open menu"
      >
        <span className="m-tab-icon">
          <LayoutGrid size={21} strokeWidth={1.7} aria-hidden="true" />
        </span>
        <span>Menu</span>
      </button>
    </nav>
  );
}
