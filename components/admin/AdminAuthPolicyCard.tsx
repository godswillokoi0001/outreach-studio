"use client";

import { useCallback, useEffect, useState } from "react";
import { KeyRound, Loader2, ShieldCheck } from "lucide-react";
import { Badge, Banner, Card } from "@/components/ui";
import { adminFetch } from "./admin-client";

interface AuthPolicy {
  adminTwoFactor: "login_only" | "every_visit" | "off";
  loginMethods: "both" | "google_only" | "email_password_only";
  updatedAt: string;
}

const TWO_FACTOR_OPTIONS: { value: AuthPolicy["adminTwoFactor"]; label: string; hint: string }[] = [
  {
    value: "login_only",
    label: "Ask at Login Only (default)",
    hint: "Verify the authenticator once at sign-in, then trust this session for 7 days.",
  },
  {
    value: "every_visit",
    label: "Re-Verify Every Admin Visit",
    hint: "Strict mode: a fresh authenticator code is required for each new admin session.",
  },
  {
    value: "off",
    label: "Off (Password / Google Auth Only)",
    hint: "No authenticator challenge. Requires one final code confirmation to enable.",
  },
];

const LOGIN_METHOD_OPTIONS: { value: AuthPolicy["loginMethods"]; label: string; hint: string }[] = [
  { value: "both", label: "Both (default)", hint: "Google and email + password are both available." },
  { value: "google_only", label: "Google Only", hint: "Hides the email/password form and blocks password sign-in." },
  {
    value: "email_password_only",
    label: "Email & Password Only",
    hint: "Hides Continue with Google and rejects Google OAuth sign-ins.",
  },
];

export function AdminAuthPolicyCard({ isSuperAdmin }: { isSuperAdmin: boolean }) {
  const [policy, setPolicy] = useState<AuthPolicy | null>(null);
  const [twoFactor, setTwoFactor] = useState<AuthPolicy["adminTwoFactor"]>("login_only");
  const [loginMethods, setLoginMethods] = useState<AuthPolicy["loginMethods"]>("both");
  const [confirmationCode, setConfirmationCode] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await adminFetch<{ policy: AuthPolicy }>("/api/admin/auth/policy");
      setPolicy(res.policy);
      setTwoFactor(res.policy.adminTwoFactor);
      setLoginMethods(res.policy.loginMethods);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load the authentication policy.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const t = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(t);
  }, [load]);

  const save = async () => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      // Turning TOTP off needs one final proof of possession before it applies.
      if (policy?.adminTwoFactor !== "off" && twoFactor === "off") {
        if (!/^\d{6}$/.test(confirmationCode.replace(/\s+/g, ""))) {
          throw new Error("Enter your current 6-digit authenticator code to disable 2FA.");
        }
        await adminFetch("/api/admin/2fa", {
          method: "POST",
          body: { action: "reauth", code: confirmationCode.replace(/\s+/g, "") },
        });
      }
      const res = await adminFetch<{ policy: AuthPolicy }>("/api/admin/auth/policy", {
        method: "PATCH",
        body: {
          adminTwoFactor: twoFactor,
          loginMethods,
          ...(confirmationCode ? { confirmationCode } : {}),
        },
      });
      setPolicy(res.policy);
      setConfirmationCode("");
      setNotice("Authentication policy saved.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the authentication policy.");
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <Card title="Authentication Policy" sub="Loading current policy…">
        <div className="row tiny muted" style={{ gap: 8 }}>
          <Loader2 size={14} className="spin" /> Reading policy…
        </div>
      </Card>
    );
  }

  const dirty =
    policy !== null && (policy.adminTwoFactor !== twoFactor || policy.loginMethods !== loginMethods);

  return (
    <Card
      title="Authentication Policy"
      sub="Control how often admins are challenged for 2FA and which sign-in methods the workspace allows."
      actions={
        <Badge tone={policy?.adminTwoFactor === "off" ? "warn" : "ok"}>
          <ShieldCheck size={11} style={{ marginRight: 4 }} />
          {policy?.adminTwoFactor === "off"
            ? "2FA off"
            : policy?.adminTwoFactor === "every_visit"
              ? "Strict 2FA"
              : "2FA at login"}
        </Badge>
      }
    >
      {error && <Banner tone="bad">{error}</Banner>}
      {notice && <Banner tone="ok">{notice}</Banner>}
      {!isSuperAdmin && (
        <Banner tone="muted">Only a Super Admin can change these settings. They are read-only here.</Banner>
      )}

      <div className="stack" style={{ gap: 14 }}>
        <div className="stack" style={{ gap: 6 }}>
          <div className="strong tiny">Admin 2FA Policy</div>
          {TWO_FACTOR_OPTIONS.map((option) => (
            <label key={option.value} className="row" style={{ gap: 8, alignItems: "flex-start" }}>
              <input
                type="radio"
                name="admin-two-factor"
                value={option.value}
                checked={twoFactor === option.value}
                disabled={!isSuperAdmin}
                onChange={() => setTwoFactor(option.value)}
              />
              <span>
                <span className="tiny strong">{option.label}</span>
                <span className="tiny muted" style={{ display: "block" }}>
                  {option.hint}
                </span>
              </span>
            </label>
          ))}
          {policy?.adminTwoFactor !== "off" && twoFactor === "off" && (
            <label className="field">
              <span>Current 6-digit authenticator code</span>
              <input
                className="input"
                inputMode="numeric"
                value={confirmationCode}
                onChange={(e) => setConfirmationCode(e.target.value)}
                placeholder="123456"
                maxLength={6}
                aria-label="Authenticator code to confirm disabling 2FA"
              />
            </label>
          )}
        </div>

        <div className="stack" style={{ gap: 6 }}>
          <div className="strong tiny">Allowed Login Methods</div>
          {LOGIN_METHOD_OPTIONS.map((option) => (
            <label key={option.value} className="row" style={{ gap: 8, alignItems: "flex-start" }}>
              <input
                type="radio"
                name="login-methods"
                value={option.value}
                checked={loginMethods === option.value}
                disabled={!isSuperAdmin}
                onChange={() => setLoginMethods(option.value)}
              />
              <span>
                <span className="tiny strong">{option.label}</span>
                <span className="tiny muted" style={{ display: "block" }}>
                  {option.hint}
                </span>
              </span>
            </label>
          ))}
        </div>

        <div className="row" style={{ gap: 8 }}>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => void save()}
            disabled={!isSuperAdmin || saving || !dirty}
          >
            {saving ? <Loader2 size={13} className="spin" /> : <KeyRound size={13} />}
            {saving ? "Saving…" : "Save authentication policy"}
          </button>
          {policy?.updatedAt && (
            <span className="tiny muted">
              Last saved {new Date(policy.updatedAt).toLocaleString()}
            </span>
          )}
        </div>
      </div>
    </Card>
  );
}
