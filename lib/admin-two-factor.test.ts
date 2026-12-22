import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { isAdminTwoFactorEnabled } from "./platform/admin-two-factor";

test("admin authenticator flag defaults off for testing", () => {
  assert.equal(isAdminTwoFactorEnabled({}), false);
  assert.equal(isAdminTwoFactorEnabled({ ADMIN_2FA_ENABLED: "" }), false);
  assert.equal(isAdminTwoFactorEnabled({ ADMIN_2FA_ENABLED: "false" }), false);
  assert.equal(isAdminTwoFactorEnabled({ ADMIN_2FA_ENABLED: "0" }), false);
  assert.equal(isAdminTwoFactorEnabled({ ADMIN_2FA_ENABLED: "off" }), false);
});

test("admin authenticator can be explicitly re-enabled by env", () => {
  for (const value of ["true", "TRUE", "1", "yes", "on"]) {
    assert.equal(isAdminTwoFactorEnabled({ ADMIN_2FA_ENABLED: value }), true);
  }
});

test("flag off bypasses sign-in challenge and confirm dialogs, not password/session", () => {
  const store = readFileSync("lib/platform/store-server.ts", "utf8");
  const auth = readFileSync("lib/platform/admin-auth.ts", "utf8");
  const session = readFileSync("app/api/admin/auth/session/route.ts", "utf8");
  const login = readFileSync("app/api/admin/auth/login/route.ts", "utf8");

  assert.match(store, /isAdminTwoFactorEnabled\(\) \? storedPolicy : "off"/);
  assert.match(auth, /readAdminSessionFromRequest/);
  assert.match(auth, /!isAdminTwoFactorEnabled\(\) \|\|/);
  assert.match(session, /challenge && !isAdminTwoFactorEnabled\(\)/);
  assert.match(login, /verifyAdminPassword/);
  assert.match(login, /authPolicy\.adminTwoFactor === "off"/);
});
