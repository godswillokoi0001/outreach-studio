import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { decodeDisplayText } from "./display-text";
import { nextNavigableIndex } from "./keyboard-navigation";
import { createLatestRequestGuard } from "./latest-request";
import { countRewriteStudioItems } from "./email-rewrite";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("latest-request guard: only the newest reload may write state", () => {
  const guard = createLatestRequestGuard();
  const slowFirst = guard.begin();
  const manualRefresh = guard.begin();
  assert.equal(guard.isCurrent(slowFirst), false);
  assert.equal(guard.isCurrent(manualRefresh), true);
  guard.invalidate();
  assert.equal(guard.isCurrent(manualRefresh), false);
});

test("display text decodes mail entities without touching plain copy", () => {
  assert.equal(decodeDisplayText("Hartwell &amp; Coe"), "Hartwell & Coe");
  assert.equal(decodeDisplayText("Re: &quot;Hello&#39;s&quot; &mdash; caf&eacute;"), "Re: \"Hello's\" — café");
  assert.equal(decodeDisplayText("Fish & Chips"), "Fish & Chips");
  assert.equal(decodeDisplayText("&unknownentity; stays"), "&unknownentity; stays");
  assert.equal(decodeDisplayText("&amp;amp;"), "&");
  assert.equal(decodeDisplayText(null), "");
  assert.equal(decodeDisplayText("&#x1F600;"), "\u{1F600}");
});

test("keyboard navigation wraps, jumps, and skips disabled entries", () => {
  assert.equal(nextNavigableIndex("ArrowRight", 2, 3), 0);
  assert.equal(nextNavigableIndex("ArrowLeft", 0, 3), 2);
  assert.equal(nextNavigableIndex("Home", 2, 3), 0);
  assert.equal(nextNavigableIndex("End", 0, 3), 2);
  assert.equal(nextNavigableIndex("ArrowDown", 0, 3, (i) => i === 1, "vertical"), 2);
  assert.equal(nextNavigableIndex("Home", 2, 3, (i) => i === 0), 1);
  assert.equal(nextNavigableIndex("Tab", 0, 3), null);
  assert.equal(nextNavigableIndex("ArrowRight", 0, 0), null);
  assert.equal(nextNavigableIndex("ArrowRight", 0, 2, () => true), null);
});

test("studio counts: promote holds are blocked, buckets sum to total", () => {
  const counts = countRewriteStudioItems([
    { status: "rewritten", gatekeeperStatus: "passed" },
    { status: "rewritten", promoteHold: "Held: fix greeting" },
    { status: "rewritten", gatekeeperStatus: "held", gatekeeperReason: "Name?" },
    { status: "accepted" },
    { status: "skipped" },
    { status: "pending" },
    { status: "failed" },
  ]);
  assert.deepEqual(counts, {
    ready: 1, pending: 1, retry: 1, saved: 1, skipped: 1, blocked: 2, total: 7,
  });
  assert.equal(
    counts.ready + counts.pending + counts.retry + counts.saved + counts.skipped + counts.blocked,
    counts.total,
  );
});

test("tabs and menus are keyboard operable", () => {
  const hook = read("../components/ui/useTabListKeyboard.ts");
  assert.match(hook, /nextNavigableIndex/);
  assert.match(hook, /tabIndex: index === selectedIndex \? 0 : -1/);
  for (const file of ["../components/ui/MobileSafeTabs.tsx", "../components/ui/UnderlineTabs.tsx"]) {
    assert.match(read(file), /useTabListKeyboard/);
  }
  const actionBar = read("../components/ui/PageActionBar.tsx");
  assert.match(actionBar, /useMenuKeyboard/);
  assert.match(actionBar, /triggerRef\.current\?\.focus\(\)/);
  assert.match(actionBar, /event\.key === "Tab"/);
  const menu = read("../components/Menu.tsx");
  assert.match(menu, /aria-disabled/);
  assert.match(menu, /event\.key === "Tab"/);
});

test("reload races: scoped pages write state only for the latest request", () => {
  for (const file of [
    "../app/conversations/page.tsx",
    "../app/followups/page.tsx",
    "../app/knowledge/page.tsx",
    "../app/page.tsx",
    "../components/EmailRewriteWorkspace.tsx",
    "../lib/useGrowthAdvisor.ts",
  ]) {
    assert.match(read(file), /createLatestRequestGuard/, file);
    assert.match(read(file), /isCurrent\(token\)/, file);
  }
});

test("growth/knowledge stale-state traps stay fixed", () => {
  const growth = read("../lib/useGrowthAdvisor.ts");
  assert.match(growth, /savedProfile/);
  assert.match(growth, /discardProfileChanges/);
  assert.match(growth, /Promise\.allSettled/);
  assert.match(growth, /analysisClearedRef/);
  const page = read("../app/growth-advisor/page.tsx");
  assert.match(page, /discardProfileChanges\(\)/);
  assert.match(page, /loadError/);
  const knowledge = read("../app/knowledge/page.tsx");
  assert.match(knowledge, /structuredKbRef/);
  assert.match(knowledge, /sec\.content !== rewriteProposal\.current/);
  assert.match(knowledge, /entryIdRef\.current/);
});

test("rewrite studio header/pills/badge cannot disagree with rows", () => {
  const studio = read("../components/EmailRewriteWorkspace.tsx");
  assert.match(studio, /promoteHold: promoteHolds\[row\.messageId\]/);
  assert.match(studio, /counts\.saved/);
  assert.match(studio, /counts\.skipped/);
  assert.match(studio, /statusFilter === key/);
  assert.match(studio, /if \(workspace === null\) return;/);
  assert.match(studio, /Remove selected \(\{validSelectedQueueIds\.length\}\)/);
});

test("agent cursor is visible on phones and Stop is always reachable", () => {
  const css = read("../app/mobile-final.css");
  assert.match(css, /body \.agent-layer \{ display: block; \}/);
  assert.match(css, /agent-mini-stop/);
  assert.match(css, /chat-stop-btn/);
  const presence = read("../components/AgentPresence.tsx");
  assert.match(presence, /prefers-reduced-motion/);
  const chat = read("../components/DashboardChat.tsx");
  assert.match(chat, /chat-stop-btn/);
  assert.match(chat, /agent-mini-stop/);
});

test("mobile round 3: follow-up actions, subjects, sidebar, assistant header", () => {
  const css = read("../app/mobile-final.css");
  assert.match(css, /body \.followups-table \.row-actions \{\s+display: grid/);
  assert.match(css, /white-space: normal !important/);
  assert.match(css, /body \.inbox-thread-sub, body \.inbox-thread-snip/);
  assert.match(css, /-webkit-line-clamp: 2/);
  assert.match(css, /body \.sidebar \{\s+width: min\(320px, 88vw\)/);
  assert.match(css, /body \.chat-header-tools \.btn/);
  assert.match(css, /@media \(max-width: 900px\)/);
  const conversations = read("../app/conversations/page.tsx");
  assert.match(conversations, /decodeDisplayText\(row\.subject\)/);
});
