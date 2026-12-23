import assert from "node:assert/strict";
import test from "node:test";
import { normalizeSettingsPayload, settingsSaveMismatches, toSettings } from "./store";
import { buildSettingsPayload } from "./supabase";
import { DEFAULT_SETTINGS } from "./types";

test("opt-out footer toggle survives settings payload normalization", () => {
  const payload = normalizeSettingsPayload("owner-1", { include_opt_out_footer: true });
  assert.equal(payload.include_opt_out_footer, true);
  const off = normalizeSettingsPayload("owner-1", { include_opt_out_footer: false });
  assert.equal(off.include_opt_out_footer, false);
});

test("opt-out footer toggle survives the browser API payload allowlist", () => {
  assert.equal(buildSettingsPayload({ include_opt_out_footer: true }).include_opt_out_footer, true);
  assert.equal(buildSettingsPayload({ include_opt_out_footer: false }).include_opt_out_footer, false);
});

test("opt-out footer toggle survives reading stored settings back", () => {
  assert.equal(toSettings({ include_opt_out_footer: true }).include_opt_out_footer, true);
  assert.equal(toSettings({ include_opt_out_footer: false }).include_opt_out_footer, false);
  assert.equal(toSettings({}).include_opt_out_footer, true, "missing opt-out setting defaults ON");
});

test("every Settings field survives normalize + API payload mapping", () => {
  const payload = normalizeSettingsPayload("owner-1", { ...DEFAULT_SETTINGS });
  const apiPayload = buildSettingsPayload(payload);
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    assert.ok(key in payload, `${key} dropped by normalizeSettingsPayload`);
    assert.ok(key in apiPayload, `${key} dropped by buildSettingsPayload`);
  }
});

test("settings save verification flags a reverted opt-out toggle", () => {
  const requested = normalizeSettingsPayload("owner-1", { include_opt_out_footer: true });
  const saved = toSettings({ ...requested, include_opt_out_footer: false });
  assert.deepEqual(settingsSaveMismatches(requested, saved), ["include_opt_out_footer"]);
});

test("settings save verification passes when stored values match", () => {
  const requested = normalizeSettingsPayload("owner-1", {
    include_opt_out_footer: true,
    daily_limit: 123,
  });
  const saved = toSettings({ ...requested, ai_api_key: "", ai_providers: "" });
  assert.deepEqual(settingsSaveMismatches(requested, saved), []);
});
