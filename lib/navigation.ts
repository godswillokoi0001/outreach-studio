/**
 * The workspace's navigation model — one source of truth for the sidebar, the
 * command palette, the phone menu and the page titles.
 *
 * Grouping follows the job: look at the operation (Overview), find prospects,
 * run outreach, answer people, then read the numbers and configure the
 * workspace. Badge keys map to the live counts the shell already subscribes to.
 */
import {
  BarChart3,
  BookOpen,
  CheckSquare,
  Clock,
  FileSpreadsheet,
  Flag,
  LayoutDashboard,
  MessageSquare,
  Plug,
  Search,
  Send,
  Settings,
  TrendingUp,
  Users,
  type LucideIcon,
} from "lucide-react";

export type BadgeKey = "review" | "replies" | "followups";

export interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  /** One line for the command palette. */
  hint: string;
  badge?: BadgeKey;
  exact?: boolean;
}

export interface NavGroup {
  /** Short group label; `null` for the ungrouped lead item. */
  label: string | null;
  items: NavItem[];
}

export const NAV_GROUPS: NavGroup[] = [
  {
    label: null,
    items: [
      {
        href: "/",
        label: "Overview",
        icon: LayoutDashboard,
        hint: "Today's operation at a glance",
        exact: true,
      },
    ],
  },
  {
    label: "Prospecting",
    items: [
      { href: "/leads", label: "Leads", icon: Users, hint: "Every prospect and their history" },
      { href: "/research", label: "Research", icon: Search, hint: "Run and review prospect research" },
    ],
  },
  {
    label: "Outreach",
    items: [
      { href: "/campaigns", label: "Campaigns", icon: Flag, hint: "Plan and track campaigns" },
      {
        href: "/review",
        label: "Email review",
        icon: CheckSquare,
        hint: "Approve drafts before they send",
        badge: "review",
      },
      { href: "/sent", label: "Sent emails", icon: Send, hint: "Delivery history and opens" },
    ],
  },
  {
    label: "Inbox",
    items: [
      {
        href: "/conversations",
        label: "Conversations",
        icon: MessageSquare,
        hint: "Replies that need an answer",
        badge: "replies",
      },
      {
        href: "/follow-ups",
        label: "Follow-ups",
        icon: Clock,
        hint: "Sequences waiting for the next touch",
        badge: "followups",
      },
    ],
  },
  {
    label: "Insights",
    items: [
      { href: "/analytics", label: "Analytics", icon: BarChart3, hint: "Funnel and engagement metrics" },
      { href: "/growth-advisor", label: "Growth advisor", icon: TrendingUp, hint: "AI read on what to change" },
    ],
  },
  {
    label: "Workspace",
    items: [
      { href: "/knowledge", label: "Knowledge", icon: BookOpen, hint: "What Knowrevo knows about you" },
      { href: "/sheets", label: "Google Sheets", icon: FileSpreadsheet, hint: "Import and write back rows" },
      { href: "/integrations", label: "Integrations", icon: Plug, hint: "Connected accounts and access" },
      { href: "/settings", label: "Settings", icon: Settings, hint: "Identity, limits and compliance" },
    ],
  },
];

export const NAV_ITEMS: NavItem[] = NAV_GROUPS.flatMap((group) => group.items);

/** Short, phone-sized titles. One or two words, never a breadcrumb. */
export const PAGE_TITLES: Record<string, string> = {
  "/": "Overview",
  "/leads": "Leads",
  "/research": "Research",
  "/campaigns": "Campaigns",
  "/review": "Review",
  "/sent": "Sent",
  "/conversations": "Inbox",
  "/follow-ups": "Follow-ups",
  "/followups": "Follow-ups",
  "/analytics": "Analytics",
  "/growth-advisor": "Advisor",
  "/knowledge": "Knowledge",
  "/sheets": "Sheets",
  "/integrations": "Integrations",
  "/settings": "Settings",
};

export function navItemFor(pathname: string): { item: NavItem; group: string } | null {
  for (const group of NAV_GROUPS) {
    for (const item of group.items) {
      const active = item.exact
        ? pathname === item.href
        : pathname === item.href || pathname.startsWith(`${item.href}/`);
      if (active) return { item, group: group.label ?? "" };
    }
  }
  return null;
}
