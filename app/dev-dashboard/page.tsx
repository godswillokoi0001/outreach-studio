"use client";

// Local design harness. Never reachable in a production build.
import { notFound } from "next/navigation";
import { useState } from "react";
import { DashboardView, type DashboardData } from "@/components/dashboard/DashboardView";
import { computeOnboardingCompleteness, DEFAULT_ONBOARDING_ANSWERS } from "@/lib/onboarding";

function dayKey(offset: number) {
  const date = new Date();
  date.setDate(date.getDate() - offset);
  return date.toISOString().slice(0, 10);
}

const sends = [
  { day: dayKey(12), c: 6 },
  { day: dayKey(11), c: 9 },
  { day: dayKey(10), c: 4 },
  { day: dayKey(9), c: 12 },
  { day: dayKey(8), c: 8 },
  { day: dayKey(7), c: 0 },
  { day: dayKey(6), c: 11 },
  { day: dayKey(5), c: 14 },
  { day: dayKey(4), c: 7 },
  { day: dayKey(3), c: 16 },
  { day: dayKey(2), c: 10 },
  { day: dayKey(1), c: 13 },
  { day: dayKey(0), c: 5 },
];

const opens = sends.flatMap((entry, index) =>
  Array.from({ length: Math.max(0, Math.round(entry.c * 0.55)) }).map((_, i) => ({
    id: `o-${index}-${i}`,
    message_id: `m-${index}-${i}`,
    lead_id: `l-${index}-${i}`,
    opened_at: `${entry.day}T09:${String(10 + i).padStart(2, "0")}:00.000Z`,
    user_agent: "Mozilla/5.0",
  })),
);

const populated = {
  leads: {
    total: 268,
    byStatus: { queued_research: 14, qualified: 96, sent: 88, replied: 21, disqualified: 9 },
    researched: 231,
    qualified: 142,
    disqualified: 9,
  },
  emails: { generated: 194, pending: 6, sent: 151, sentInitial: 120, sentFollowups: 31, failed: 3},
  replies: { total: 23, positive: 9, byType: { interested: 9, not_now: 8, not_interested: 6 } },
  followupsDue: 4,
  sends,
  campaigns: [
    { id: "c1", name: "Austin dental clinics", status: "running", leads: 84, sent: 61, pending: 4, replies: 11 },
    { id: "c2", name: "Houston church websites", status: "running", leads: 52, sent: 38, pending: 2, replies: 7 },
    { id: "c3", name: "Dallas law firms", status: "paused", leads: 41, sent: 12, pending: 0, replies: 2 },
    { id: "c4", name: "San Antonio studios", status: "completed", leads: 30, sent: 30, pending: 0, replies: 3 },
  ],
  activity: [
    { action: "email_sent", entity: "message", created_at: new Date(Date.now() - 12 * 60_000).toISOString(), detail: null },
    { action: "reply_received", entity: "reply", created_at: new Date(Date.now() - 74 * 60_000).toISOString(), detail: null },
    { action: "email_approved", entity: "message", created_at: new Date(Date.now() - 3 * 3_600_000).toISOString(), detail: null },
    { action: "research_completed", entity: "lead", created_at: new Date(Date.now() - 5 * 3_600_000).toISOString(), detail: null },
    { action: "leads_imported", entity: "lead", created_at: new Date(Date.now() - 26 * 3_600_000).toISOString(), detail: null },
    { action: "campaign_created", entity: "campaign", created_at: new Date(Date.now() - 50 * 3_600_000).toISOString(), detail: null },
  ],
  settings: { daily_limit: 120 },
  knowledgeEmpty: false,
  opens,
  sendWindow: { leadCount: 6, headline: "6 emails are ready for the next window", detail: "Sending resumes at 9:00 local time." },
  nextScheduledAt: new Date(Date.now() + 3 * 3_600_000).toISOString(),
  dueScheduledCount: 0,
  userTimeZone: "Europe/London",
  bestTime: { sentence: "Replies cluster around Tuesday mornings — 9 of 23 arrived before noon." },
} as unknown as DashboardData;

const empty = {
  leads: { total: 0, byStatus: {}, researched: 0, qualified: 0, disqualified: 0 },
  emails: { generated: 0, pending: 0, sent: 0, sentInitial: 0, sentFollowups: 0, failed: 0},
  replies: { total: 0, positive: 0, byType: {} },
  followupsDue: 0,
  sends: [],
  campaigns: [],
  activity: [],
  settings: { daily_limit: 200 },
  knowledgeEmpty: true,
  opens: [],
  sendWindow: { leadCount: 0, headline: "", detail: "" },
  nextScheduledAt: null,
  dueScheduledCount: 0,
  userTimeZone: "Europe/London",
  bestTime: null,
} as unknown as DashboardData;

export default function DevDashboardPage() {
  if (process.env.NODE_ENV === "production") notFound();
  const [variant] = useState(() =>
    typeof window === "undefined" ? "populated" : new URLSearchParams(window.location.search).get("state") ?? "populated",
  );
  const data = variant === "empty" ? empty : populated;
  const profile = computeOnboardingCompleteness(
    variant === "empty" ? DEFAULT_ONBOARDING_ANSWERS : { ...DEFAULT_ONBOARDING_ANSWERS, fullName: "Sam", roleTitle: "Designer" },
    null,
  );

  return (
    <div className="dev-shell">
      <div className="dev-rail" aria-hidden="true" />
      <main className="page">
      <DashboardView
        data={data}
        workspaceToken={variant === "empty" ? null : "token"}
        profile={profile}
        greeting="Good morning"
        firstName="Sam"
        todayLabel={new Date().toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })}
        onConnectGoogle={() => undefined}
        onSendDue={() => undefined}
        onClearActivity={() => undefined}
      />
      </main>
      <style>{`.dev-shell{display:flex;min-height:100vh}.dev-rail{width:248px;flex:0 0 248px;background:var(--sidebar)}@media(max-width:980px){.dev-rail{display:none}}`}</style>
    </div>
  );
}
