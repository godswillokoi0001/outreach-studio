import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const layout = readFileSync(new URL("../app/layout.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../app/mobile-final.css", import.meta.url), "utf8");

test("mobile final layer loads after redesign so desktop sizes cannot win on phones", () => {
  const redesign = layout.indexOf('import "./redesign.css"');
  const mobileFinal = layout.indexOf('import "./mobile-final.css"');
  assert.ok(redesign >= 0 && mobileFinal > redesign);
});

test("mobile layer is scoped to <=1023px and preserves desktop", () => {
  assert.match(css, /@media \(max-width: 1023px\)/);
  assert.match(css, /@media \(max-width: 760px\)/);
  assert.match(css, /@media \(max-width: 430px\)/);
  assert.match(css, /@media \(max-width: 380px\)/);
  assert.doesNotMatch(css, /@media \(min-width/);
});

test("phone controls are 44px and inputs are 16px", () => {
  assert.match(css, /min-height: 44px/);
  assert.match(css, /font-size: 16px/);
  assert.match(css, /\.m-icon-btn, \.m-icon-btn-round, \.m-back/);
});

test("stats are two-up and tables stack instead of 700px sideways", () => {
  assert.match(css, /grid-template-columns: repeat\(2, minmax\(0, 1fr\)\) !important/);
  assert.match(css, /min-width: 0 !important; width: 100%/);
  assert.match(css, /table:not\(\.kv-table\) tbody tr \{\s+display: block/);
});

test("campaigns, settings and drawers stack full-width on phones", () => {
  assert.match(css, /\.camp-layout \{ grid-template-columns: minmax\(0, 1fr\) !important/);
  assert.match(css, /\.st-layout, body \.settings-grid/);
  assert.match(css, /body \.modal, body \.dialog, body \.slide-over, body \.drawer, body \.review-drawer/);
  assert.match(css, /height: 100dvh/);
});

test("round2: floating layers have one bottom-stack order, no FAB collisions", () => {
  assert.match(css, /\.toast-stack \{[^}]*right: 72px; bottom: calc\(68px/);
  assert.match(css, /\.agent-mini \{[^}]*top: calc\(62px/);
  assert.match(css, /\.signal-stack \{[^}]*inset: calc\(134px/);
  assert.match(css, /\.st-savebar \{ bottom: calc\(68px[^}]*margin-right: 60px/);
});

test("round2: menus are viewport bottom sheets, never off the right edge", () => {
  assert.match(css, /\.action-menu, body \.menu-panel[^}]*position: fixed; left: 12px; right: 12px/);
  assert.match(css, /bottom: calc\(64px \+ env\(safe-area-inset-bottom\)\)/);
});

test("round2: one overlay z scale, FAB/tabbar hide under modals", () => {
  assert.match(css, /\.modal-backdrop, body \.slide-over-backdrop \{ z-index: 100; \}/);
  assert.match(css, /\.ai-block-backdrop \{ z-index: 120; \}/);
  assert.match(css, /body:has\(\.action-menu, \.menu-panel\) \.operator-fab/);
  assert.match(css, /\.bulk-bar, body \.selection-bar[^}]*top: calc\(62px/);
});
