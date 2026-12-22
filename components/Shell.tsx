"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  BarChart3,
  Bell,
  Bot,
  BookOpen,
  CheckSquare,
  Clock,
  Eye,
  FileSpreadsheet,
  Flag,
  LifeBuoy,
  LayoutGrid,
  LogOut,
  Menu as MenuIcon,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  RefreshCw,
  Search,
  Send,
  Settings,
  TrendingUp,
  Users,
  X,
} from "lucide-react";
import { AnimatePresence, motion } from "framer-motion";
import { initAiConfig } from "@/lib/ai-client";
import { errorMessage, authedGet, authedPost } from "@/lib/client";
import type { OnboardingState } from "@/lib/onboarding";
import { getOnboardingState, subscribeBadgeCounts } from "@/lib/store";
import {
  emptySignalMarks,
  markSignal,
  readSignalMarks,
  writeSignalMarks,
  type SignalKind,
} from "@/lib/signals";
import type { AlertsFeedPayload, UserAlertItem } from "@/lib/notifications-server";
import { runSendBatch, runSyncBatch } from "@/lib/pipeline-client";
import { useAuth } from "./AuthProvider";
import type { ClientAnnouncement } from "@/lib/auth";
import { BrandLoader } from "./BrandLoader";
import { BrandLockup, BrandMark } from "./BrandMark";
import { Menu, MenuItem, MenuSection, MenuSeparator } from "./Menu";
import { ThemeToggle } from "./ThemeToggle";
import { UserAvatar } from "./UserAvatar";
import { DashboardChat } from "./DashboardChat";
import { BackgroundJobsBar } from "./BackgroundJobsBar";
import { AgentPresenceProvider } from "./AgentPresence";
import { TaskDockProvider, useTaskDock } from "./Loading";
import { WorkspaceIssueNotice } from "./WorkspaceIssueNotice";
import { PageMotion } from "./motion/PageMotion";
import { useToast } from "./Feedback";
import { MobileHeader } from "./mobile/MobileHeader";
import { MobileTabBar } from "./mobile/MobileTabBar";
import { MobileMenuSheet } from "./mobile/MobileMenuSheet";
import { useSenderIdentity } from "./SenderIdentity";
import { describeEffectiveSender } from "@/lib/gmail-sender";

const NAV_STATE_KEY = "os:nav:collapsed";

/** Core outreach (the daily work) reads one step stronger than supporting pages. */
const CORE_GROUPS = new Set(["Work", "Outreach"]);

const NAV = [
  {
    group: "Work",
    items: [
      { href: "/", label: "Dashboard", icon: LayoutGrid },
      { href: "/leads", label: "Leads", icon: Users },
    ],
  },
  {
    group: "Outreach",
    items: [
      { href: "/review", label: "Email Review", icon: CheckSquare },
      { href: "/sent", label: "Sent emails", icon: Send },
      { href: "/conversations", label: "Conversations", icon: MessageSquare },
      { href: "/follow-ups", label: "Follow-ups", icon: Clock },
    ],
  },
  {
    group: "Plan",
    items: [
      { href: "/research", label: "Prospect research", icon: Search },
      { href: "/campaigns", label: "Campaigns", icon: Flag },
      { href: "/growth-advisor", label: "Growth Advisor", icon: TrendingUp },
      { href: "/analytics", label: "Analytics", icon: BarChart3 },
      { href: "/knowledge", label: "Knowledge base", icon: BookOpen },
    ],
  },
  {
    group: "Setup",
    items: [
      { href: "/sheets", label: "Google Sheets", icon: FileSpreadsheet },
      { href: "/integrations", label: "Integrations", icon: Plug },
      { href: "/settings", label: "Settings", icon: Settings },
      { href: "/help", label: "Help", icon: LifeBuoy },
    ],
  },
];

interface SignalToast {
  id: string;
  kind: "open" | "reply";
  title: string;
  detail: string;
  href: string;
}

function relativeTimeLabel(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} hr ago`;
  const days = Math.floor(hrs / 24);
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

export function Shell({ children }: { children: ReactNode }) {
  return (
    <TaskDockProvider>
      <AgentPresenceProvider>
        <ShellInner>{children}</ShellInner>
      </AgentPresenceProvider>
    </TaskDockProvider>
  );
}

function ShellInner({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const navRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    // Keep the current section visible; never leave the sidebar scrolled
    // past Dashboard after navigation.
    const nav = navRef.current;
    if (!nav) return;
    const active = nav.querySelector<HTMLElement>('[aria-current="page"]');
    if (active) active.scrollIntoView({ block: "nearest" });
    else nav.scrollTop = 0;
  }, [pathname]);
  const router = useRouter();
  const dock = useTaskDock();
  const toast = useToast();
  const {
    user,
    workspaceReady,
    workspaceToken,
    workspaceEmail,
    workspaceCanSend,
    workspaceIssue,
    reconnectWorkspace,
    signOut,
  } = useAuth();
  // Connected Google account + effective sending address, shown in the
  // sidebar so the sender identity is verifiable at a glance. The sign-in
  // account and the connected sending account may differ.
  const senderIdentity = useSenderIdentity(workspaceToken);
  const senderSummary = senderIdentity.info
    ? describeEffectiveSender(senderIdentity.info.assessment, workspaceEmail)
    : null;
  const connectedGoogleEmail = senderSummary?.connectedEmail || workspaceEmail || "";

  useEffect(() => {
    void initAiConfig(user.uid);
  }, [user.uid]);

  const [open, setOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [counts, setCounts] = useState({ review: 0, replies: 0, followups: 0 });
  const [syncing, setSyncing] = useState(false);
  const [signals, setSignals] = useState<SignalToast[]>([]);
  const [alertsFeed, setAlertsFeed] = useState<AlertsFeedPayload | null>(null);
  const alertsBaselineReadyRef = useRef(false);
  const knownAlertKeysRef = useRef<Set<string>>(new Set());
  const [latest, setLatest] = useState<{ open: string; reply: string }>({ open: "", reply: "" });
  const [onboardingChecked, setOnboardingChecked] = useState(() => Boolean(user.onboardingStatus));
  // Completion of the onboarding form is the only requirement. A password is an
  // optional account extra (Settings → Set password) and must never gate the app.
  const [onboardingDone, setOnboardingDone] = useState(() => user.onboardingStatus === "completed");
  const [onboardingError, setOnboardingError] = useState(false);
  const [onboardingRetry, setOnboardingRetry] = useState(0);
  const [dismissedAnnouncementIds, setDismissedAnnouncementIds] = useState<string[]>([]);
  const uid = user?.uid ?? "";

  const storedAnnouncementsRaw = useSyncExternalStore(
    () => () => {},
    () => {
      try {
        return window.sessionStorage.getItem("os:announcements") ?? "[]";
      } catch {
        return "[]";
      }
    },
    () => "[]",
  );
  const announcements: ClientAnnouncement[] = (() => {
    try {
      const parsed = JSON.parse(storedAnnouncementsRaw) as ClientAnnouncement[];
      return Array.isArray(parsed)
        ? parsed.filter((a) => !dismissedAnnouncementIds.includes(a.id))
        : [];
    } catch {
      return [];
    }
  })();

  const isOnboardingRoute = pathname === "/onboarding" || pathname.startsWith("/onboarding/");

  useEffect(() => {
    if (!uid) return;
    let active = true;
    authedGet<{ state: OnboardingState }>("/api/onboarding/state")
      .then((res) => res.state)
      .catch(() => getOnboardingState(uid, user))
      .then((state) => {
        if (!active) return;
        const done = state.status === "completed";
        setOnboardingDone(done);
        setOnboardingChecked(true);
        if (!done && !isOnboardingRoute) {
          router.replace("/onboarding");
        }
      })
      .catch(() => {
        if (!active) return;
        // Unknown is not incomplete: show a recoverable error instead of
        // trapping the user on a loader forever.
        setOnboardingError(true);
        setOnboardingChecked(true);
      });
    return () => {
      active = false;
    };
  }, [uid, user, isOnboardingRoute, router, onboardingRetry]);

  useEffect(() => {
    const onDone = () => {
      setOnboardingDone(true);
      setOnboardingChecked(true);
    };
    window.addEventListener("knowrevo:onboarding-completed", onDone);
    return () => window.removeEventListener("knowrevo:onboarding-completed", onDone);
  }, []);
  const pushSignal = useCallback((signal: Omit<SignalToast, "id">) => {
    const id = `${signal.kind}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    setSignals((current) => [...current.slice(-2), { ...signal, id }]);
    window.setTimeout(() => {
      setSignals((current) => current.filter((item) => item.id !== id));
    }, 9000);
  }, [setSignals]);

  // Each signal is announced once. `at` is the newest event we know about; if a
  // toast was already shown for that moment or later, this call stays quiet.
  const announce = useCallback(
    (kind: SignalKind, at: string, title: string, detail: string, href?: string) => {
      if (!uid || !at) return;
      setLatest((current) => (at > current[kind] ? { ...current, [kind]: at } : current));
      const current = readSignalMarks(uid);
      if (!current) return;
      const field = kind === "open" ? "open_notified" : "reply_notified";
      if (at <= current[field]) return;
      pushSignal({
        kind,
        title,
        detail,
        href: href ?? (kind === "open" ? "/sent" : "/conversations"),
      });
      markSignal(uid, kind, "notified", at);
    },
    [uid, pushSignal],
  );

  // First run on this browser adopts whatever already exists as seen, so a
  // page reload never re-announces old activity.
  useEffect(() => {
    if (!uid || readSignalMarks(uid)) return;
    writeSignalMarks(uid, emptySignalMarks());
  }, [uid]);

  const [badgeRefreshKey, setBadgeRefreshKey] = useState(0);
  useEffect(() => {
    const onRefreshed = () => setBadgeRefreshKey((k) => k + 1);
    window.addEventListener("os:data-refreshed", onRefreshed);
    window.addEventListener("os:counts-refresh", onRefreshed);
    return () => {
      window.removeEventListener("os:data-refreshed", onRefreshed);
      window.removeEventListener("os:counts-refresh", onRefreshed);
    };
  }, []);
  // Re-subscribing fetches fresh counts at once: after an approve/check
  // action (os:data-refreshed) and on every page change, not just the poll.
  useEffect(() => {
    if (!user?.uid) return;
    const unsub = subscribeBadgeCounts(user.uid, (next) => {
      setCounts({ review: next.review, replies: next.replies, followups: next.followups });
    });
    return () => unsub();
  }, [user?.uid, badgeRefreshKey]);

  const fetchAlerts = useCallback(async () => {
    if (!uid) return;
    try {
      const feed = await authedGet<AlertsFeedPayload>("/api/notifications/alerts");
      setAlertsFeed(feed);
      if (feed.latestOpenAt || feed.latestReplyAt) {
        setLatest((prev) => ({
          open: feed.latestOpenAt && feed.latestOpenAt > prev.open ? feed.latestOpenAt : prev.open,
          reply: feed.latestReplyAt && feed.latestReplyAt > prev.reply ? feed.latestReplyAt : prev.reply,
        }));
      }
      if (!alertsBaselineReadyRef.current) {
        alertsBaselineReadyRef.current = true;
        for (const item of feed.alerts) {
          knownAlertKeysRef.current.add(`${item.id}:${item.openCount}`);
        }
        if (feed.latestOpenAt) markSignal(uid, "open", "notified", feed.latestOpenAt);
        if (feed.latestReplyAt) markSignal(uid, "reply", "notified", feed.latestReplyAt);
        return;
      }

      for (const item of feed.alerts) {
        const key = `${item.id}:${item.openCount}`;
        if (knownAlertKeysRef.current.has(key)) continue;
        knownAlertKeysRef.current.add(key);
        if (item.read) continue;
        if (item.type === "email_opened") {
          announce(
            "open",
            item.timestamp,
            `${item.prospectName} opened your email`,
            `"${item.subject}"${item.openCount > 1 ? ` · ${item.openCount}×` : ""}`,
            item.href,
          );
        } else {
          announce(
            "reply",
            item.timestamp,
            `New reply from ${item.prospectName}`,
            item.snippet || item.subject,
            item.href,
          );
        }
      }
    } catch {
      /* non-blocking: alerts polling retries on next visible tick */
    }
  }, [uid, announce]);

  // Poll alerts every 180s only when visible (Vercel diet; was 90s).
  useEffect(() => {
    if (!uid) return;
    alertsBaselineReadyRef.current = false;
    knownAlertKeysRef.current = new Set();

    const tick = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void fetchAlerts();
    };
    tick();
    const timer = window.setInterval(tick, 180_000);
    // Rapid tab switching resumes at most once every 5 seconds.
    let lastResumeAt = 0;
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastResumeAt < 5_000) return;
      lastResumeAt = Date.now();
      void fetchAlerts();
    };
    const onRefreshed = () => void fetchAlerts();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("os:data-refreshed", onRefreshed);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("os:data-refreshed", onRefreshed);
    };
  }, [uid, fetchAlerts]);

  // Throttled (5 min) visible-tab Gmail reply sync — each sync is a
  // Gmail API sweep inside a billed function; replies still surface on
  // the 180s alerts poll and instantly on manual refresh. so genuine prospect replies
  // appear reliably without requiring manual clicks.
  useEffect(() => {
    if (!uid) return;
    const syncReplies = async () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      try {
        const res = await authedPost<{ newReplies?: number; bouncesDetected?: number }>(
          "/api/notifications/sync",
          {},
          { silent: true, attachWorkspace: true },
        );
        if ((res.newReplies ?? 0) > 0 || (res.bouncesDetected ?? 0) > 0) {
          void fetchAlerts();
          setRefreshKey((k) => k + 1);
          window.dispatchEvent(new Event("os:data-refreshed"));
        }
      } catch {
        /* non-blocking */
      }
    };
    const initialTimer = window.setTimeout(() => void syncReplies(), 4_000);
    const interval = window.setInterval(() => void syncReplies(), 300_000);
    let lastResumeAt = 0;
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastResumeAt < 5_000) return;
      lastResumeAt = Date.now();
      void syncReplies();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [uid, fetchAlerts]);

  const markAlertRead = useCallback(
    async (alert: UserAlertItem) => {
      const previous = alertsFeed;
      setAlertsFeed((prev) =>
        prev
          ? {
              ...prev,
              alerts: prev.alerts.map((a) => (a.id === alert.id ? { ...a, read: true } : a)),
              unreadCount: Math.max(0, prev.unreadCount - (alert.read ? 0 : 1)),
            }
          : prev,
      );
      try {
        await authedPost("/api/notifications/alerts", { action: "mark_read", alertId: alert.id }, { silent: true });
      } catch (err) {
        // Never fake it: restore the unread state and say so.
        setAlertsFeed(previous);
        toast.error("Could not mark that alert as read", errorMessage(err));
      }
    },
    [alertsFeed, toast],
  );

  const markAllAlertsRead = useCallback(async () => {
    const previous = alertsFeed;
    setAlertsFeed((prev) =>
      prev
        ? {
            ...prev,
            alerts: prev.alerts.map((a) => ({ ...a, read: true })),
            unreadCount: 0,
            lastReadAt: new Date().toISOString(),
          }
        : prev,
    );
    try {
      await authedPost("/api/notifications/alerts", { action: "mark_all_read" }, { silent: true });
    } catch (err) {
      setAlertsFeed(previous);
      toast.error("Could not mark alerts as read", errorMessage(err));
    }
  }, [alertsFeed, toast]);

  const handleSignOut = useCallback(async () => {
    try {
      await signOut();
    } catch (err) {
      toast.error("Sign out failed", `${errorMessage(err)} You are still signed in.`);
    }
  }, [signOut, toast]);

  // Re-read collapsed nav preference on mount.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      setCollapsed(window.localStorage.getItem(NAV_STATE_KEY) === "collapsed");
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  const toggleNav = () => {
    setCollapsed((current) => {
      const next = !current;
      window.localStorage.setItem(NAV_STATE_KEY, next ? "collapsed" : "expanded");
      return next;
    });
  };

  // Opening the screen that lists an activity marks it seen.
  useEffect(() => {
    if (!uid) return;
    const kind: SignalKind | null = pathname.startsWith("/sent")
      ? "open"
      : pathname.startsWith("/conversations")
        ? "reply"
        : null;
    if (!kind) return;
    const at = (kind === "open" ? latest.open : latest.reply) || new Date().toISOString();
    markSignal(uid, kind, "seen", at);
  }, [pathname, uid, latest.open, latest.reply]);

  const runSync = async () => {
    if (!workspaceToken) {
      const ok = await reconnectWorkspace();
      if (!ok) return;
    }
    setSyncing(true);
    const task = dock.start({
      title: "Syncing replies",
      detail: "Checking your inbox for new replies…",
      estimatedMs: 14_000,
    });
    try {
      const result = await runSyncBatch(user.uid, 15);
      const message = result.info || (result.processed ? `${result.processed} new repl${result.processed === 1 ? "y" : "ies"} synced.` : "Inbox is up to date.");
      if (result.errors.length && !result.processed) {
        toast.error("Sync failed", result.errors[0]);
      } else {
        toast.success("Inbox synced", message);
      }
      task.finish(result.errors.length && !result.processed ? "error" : "done", message);
      if (result.processed > 0) {
        setRefreshKey((k) => k + 1);
        window.dispatchEvent(new Event("os:data-refreshed"));
      }
    } catch (err) {
      const message = errorMessage(err);
      toast.error("Sync failed", message);
      task.finish("error", message);
    } finally {
      setSyncing(false);
    }
  };

  // Background pipeline: once per ten minutes per tab, pull new replies and send
  // anything already approved. Both respect the user's limits, window and
  // suppression list, so this only automates the clicks, never the policy.
  useEffect(() => {
    if (!user?.uid || !workspaceToken) return;
    const KEY = "os:auto-pipeline";
    let last = 0;
    try {
      last = Number(window.sessionStorage.getItem(KEY) ?? 0);
    } catch {
      last = 0;
    }
    if (Date.now() - last < 10 * 60 * 1000) return;
    try {
      window.sessionStorage.setItem(KEY, String(Date.now()));
    } catch {
      /* storage unavailable */
    }

    let cancelled = false;
    void (async () => {
      try {
        const sync = await runSyncBatch(user.uid, 10);
        if (cancelled) return;
        if (sync.processed > 0) {
          setRefreshKey((k) => k + 1);
          window.dispatchEvent(new Event("os:data-refreshed"));
        }
        const send = await runSendBatch(user.uid, undefined, 2);
        if (cancelled) return;
        if (send.processed > 0) {
          setRefreshKey((k) => k + 1);
          window.dispatchEvent(new Event("os:data-refreshed"));
        }
      } catch {
        // Background automation is best-effort; the manual buttons stay available.
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [user?.uid, workspaceToken]);

  const badgeFor = (href: string): number | null => {
    if (href === "/review") return counts.review || null;
    if (href === "/conversations") return counts.replies || null;
    if (href === "/follow-ups") return counts.followups || null;
    return null;
  };

  const unreadAlertsCount = alertsFeed?.unreadCount ?? 0;

  const displayName = user.displayName || user.email || "Signed in";
  const currentSection = NAV.flatMap((group) => group.items).find((item) =>
    item.href === "/" ? pathname === "/" : (pathname === item.href || pathname.startsWith(`${item.href}/`)),
  );

  // Concise phone header titles: one or two words, never a breadcrumb.
  const MOBILE_TITLES: Record<string, string> = {
    "/": "Knowrevo",
    "/leads": "Leads",
    "/review": "Review",
    "/campaigns": "Campaigns",
    "/research": "Research",
    "/growth-advisor": "Advisor",
    "/conversations": "Conversations",
    "/followups": "Follow-ups",
    "/follow-ups": "Follow-ups",
    "/sent": "Sent emails",
    "/analytics": "Analytics",
    "/knowledge": "Knowledge",
    "/integrations": "Integrations",
    "/settings": "Settings",
    "/sheets": "Sheets",
    "/help": "Help",
  };
  const mobileTitle =
    Object.entries(MOBILE_TITLES).find(([href]) =>
      href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`),
    )?.[1] ?? currentSection?.label ?? "Knowrevo";

  // Distraction-free onboarding wrapper (no header bar, no sidebar, no chatbot icon — zero flash on enter or exit).
  if (isOnboardingRoute) {
    return (
      <div
        style={{
          minHeight: "100dvh",
          background: "var(--canvas, var(--bg))",
          display: "flex",
          flexDirection: "column",
        }}
      >
        <div
          style={{
            display: "flex",
            justifyContent: "center",
            alignItems: "center",
            padding: "20px 16px 4px",
          }}
        >
          <BrandLockup tone="brand" size={24} />
        </div>
        <div style={{ flex: 1, paddingBottom: 40 }}>{children}</div>
      </div>
    );
  }

  // The admin console owns its own shell and is never behind onboarding.
  if (pathname.startsWith("/admin")) {
    return <>{children}</>;
  }

  if (onboardingError && !onboardingDone && !isOnboardingRoute) {
    return (
      <main className="page" style={{ maxWidth: 520, margin: "10vh auto", padding: 24 }}>
        <h1 style={{ fontSize: 22 }}>We could not check your setup</h1>
        <p className="hint">Your account and data are safe. This is a loading problem, not a sign that setup is unfinished.</p>
        <div className="row" style={{ gap: 8, flexWrap: "wrap", marginTop: 16 }}>
          <button type="button" className="btn btn-primary" onClick={() => { setOnboardingError(false); setOnboardingChecked(false); setOnboardingRetry((n) => n + 1); }}>Try again</button>
          <button type="button" className="btn" onClick={() => router.replace("/onboarding")}>Open setup</button>
          <button type="button" className="btn btn-ghost" onClick={() => void handleSignOut()}>Sign out</button>
        </div>
      </main>
    );
  }

  // Never flash dashboard chrome or chatbot before onboarding status is verified for new sign-ups.
  if (!onboardingChecked || !onboardingDone) {
    return <BrandLoader fullScreen />;
  }

  return (
    <div className="app" data-collapsed={collapsed ? "true" : "false"}>
      <aside className={`sidebar${open ? " open" : ""}`}>
        <div className="brand">
          {collapsed ? (
            <BrandMark tone="dark" size={22} className="brand-collapsed-mark" />
          ) : (
            <BrandLockup tone="dark" size={24} />
          )}
          <button
            className="sidebar-close"
            onClick={() => setOpen(false)}
            type="button"
            aria-label="Close navigation"
            title="Close menu"
          >
            <X size={15} />
          </button>
          <button
            className="sidebar-toggle"
            onClick={toggleNav}
            type="button"
            aria-label={collapsed ? "Expand navigation" : "Collapse navigation"}
            aria-expanded={!collapsed}
            title={collapsed ? "Expand menu" : "Collapse menu"}
          >
            <AnimatePresence mode="wait" initial={false}>
              <motion.span
                key={collapsed ? "open" : "close"}
                initial={{ rotate: -90, opacity: 0, scale: 0.75 }}
                animate={{ rotate: 0, opacity: 1, scale: 1 }}
                exit={{ rotate: 90, opacity: 0, scale: 0.75 }}
                transition={{ duration: 0.18, ease: "easeOut" }}
                style={{ display: "grid", placeItems: "center" }}
              >
                {collapsed ? <PanelLeftOpen size={14} /> : <PanelLeftClose size={14} />}
              </motion.span>
            </AnimatePresence>
          </button>
        </div>
        <nav className="nav" aria-label="Workspace" ref={navRef}>
          {NAV.map((group) => (
            <div key={group.group} role="group" aria-label={group.group}>
              <div className="nav-group-label">{group.group}</div>
              {group.items.map((item) => {
                const active =
                  pathname === item.href || (item.href !== "/" && pathname.startsWith(item.href));
                const count = badgeFor(item.href);
                const ItemIcon = item.icon;
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    className={`nav-link${active ? " active" : ""}`}
                    onClick={() => setOpen(false)}
                    title={collapsed ? item.label : undefined}
                    aria-label={count ? `${item.label}, ${count} waiting` : item.label}
                    aria-current={active ? "page" : undefined}
                    data-agent-nav={item.href}
                    data-tier={CORE_GROUPS.has(group.group) ? "core" : "supporting"}
                  >
                    {active && (
                      <span className="nav-pill" />
                    )}
                    <ItemIcon className="nav-icon" size={16} strokeWidth={1.7} aria-hidden="true" />
                    <span className="nav-text">{item.label}</span>
                    {count ? <span className="nav-count nav-badge">{count > 99 ? "99+" : count}</span> : null}
                  </Link>
                );
              })}
            </div>
          ))}
        </nav>
        <div className="sidebar-foot">
          {workspaceReady ? (
            workspaceCanSend === false ? (
              <button
                type="button"
                className="gmail-status"
                aria-label={`Gmail cannot send${connectedGoogleEmail ? ` from ${connectedGoogleEmail}` : ""}. Reconnect Gmail to grant send permission`}
                data-connected="false"
                onClick={() => void reconnectWorkspace(true)}
                title="Google is connected without send permission. Reconnect to grant it."
              >
                <span className="dot" aria-hidden="true" />
                <span className="gmail-status-copy">
                  <span>Gmail cannot send — reconnect</span>
                  {connectedGoogleEmail && <span className="gmail-status-email">{connectedGoogleEmail}</span>}
                </span>
              </button>
            ) : workspaceToken ? (
              <Link
                href={senderSummary?.warning ? "/settings#sender" : "/integrations"}
                className="gmail-status"
                aria-label={`${workspaceCanSend ? "Gmail connected" : "Google connected"}${connectedGoogleEmail ? ` as ${connectedGoogleEmail}` : ""}${senderSummary?.effectiveFrom ? `. Sending as ${senderSummary.effectiveFrom}` : senderSummary?.warning ? ". Sender not verified, sending blocked" : ""}. Manage connection in Integrations`}
                data-connected="true"
                title={
                  senderSummary?.warning
                    ? "Sender not verified — sending is blocked. Fix it in Settings → Sender identity"
                    : "Manage the Google connection in Integrations"
                }
              >
                <span className="dot" aria-hidden="true" />
                <span className="gmail-status-copy">
                  <span>{workspaceCanSend ? "Gmail connected" : "Google connected"}</span>
                  <span className="gmail-status-email">
                    {connectedGoogleEmail || "Connected account email unavailable"}
                  </span>
                  {senderSummary?.warning ? (
                    <span className="gmail-status-warn">Sender not verified — sending blocked</span>
                  ) : senderSummary?.effectiveFrom &&
                    senderSummary.effectiveFrom.toLowerCase() !== connectedGoogleEmail.toLowerCase() ? (
                    <span className="gmail-status-email">Sending as {senderSummary.effectiveFrom}</span>
                  ) : null}
                </span>
              </Link>
            ) : (
              <button
                type="button"
                className="gmail-status"
                aria-label="Connect Google"
                data-connected="false"
                onClick={() => void reconnectWorkspace()}
                title="Grant Google access to send email and sync replies."
              >
                <span className="dot" aria-hidden="true" />
                <span>Connect Google</span>
              </button>
            )
          ) : null}
          <div
            className="nav-link"
            title={collapsed ? displayName : undefined}
            style={{ width: "100%", cursor: "default" }}
          >
            <UserAvatar photoURL={user.photoURL} name={displayName} email={user.email} size={28} />
            <span className="nav-text" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {displayName}
            </span>
          </div>
        </div>
      </aside>

      <button
        className="sidebar-scrim"
        type="button"
        aria-label="Close navigation"
        tabIndex={open ? 0 : -1}
        onClick={() => setOpen(false)}
      />

      <div className="main" data-refresh={refreshKey} data-agent-page>
        <MobileHeader
          title={mobileTitle}
          brand={pathname === "/"}
          backHref={pathname === "/" ? undefined : "/"}
          end={
            <>
              <button
                type="button"
                className="m-icon-btn m-icon-btn-round btn-icon"
                onClick={() => void runSync()}
                disabled={syncing}
                aria-label={syncing ? "Syncing replies" : "Sync replies"}
              >
                <RefreshCw size={17} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="m-icon-btn m-icon-btn-round btn-icon"
                onClick={() => setMenuOpen(true)}
                aria-label="Open menu"
                aria-expanded={menuOpen}
              >
                <UserAvatar
                  photoURL={user.photoURL}
                  name={displayName}
                  email={user.email}
                  size={36}
                />
              </button>
            </>
          }
        />

        <header className="topbar desktop-only">
          <button
            className="topbar-burger"
            onClick={() => setOpen((v) => !v)}
            type="button"
            aria-label={open ? "Close navigation" : "Open navigation"}
            aria-expanded={open}
            title="Navigation"
          >
            <MenuIcon size={17} />
          </button>
          <div className="topbar-spacer" />
          <div className="topbar-actions">
            <div className="topbar-group" aria-label="Workspace actions">
            {!workspaceReady ? null : workspaceCanSend === false ? (
              <button
                className="btn btn-sm btn-primary"
                onClick={() => void reconnectWorkspace(true)}
                type="button"
                title="Google is connected without send permission. Reconnect to grant it."
              >
                <Plug size={13} aria-hidden="true" />
                <span className="topbar-collapse">Reconnect Gmail</span>
              </button>
            ) : workspaceToken ? null : (
              <button
                className="btn btn-sm btn-primary"
                onClick={() => void reconnectWorkspace()}
                type="button"
                title="Grant Google Sheets and Gmail access"
              >
                <Plug size={13} aria-hidden="true" />
                <span className="topbar-collapse">Connect Google</span>
              </button>
            )}
              <button
                className="btn btn-sm"
                onClick={() => void runSync()}
                disabled={syncing}
                type="button"
                aria-label={syncing ? "Syncing replies" : "Sync replies"}
                title="Sync replies from Gmail"
              >
                <RefreshCw size={13} aria-hidden="true" />
                <span className="topbar-collapse">{syncing ? "Syncing…" : "Sync"}</span>
              </button>
            </div>

            <span className="topbar-sep" aria-hidden="true" />

            <div className="topbar-group" aria-label="Preferences">
              <BackgroundJobsBar uid={uid} />

              <Menu
                label={`Notifications${unreadAlertsCount > 0 ? ` (${unreadAlertsCount})` : ""}`}
                panelClassName="menu-panel-notifications"
                trigger={
                  <>
                    <Bell size={16} aria-hidden="true" />
                    {unreadAlertsCount > 0 ? (
                      <span className="menu-count">{unreadAlertsCount > 99 ? "99+" : unreadAlertsCount}</span>
                    ) : null}
                  </>
                }
              >
                {(close) => (
                  <>
                    <div className="notif-head">
                      <span className="menu-heading" style={{ padding: 0 }}>
                        Notifications{unreadAlertsCount > 0 ? ` (${unreadAlertsCount})` : ""}
                      </span>
                      {unreadAlertsCount > 0 ? (
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          style={{ fontSize: 11, padding: "2px 6px" }}
                          onClick={() => void markAllAlertsRead()}
                        >
                          Mark all read
                        </button>
                      ) : null}
                    </div>
                    <MenuSeparator />
                    {(alertsFeed?.alerts.length ?? 0) === 0 ? (
                      <div className="tiny muted" style={{ padding: "10px 10px" }}>
                        No opens or replies in the last 7 days.
                      </div>
                    ) : (
                      alertsFeed!.alerts.slice(0, 12).map((alert) => (
                        <button
                          key={alert.id}
                          type="button"
                          className="notif-row"
                          data-unread={!alert.read ? "true" : "false"}
                          role="menuitem"
                          onClick={() => {
                            void markAlertRead(alert);
                            close();
                            router.push(alert.href);
                          }}
                        >
                          <span style={{ marginTop: 2, color: alert.type === "email_replied" ? "var(--ok)" : "var(--accent)" }}>
                            {alert.type === "email_opened" ? (
                              <Eye size={14} aria-hidden="true" />
                            ) : (
                              <MessageSquare size={14} aria-hidden="true" />
                            )}
                          </span>
                          <span style={{ minWidth: 0 }}>
                            <span className="notif-row-title" style={{ display: "block" }}>
                              {alert.type === "email_opened" ? (
                                <>
                                  <strong>{alert.prospectName}</strong> opened &lsquo;{alert.subject}&rsquo;
                                </>
                              ) : (
                                <>
                                  <strong>{alert.prospectName}</strong> replied:{" "}
                                  &lsquo;{(alert.snippet || alert.subject).slice(0, 65)}&rsquo;
                                </>
                              )}
                            </span>
                            <span className="notif-row-meta" style={{ display: "block" }}>
                              {relativeTimeLabel(alert.timestamp)}
                              {alert.type === "email_opened" && alert.openCount > 1 ? ` (${alert.openCount}×)` : ""}
                            </span>
                          </span>
                        </button>
                      ))
                    )}
                    <MenuSection label="Waiting on you" />
                    <MenuItem href="/review" onClick={close} hint={counts.review ? String(counts.review) : "—"}>
                      <CheckSquare size={14} aria-hidden="true" /> Drafts to review
                    </MenuItem>
                    <MenuItem href="/follow-ups" onClick={close} hint={counts.followups ? String(counts.followups) : "—"}>
                      <Clock size={14} aria-hidden="true" /> Follow-ups due
                    </MenuItem>
                  </>
                )}
              </Menu>

              <ThemeToggle compact />

              <Menu
                label="Account"
                trigger={
                  <UserAvatar
                    photoURL={user.photoURL}
                    name={displayName}
                    email={user.email}
                    size={28}
                  />
                }
                panelClassName="menu-panel-account"
              >
                {(close) => (
                  <>
                    <div className="menu-account">
                      <div className="row" style={{ gap: 10, alignItems: "center" }}>
                        <UserAvatar
                          photoURL={user.photoURL}
                          name={displayName}
                          email={user.email}
                          size={34}
                        />
                        <div style={{ minWidth: 0 }}>
                          <strong style={{ display: "block" }}>{displayName}</strong>
                          <span style={{ display: "block" }}>{user.email}</span>
                        </div>
                      </div>
                    </div>
                    <MenuSection label="Workspace" />
                    <MenuItem href="/settings" onClick={close}>
                      <Settings size={14} aria-hidden="true" /> Settings
                    </MenuItem>
                    <MenuItem href="/integrations" onClick={close}>
                      <Plug size={14} aria-hidden="true" /> Integrations
                    </MenuItem>
                    <MenuSeparator />
                    <MenuItem
                      tone="danger"
                      onClick={() => {
                        close();
                        void handleSignOut();
                      }}
                    >
                      <LogOut size={14} aria-hidden="true" /> Sign out
                    </MenuItem>
                  </>
                )}
              </Menu>
            </div>
          </div>
        </header>

        {workspaceIssue && (
          <div style={{ padding: "12px 28px 0" }}>
            <WorkspaceIssueNotice />
          </div>
        )}

        {announcements.length > 0 && (
          <div style={{ padding: "12px 28px 0" }} className="stack">
            {announcements.map((ann) => (
              <div key={ann.id} className="banner" data-tone={ann.tone}>
                <div className="row" style={{ justifyContent: "space-between", alignItems: "flex-start", gap: 10 }}>
                  <div>
                    <strong style={{ display: "block", fontSize: 13 }}>{ann.title}</strong>
                    <span className="tiny">{ann.message}</span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost btn-icon"
                    onClick={() => setDismissedAnnouncementIds((prev) => [...prev, ann.id])}
                    aria-label="Dismiss announcement"
                  >
                    <X size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        <PageMotion>{children}</PageMotion>
      </div>

      <button
        type="button"
        className="operator-fab"
        data-open={chatOpen ? "true" : "false"}
        onClick={() => setChatOpen((value) => !value)}
        aria-label={chatOpen ? "Close assistant" : "Open assistant"}
        aria-expanded={chatOpen}
        title={chatOpen ? "Close assistant" : "Assistant"}
      >
        {chatOpen ? <X size={20} aria-hidden="true" /> : <Bot size={22} aria-hidden="true" />}
        {!chatOpen && <span className="operator-fab-dot" aria-hidden="true" />}
      </button>

      <DashboardChat
        open={chatOpen}
        onClose={() => setChatOpen(false)}
        onDataMutated={() => setRefreshKey((k) => k + 1)}
      />

      <MobileTabBar
        reviewCount={counts.review}
        inboxCount={counts.replies}
        menuOpen={menuOpen}
        onMenu={() => setMenuOpen((value) => !value)}
      />

      <MobileMenuSheet
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        displayName={displayName}
        email={user.email}
        photoURL={user.photoURL}
        workspaceConnected={Boolean(workspaceToken) && workspaceCanSend !== false}
        workspaceEmail={connectedGoogleEmail || null}
        sendingAs={senderSummary?.effectiveFrom || null}
        senderWarning={Boolean(senderSummary?.warning)}
        syncing={syncing}
        onSync={() => void runSync()}
        onSignOut={() => void handleSignOut()}
        counts={counts}
      />

      {signals.length > 0 && (
        <div className="signal-stack" role="status" aria-live="polite">
          {signals.map((signal) => (
            <div key={signal.id} className="signal-toast" data-kind={signal.kind}>
              <span className="signal-toast-icon">
                {signal.kind === "open" ? <Eye size={14} /> : <MessageSquare size={14} />}
              </span>
              <div
                style={{ cursor: "pointer" }}
                onClick={() => {
                  setSignals((current) => current.filter((item) => item.id !== signal.id));
                  router.push(signal.href);
                }}
              >
                <strong>{signal.title}</strong>
                <span>{signal.detail}</span>
              </div>
              <button
                type="button"
                aria-label="Dismiss notification"
                onClick={() => setSignals((current) => current.filter((item) => item.id !== signal.id))}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
