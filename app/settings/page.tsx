"use client";

import { BrandLoader } from "@/components/BrandLoader";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { BookOpen, Camera, KeyRound, RotateCcw, Trash2 } from "lucide-react";
import { useAuth } from "@/components/AuthProvider";
import { PasswordStrengthInput } from "@/components/PasswordStrengthInput";
import { UserAvatar } from "@/components/UserAvatar";
import { Badge, Banner, Card, Empty, Field, Stat, Toggle } from "@/components/ui";
import { useConfirm, useToast } from "@/components/Feedback";
import { authedPost, errorMessage } from "@/lib/client";
import { evaluatePasswordStrength } from "@/lib/password-policy";
import {
  addSuppression,
  deleteAllUserProfileAndKnowledgeData,
  getSettings,
  listSuppressions,
  removeSuppression,
  saveSettings,
} from "@/lib/store";
import { fmtDate } from "@/lib/format";
import { assessSenderIdentity, describeEffectiveSender } from "@/lib/gmail-sender";
import {
  SenderIdentityDetails,
  refreshSenderIdentity,
  type SenderIdentityInfo,
} from "@/components/SenderIdentity";
import { DEFAULT_SETTINGS, type Settings, type Suppression } from "@/lib/types";
import { AiProviderSettingsCard } from "@/components/AiProviderSettingsCard";
import { ResponsiveDataList } from "@/components/ui/ResponsiveDataList";
import { WorkspaceHeader } from "@/components/ui/WorkspaceHeader";
import { EMAIL_TEMPLATE_OPTIONS, buildOutgoingEmailHtml, normalizeEmailTemplate } from "@/lib/email-template";
import { ClearActivityModal } from "@/components/ClearActivityModal";
import {
  OPERATOR_MEMORY_CHANGED,
  clearOperatorMemory,
  loadOperatorMemory,
} from "@/lib/operator-memory";

const DEVELOPER_MODE_KEY = "os:developer-mode";

/** Gmail "Send mail as" state for the connected account (server-checked). */
type SendAsInfo = SenderIdentityInfo;

/** Grouped side navigation. Order matches the cards on the page. */
const SETTINGS_NAV: { group: string; items: { id: string; label: string }[] }[] = [
  {
    group: "Account",
    items: [
      { id: "profile", label: "Profile" },
      { id: "sign-in", label: "Sign-in" },
      { id: "google", label: "Google connection" },
    ],
  },
  {
    group: "Email",
    items: [
      { id: "sender", label: "Sender identity" },
      { id: "footer", label: "Footer and signature" },
      { id: "sending", label: "Sending rules" },
      { id: "suppression", label: "Suppression list" },
    ],
  },
  {
    group: "Workspace",
    items: [
      { id: "ai-engine", label: "AI engine" },
      { id: "operator", label: "Operator" },
      { id: "knowledge-base", label: "Knowledge base" },
    ],
  },
  {
    group: "Data",
    items: [
      { id: "data", label: "Your data" },
      { id: "danger-zone", label: "Danger zone" },
    ],
  },
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function subscribeDeveloperMode(onChange: () => void) {
  window.addEventListener(DEVELOPER_MODE_KEY, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(DEVELOPER_MODE_KEY, onChange);
    window.removeEventListener("storage", onChange);
  };
}

function readDeveloperMode(): boolean {
  try {
    return window.localStorage.getItem(DEVELOPER_MODE_KEY) === "true";
  } catch {
    return false;
  }
}

const SEND_DAY_OPTIONS = [
  { value: 1, label: "Mon" },
  { value: 2, label: "Tue" },
  { value: 3, label: "Wed" },
  { value: 4, label: "Thu" },
  { value: 5, label: "Fri" },
  { value: 6, label: "Sat" },
  { value: 7, label: "Sun" },
] as const;

function parseSendDays(value: string): number[] {
  return value
    .split(",")
    .map((part) => Number(part.trim()))
    .filter((day) => day >= 1 && day <= 7);
}

function hourLabel(hour: number): string {
  return `${String(hour).padStart(2, "0")}:00`;
}

function utcOffsetLabel(minutes: number): string {
  if (minutes === 0) return "UTC (no offset)";
  const sign = minutes > 0 ? "+" : "−";
  const abs = Math.abs(minutes);
  const hours = Math.floor(abs / 60);
  const mins = abs % 60;
  return `UTC${sign}${hours}${mins ? `:${String(mins).padStart(2, "0")}` : ""}`;
}

/** Every whole/half hour offset, plus the saved value if it is unusual. */
function utcOffsetOptions(current: number): number[] {
  const options: number[] = [];
  for (let minutes = -720; minutes <= 840; minutes += 30) options.push(minutes);
  if (!options.includes(current)) options.push(current);
  return options.sort((a, b) => a - b);
}

export default function SettingsPage() {
  const { user, patchUserLocal, workspaceToken, workspaceEmail, workspaceCanSend, reconnectWorkspace } = useAuth();
  const confirmDialog = useConfirm();
  const toast = useToast();
  const avatarFileRef = useRef<HTMLInputElement | null>(null);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const developerMode = useSyncExternalStore(subscribeDeveloperMode, readDeveloperMode, () => false);
  const [form, setForm] = useState<Settings>(DEFAULT_SETTINGS);
  // Last saved snapshot: drives the sticky save bar and Discard.
  const [savedForm, setSavedForm] = useState<Settings | null>(null);
  const [activeSection, setActiveSection] = useState("profile");
  const [suppressions, setSuppressions] = useState<Suppression[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [reason, setReason] = useState("");
  const [sendAsInfo, setSendAsInfo] = useState<SendAsInfo | null>(null);
  const [sendAsLoading, setSendAsLoading] = useState(false);
  const [sendAsLoadError, setSendAsLoadError] = useState<string | null>(null);
  const [memoryStats, setMemoryStats] = useState<{ count: number; bytes: number; lastAt: number } | null>(null);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [clearingMemory, setClearingMemory] = useState(false);
  const [suppressionError, setSuppressionError] = useState<string | null>(null);
  const [suppressionBusy, setSuppressionBusy] = useState<string | null>(null);
  const [reconnectBusy, setReconnectBusy] = useState(false);
  const [dangerBusy, setDangerBusy] = useState(false);
  const [clearActivityOpen, setClearActivityOpen] = useState(false);

  const changeDeveloperMode = (on: boolean) => {
    try {
      window.localStorage.setItem(DEVELOPER_MODE_KEY, on ? "true" : "false");
      window.dispatchEvent(new Event(DEVELOPER_MODE_KEY));
    } catch {
      toast.error("Developer mode was not changed", "This browser blocked saving the preference.");
      return;
    }
    toast.info(
      on ? "Developer mode enabled" : "Developer mode disabled",
      on ? "The Developer option now appears in the operator's mode switch." : "The operator keeps Chat and Agent only.",
    );
  };

  const loadSettings = useCallback(async () => {
    try {
      const settings = await getSettings(user.uid);
      setForm(settings);
      setSavedForm(settings);
      setFailure(null);
    } catch (err) {
      // Keep savedForm null: the form stays gated so defaults are never
      // edited or saved over the real settings.
      setFailure(errorMessage(err));
    } finally {
      setLoading(false);
    }
    // A suppression hiccup must not hide settings that did load, but it must
    // not look like an empty list either.
    try {
      const sup = await listSuppressions(user.uid);
      setSuppressions(sup);
      setSuppressionError(null);
    } catch (err) {
      setSuppressionError(errorMessage(err));
    }
  }, [user.uid]);

  useEffect(() => {
    const timer = window.setTimeout(() => void loadSettings(), 0);
    return () => window.clearTimeout(timer);
  }, [loadSettings]);

  // Which addresses Gmail will really send from on the connected account.
  // Without this, a typed sending address could look saved while Gmail
  // silently sends as the connected account instead.
  const fetchSendAsInfo = () =>
    authedPost<SendAsInfo>(
      "/api/workspace/gmail",
      { action: "sendAs" },
      { requireWorkspace: true, silent: true },
    );

  const loadSendAs = async () => {
    if (!workspaceToken) return;
    setSendAsLoading(true);
    try {
      setSendAsInfo(await fetchSendAsInfo());
      setSendAsLoadError(null);
    } catch (err) {
      setSendAsInfo(null);
      setSendAsLoadError(errorMessage(err));
    } finally {
      setSendAsLoading(false);
    }
  };

  useEffect(() => {
    if (!workspaceToken) return;
    let active = true;
    void (async () => {
      try {
        const info = await fetchSendAsInfo();
        if (!active) return;
        setSendAsInfo(info);
        setSendAsLoadError(null);
      } catch (err) {
        if (!active) return;
        setSendAsInfo(null);
        setSendAsLoadError(errorMessage(err));
      } finally {
        if (active) setSendAsLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [workspaceToken]);

  // Memory numbers come from the real rows, so the count and size are what the
  // operator actually remembers — not a guess. The panel updates after any save
  // or clear, lightly debounced so a streaming reply is not a read per token.
  useEffect(() => {
    let active = true;
    let timer: number | null = null;
    const refresh = async () => {
      try {
        const records = await loadOperatorMemory(user.uid);
        if (!active) return;
        const bytes = records.reduce(
          (total, record) => total + new TextEncoder().encode(JSON.stringify(record)).length,
          0,
        );
        setMemoryStats({
          count: records.length,
          bytes,
          lastAt: records.reduce((latest, record) => Math.max(latest, record.updatedAt), 0),
        });
        setMemoryError(null);
      } catch (err) {
        if (active) setMemoryError(errorMessage(err));
      }
    };
    void refresh();
    const onChange = () => {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => void refresh(), 1200);
    };
    window.addEventListener(OPERATOR_MEMORY_CHANGED, onChange);
    return () => {
      active = false;
      if (timer) window.clearTimeout(timer);
      window.removeEventListener(OPERATOR_MEMORY_CHANGED, onChange);
    };
  }, [user.uid]);

  const set = <K extends keyof Settings>(key: K, value: Settings[K]) =>
    setForm((prev) => ({ ...prev, [key]: value }));

  const save = async () => {
    if (!savedForm) {
      toast.error("Settings have not loaded yet", "Wait for them to load, or refresh, so defaults are not saved over your real settings.");
      return;
    }
    // Say what is wrong here instead of letting the store silently clamp a
    // value and then reporting "Settings saved" for rules that never applied.
    const problems: string[] = [];
    if (!Number.isFinite(form.daily_limit) || form.daily_limit < 1 || form.daily_limit > 500)
      problems.push("Daily send limit must be between 1 and 500 emails.");
    if (!Number.isFinite(form.campaign_limit) || form.campaign_limit < 1 || form.campaign_limit > 500)
      problems.push("Campaign send limit must be between 1 and 500 emails.");
    if (!Number.isFinite(form.interval_seconds) || form.interval_seconds < 30 || form.interval_seconds > 900)
      problems.push("Gap between emails must be between 30 seconds and 15 minutes (900 seconds).");
    if (form.send_window_end <= form.send_window_start)
      problems.push("Sending must end after it starts — check the start and end times.");
    if (parseSendDays(form.send_days).length === 0)
      problems.push("Pick at least one sending day.");
    if (!Number.isFinite(form.followup_days) || form.followup_days < 1 || form.followup_days > 30)
      problems.push("Default follow-up gap must be between 1 and 30 days.");
    if (!Number.isFinite(form.min_score) || form.min_score < 0 || form.min_score > 100)
      problems.push("Default minimum score must be between 0 and 100.");
    if (form.sender_email.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.sender_email.trim()))
      problems.push("Sending address does not look like an email address.");
    if (problems.length > 0) {
      setFailure(problems.join(" "));
      toast.error("Settings were not saved", problems[0]);
      return;
    }
    setBusy(true);
    setFailure(null);
    try {
      const saved = await saveSettings(user.uid, form);
      setForm(saved);
      setSavedForm(saved);
      // Effective sender may have changed: refresh sidebar/Integrations
      // identity displays and this page's saved-sender assessment.
      refreshSenderIdentity();
      void loadSendAs();
      toast.success("Settings saved", "Your sending rules are in effect.");
    } catch (err) {
      const message = errorMessage(err);
      setFailure(message);
      toast.error("Settings were not saved", message);
    } finally {
      setBusy(false);
    }
  };

  const block = async () => {
    if (suppressionBusy || suppressionError) return;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setFailure("Enter a valid email address to suppress it.");
      return;
    }
    setFailure(null);
    setSuppressionBusy("add");
    try {
      await addSuppression(user.uid, email, reason || "Added manually");
      setEmail("");
      setReason("");
      setSuppressions(await listSuppressions(user.uid));
      setSuppressionError(null);
      toast.success("Address suppressed", "It will never be contacted.");
    } catch (err) {
      const message = errorMessage(err);
      setFailure(message);
      toast.error("Could not suppress that address", message);
    } finally {
      setSuppressionBusy(null);
    }
  };

  const unblock = async (value: string) => {
    if (suppressionBusy) return;
    const ok = await confirmDialog({
      title: `Allow contact with ${value} again?`,
      message: "The address is removed from the suppression list and can be emailed again.",
      confirmLabel: "Allow contact",
      tone: "info",
    });
    if (!ok) return;
    setFailure(null);
    setSuppressionBusy(value);
    try {
      await removeSuppression(user.uid, value);
      setSuppressions(await listSuppressions(user.uid));
      setSuppressionError(null);
      toast.success("Contact allowed again", value);
    } catch (err) {
      const message = errorMessage(err);
      setFailure(message);
      toast.error("Could not update the suppression list", message);
    } finally {
      setSuppressionBusy(null);
    }
  };

  const clearMemory = async () => {
    const ok = await confirmDialog({
      title: "Clear the operator's memory?",
      message:
        "Every saved conversation, message and action log is deleted from your account. The operator will not remember any of it. This cannot be undone.",
      confirmLabel: "Clear memory",
      tone: "bad",
    });
    if (!ok) return;
    setClearingMemory(true);
    setMemoryError(null);
    try {
      await clearOperatorMemory(user.uid);
      setMemoryStats({ count: 0, bytes: 0, lastAt: 0 });
      toast.success("Operator memory cleared", "The operator no longer remembers earlier conversations.");
    } catch (err) {
      const message = errorMessage(err);
      setMemoryError(message);
      toast.error("Could not clear operator memory", message);
    } finally {
      setClearingMemory(false);
    }
  };

  const handleAvatarUpload = async (file: File | null) => {
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      toast.error("Invalid image", "Please choose a PNG, JPG, or WebP file.");
      return;
    }
    if (file.size > 500_000) {
      toast.error("Image too large", "Please choose an image under 500 KB.");
      return;
    }
    setAvatarBusy(true);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ""));
        reader.onerror = () => reject(new Error("Could not read file."));
        reader.readAsDataURL(file);
      });
      const res = await authedPost<{ photoURL: string | null; avatarSource: "google" | "custom" }>(
        "/api/account/avatar",
        { action: "upload", dataUrl },
      );
      patchUserLocal({ photoURL: res.photoURL, avatarSource: res.avatarSource });
      toast.success("Profile picture updated");
    } catch (err) {
      toast.error("Upload failed", errorMessage(err));
    } finally {
      setAvatarBusy(false);
    }
  };

  const handleResetAvatarToGoogle = async () => {
    setAvatarBusy(true);
    try {
      const res = await authedPost<{ photoURL: string | null; avatarSource: "google" | "custom" }>(
        "/api/account/avatar",
        { action: "reset_google" },
      );
      patchUserLocal({ photoURL: res.photoURL, avatarSource: res.avatarSource });
      toast.success("Restored Google profile picture");
    } catch (err) {
      toast.error("Reset failed", errorMessage(err));
    } finally {
      setAvatarBusy(false);
    }
  };

  const handleSavePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    const assessment = evaluatePasswordStrength(newPassword);
    if (!assessment.valid) {
      setPasswordError(assessment.error || "Password requirements not met.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError("Passwords do not match.");
      return;
    }
    setPasswordBusy(true);
    setPasswordError(null);
    try {
      await authedPost("/api/account/password", {
        action: user.hasPassword ? "change" : "create_initial",
        currentPassword: user.hasPassword ? currentPassword : undefined,
        newPassword,
        confirmPassword,
      });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      patchUserLocal({ hasPassword: true });
      toast.success("Password updated", "You can sign in anytime with email and password or Google.");
    } catch (err) {
      setPasswordError(errorMessage(err));
    } finally {
      setPasswordBusy(false);
    }
  };

  // Highlight the topmost section that has scrolled past the header line.
  // (An IntersectionObserver band lagged one section behind: a section only
  // "entered" once it reached the band, long after its heading was on top.)
  useEffect(() => {
    const ids = SETTINGS_NAV.flatMap((group) => group.items.map((item) => item.id));
    let frame = 0;
    const update = () => {
      frame = 0;
      const line = 96; // sticky header + breathing room
      let best: string | null = null;
      let bestTop = -Infinity;
      for (const id of ids) {
        const el = document.getElementById(id);
        if (!el) continue;
        const top = el.getBoundingClientRect().top;
        // Profile and Sign-in sit side by side at the same top: the earliest
        // in nav order wins, so only a clearly lower section replaces it.
        if (top <= line && top > bestTop + 4) {
          best = id;
          bestTop = top;
        }
      }
      setActiveSection(best ?? ids[0]);
    };
    const onScroll = () => {
      if (!frame) frame = window.requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
    };
  }, [loading]);

  const dirty = savedForm !== null && JSON.stringify(form) !== JSON.stringify(savedForm);
  const settingsReady = savedForm !== null;
  const sendAsBusy = sendAsLoading || Boolean(workspaceToken && !sendAsInfo && !sendAsLoadError);

  // Live sender-identity check for the address currently in the form,
  // assessed against the alias list Gmail returned for this account.
  const connectedSenderEmail = (workspaceToken ? sendAsInfo?.connectedEmail : null) || workspaceEmail || "";
  const senderAssessment = workspaceToken && sendAsInfo
    ? assessSenderIdentity({
        configured: form.sender_email,
        connectedEmail: connectedSenderEmail,
        aliases: sendAsInfo.aliases,
      })
    : null;
  const verifiedAliases = (workspaceToken ? sendAsInfo?.aliases ?? [] : []).filter(
    (alias) => !alias.isPrimary && alias.verificationStatus === "accepted",
  );
  const pendingAliases = (workspaceToken ? sendAsInfo?.aliases ?? [] : []).filter(
    (alias) => !alias.isPrimary && alias.verificationStatus === "pending",
  );
  const typedSender = form.sender_email.trim();
  const senderSelectValue =
    !typedSender || typedSender.toLowerCase() === connectedSenderEmail.toLowerCase()
      ? ""
      : (verifiedAliases.find((alias) => alias.email.toLowerCase() === typedSender.toLowerCase())?.email ??
        "__custom__");
  const senderLooksComplete = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(typedSender);
  // Effective sender from the SAVED settings (server assessment), distinct
  // from the live preview of an unsaved typed address.
  const savedSenderSummary =
    workspaceToken && sendAsInfo
      ? describeEffectiveSender(sendAsInfo.assessment, workspaceEmail)
      : null;
  const senderUnsaved = savedForm !== null && form.sender_email !== savedForm.sender_email;

  return (
    <main className="page">
      <style>{`
        .st-layout{display:grid;grid-template-columns:208px minmax(0,1fr);gap:28px;align-items:start}
        .st-nav{position:sticky;top:76px;display:flex;flex-direction:column;gap:2px}
        .st-nav-group{font-size:10.5px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--faint);padding:14px 10px 4px}
        .st-nav-group:first-child{padding-top:2px}
        .st-nav a{display:flex;align-items:center;min-height:34px;padding:6px 10px;border-radius:var(--radius-sm);font-size:13.5px;font-weight:500;color:var(--ink-2);text-decoration:none}
        .st-nav a:hover{background:var(--surface-sunken);color:var(--ink)}
        .st-nav a[aria-current="true"]{background:var(--accent-soft);color:var(--accent-ink);font-weight:650}
        .st-savebar{position:sticky;bottom:16px;z-index:40;display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-top:16px;padding:12px 16px;background:var(--surface);border:1px solid var(--line-strong);border-radius:var(--radius-lg);box-shadow:var(--shadow-menu)}
        @media(max-width:900px){
          .st-layout{grid-template-columns:minmax(0,1fr);gap:14px}
          .st-nav{position:static;flex-direction:row;overflow-x:auto;scrollbar-width:none;padding-bottom:8px;border-bottom:1px solid var(--line)}
          .st-nav::-webkit-scrollbar{display:none}
          .st-nav-group{display:none}
          .st-nav a{flex:0 0 auto;white-space:nowrap}
          .st-savebar{bottom:84px}
        }
      `}</style>
      <WorkspaceHeader
        eyebrow="Setup"
        title="Settings"
        summary="Your profile, sending identity and the rules every email follows."
      />

      <div className="st-layout">
        <nav className="st-nav settings-nav" aria-label="Settings sections">
          {SETTINGS_NAV.map((group) => (
            <div key={group.group} style={{ display: "contents" }}>
              <div className="st-nav-group" aria-hidden="true">{group.group}</div>
              {group.items.map((item) => (
                <a
                  key={item.id}
                  href={`#${item.id}`}
                  aria-current={activeSection === item.id ? "true" : undefined}
                  onClick={() => setActiveSection(item.id)}
                >
                  {item.label}
                </a>
              ))}
            </div>
          ))}
        </nav>

      <div className="stack">
        {failure && (
          <Banner tone="bad">
            <div className="row" style={{ justifyContent: "space-between", width: "100%", gap: 10, flexWrap: "wrap" }}>
              <span>{failure}{!settingsReady ? " Sender, footer and sending rules stay locked until your real settings load." : ""}</span>
              {!settingsReady && (
                <button type="button" className="btn btn-sm" disabled={loading} onClick={() => { setLoading(true); void loadSettings(); }}>
                  {loading ? "Retrying…" : "Retry"}
                </button>
              )}
            </div>
          </Banner>
        )}
        {loading && <BrandLoader />}

        <div className="grid grid-2 settings-top" style={{ gap: 14 }}>
          <Card id="profile" title="Profile picture" sub="Shown in header, sidebar, onboarding and chat.">
            <div className="row" style={{ gap: 14, alignItems: "center", flexWrap: "wrap" }}>
              <UserAvatar
                photoURL={user.photoURL}
                name={user.displayName}
                email={user.email}
                size={60}
              />
              <div className="stack" style={{ gap: 6, flex: 1 }}>
                <div className="strong">{user.displayName || user.email}</div>
                <div className="tiny muted">
                  Source: {user.avatarSource === "custom" ? "Custom upload" : "Google account"}
                </div>
                <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                  <input
                    ref={avatarFileRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    style={{ display: "none" }}
                    onChange={(e) => {
                      const f = e.target.files?.[0] ?? null;
                      void handleAvatarUpload(f);
                      e.target.value = "";
                    }}
                  />
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={avatarBusy}
                    onClick={() => avatarFileRef.current?.click()}
                  >
                    <Camera size={13} />
                    {avatarBusy ? "Saving…" : "Upload picture"}
                  </button>
                  {user.googlePhotoURL && user.avatarSource === "custom" && (
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      disabled={avatarBusy}
                      onClick={() => void handleResetAvatarToGoogle()}
                    >
                      <RotateCcw size={13} />
                      Use Google picture
                    </button>
                  )}
                </div>
              </div>
            </div>
          </Card>

          <Card
            id="sign-in"
            title={user.hasPassword ? "Change password" : "Set password"}
            sub={
              user.hasPassword
                ? "Sign in with email & password in addition to Google."
                : "You sign in with Google, so no password is needed. Set one only if you also want email & password sign-in."
            }
          >
            <form onSubmit={(e) => void handleSavePassword(e)} className="stack" style={{ gap: 10 }}>
              {passwordError && <Banner tone="bad">{passwordError}</Banner>}
              {user.hasPassword && (
                <Field label="Current password">
                  <input
                    className="input"
                    type="password"
                    autoComplete="current-password"
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                    placeholder="Enter current password"
                  />
                </Field>
              )}
              <PasswordStrengthInput
                password={newPassword}
                confirmPassword={confirmPassword}
                onPasswordChange={setNewPassword}
                onConfirmPasswordChange={setConfirmPassword}
                passwordLabel={user.hasPassword ? "New password" : "Create password"}
              />
              <div>
                <button type="submit" className="btn btn-primary btn-sm" disabled={passwordBusy}>
                  <KeyRound size={13} />
                  {passwordBusy ? "Updating…" : user.hasPassword ? "Change password" : "Set password"}
                </button>
              </div>
            </form>
          </Card>
        </div>

        <Card
          id="google"
          title="Google connection"
          sub="Gmail sending and Sheets access. Managed in full on the Integrations page."
          actions={
            !workspaceToken ? (
              <Badge tone="warn">Not connected</Badge>
            ) : workspaceCanSend === false ? (
              <Badge tone="bad">Gmail cannot send</Badge>
            ) : workspaceCanSend === true ? (
              <Badge tone="ok">Connected · can send</Badge>
            ) : (
              <Badge tone="warn">Send permission not verified</Badge>
            )
          }
        >
          <div className="stack" style={{ gap: 10 }}>
            <span style={{ fontSize: 13.5 }}>
              {!workspaceToken
                ? "Not connected — approved emails cannot be sent."
                : workspaceCanSend === false
                  ? "Connected, but Gmail cannot send: this grant has no send permission."
                  : workspaceCanSend === true
                    ? "Connected and Gmail can send."
                    : "Connected. Send permission has not been verified."}
            </span>
            {workspaceToken && (
              <SenderIdentityDetails
                info={sendAsInfo}
                error={sendAsLoadError}
                connectedFallback={workspaceEmail}
                signInEmail={user.email}
              />
            )}
            <div className="row" style={{ gap: 10, flexWrap: "wrap", alignItems: "center" }}>
              {(!workspaceToken || workspaceCanSend === false) && (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={reconnectBusy}
                  onClick={() => {
                    if (reconnectBusy) return;
                    setReconnectBusy(true);
                    void reconnectWorkspace(Boolean(workspaceToken)).finally(() => setReconnectBusy(false));
                  }}
                >
                  {reconnectBusy ? "Opening Google…" : workspaceToken ? "Reconnect Gmail" : "Connect Google"}
                </button>
              )}
              <Link href="/integrations" className="btn btn-sm">
                Manage in Integrations
              </Link>
            </div>
          </div>
        </Card>

        <fieldset disabled={!settingsReady} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        <Card id="sender" title="Sender identity" sub="Used in every email and in the signature.">
          <div className="grid grid-3">
            <Field label="Your name">
              <input
                className="input"
                value={form.sender_name}
                onChange={(e) => set("sender_name", e.target.value)}
              />
            </Field>
            <Field label="Role / positioning">
              <input
                className="input"
                value={form.sender_role}
                onChange={(e) => set("sender_role", e.target.value)}
              />
            </Field>
            <Field label="Company">
              <input
                className="input"
                value={form.sender_company}
                onChange={(e) => set("sender_company", e.target.value)}
              />
            </Field>
          </div>
          <div className="field" style={{ marginTop: 12 }}>
            <span className="label" id="settings-sender-email-label">Sending address (From)</span>
            {workspaceToken && (
              <span style={{ fontSize: 13.5, lineHeight: 1.55 }}>
                Connected Google account: <strong>{connectedSenderEmail || "checking…"}</strong>
                {" · "}Effective sending address:{" "}
                {savedSenderSummary?.effectiveFrom ? (
                  <>
                    <strong>{savedSenderSummary.effectiveFrom}</strong> ({savedSenderSummary.effectiveKind})
                  </>
                ) : savedSenderSummary ? (
                  <strong>sending blocked — sender not verified</strong>
                ) : (
                  "checking…"
                )}
                {senderUnsaved && <span className="muted"> (unsaved change below is not in effect yet)</span>}
              </span>
            )}
            <select
              className="select"
              aria-label="Choose a verified sending address"
              value={senderSelectValue}
              disabled={!workspaceToken || sendAsBusy}
              onChange={(e) => {
                if (e.target.value !== "__custom__") set("sender_email", e.target.value);
              }}
            >
              <option value="">
                {connectedSenderEmail
                  ? `Connected account — ${connectedSenderEmail} (default)`
                  : "Connected Gmail account (default)"}
              </option>
              {verifiedAliases.map((alias) => (
                <option key={alias.email} value={alias.email}>
                  {alias.email} — verified “Send mail as” alias
                </option>
              ))}
              {pendingAliases.map((alias) => (
                <option key={alias.email} value={alias.email} disabled>
                  {alias.email} — alias verification pending
                </option>
              ))}
              {senderSelectValue === "__custom__" && (
                <option value="__custom__">{typedSender} — typed address (not verified yet)</option>
              )}
            </select>
            <input
              className="input"
              type="email"
              aria-labelledby="settings-sender-email-label"
              value={form.sender_email}
              onChange={(e) => set("sender_email", e.target.value)}
              placeholder={connectedSenderEmail || "you@gmail.com"}
            />
            <span className="hint">
              This is the From address on every email. It must be the connected Gmail account
              {connectedSenderEmail ? ` (${connectedSenderEmail})` : ""} or a verified “Send mail as”
              alias on that account — Gmail silently sends as the connected account from any other
              address, so Knowrevo blocks sending until the address is verified. Leave it blank to
              send from the connected account.
            </span>
            {sendAsBusy && <span className="hint">Checking which addresses Gmail can send from…</span>}
            {!workspaceToken && (
              <span className="hint">
                Connect Google above to check which sending addresses Gmail will accept.
              </span>
            )}
            {workspaceToken && sendAsLoadError && (
              <Banner tone="warn">
                Could not check Gmail’s “Send mail as” aliases ({sendAsLoadError}). Sending stays
                blocked for any address other than the connected account until this check succeeds.{" "}
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => void loadSendAs()}>
                  Check again
                </button>
              </Banner>
            )}
            {senderAssessment && typedSender && senderLooksComplete && !senderAssessment.ok && (
              <Banner tone="warn">
                {senderAssessment.message
                  .replace(" Nothing was sent.", " Sending is blocked until this is fixed.")
                  .replace("so nothing was sent rather", "so sending is blocked rather")}{" "}
                <button type="button" className="btn btn-sm btn-ghost" disabled={sendAsBusy} onClick={() => void loadSendAs()}>
                  {sendAsBusy ? "Checking…" : "Check again"}
                </button>
              </Banner>
            )}
            {senderAssessment && typedSender && senderAssessment.ok && (
              <Banner tone="ok">{senderAssessment.message}</Banner>
            )}
          </div>
          <Field label="Physical address (optional)" hint="Some jurisdictions require a postal address in cold email.">
            <input
              className="input"
              value={form.physical_address}
              onChange={(e) => set("physical_address", e.target.value)}
            />
          </Field>
        </Card>

        </fieldset>

        <fieldset disabled={!settingsReady} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        <Card
          id="footer"
          title="Footer and signature"
          sub="Applied to every email you send: first outreach, follow-ups and replies."
        >
          <div className="stack" style={{ gap: 10 }}>
            <div>
              <div className="label" style={{ marginBottom: 6 }}>Signature template</div>
              <div className="segmented" role="group" aria-label="Signature template">
                {EMAIL_TEMPLATE_OPTIONS.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    className={`btn btn-sm${normalizeEmailTemplate(form.email_template) === option.id ? " segmented-on" : ""}`}
                    aria-pressed={normalizeEmailTemplate(form.email_template) === option.id}
                    onClick={() => set("email_template", option.id)}
                    title={option.blurb}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
              <p className="hint" style={{ marginTop: 6 }}>
                {EMAIL_TEMPLATE_OPTIONS.find((o) => o.id === normalizeEmailTemplate(form.email_template))?.blurb}
              </p>
            </div>
            <Field
              label="Footer text & links"
              hint="Line breaks are kept. Markdown links such as [Book a call](https://cal.com/you) and bare URLs become real links; LinkedIn, X, GitHub, Instagram, calendar and website links get a hosted icon badge."
            >
              <textarea
                className="textarea"
                rows={5}
                maxLength={4000}
                value={form.email_footer}
                onChange={(e) => set("email_footer", e.target.value)}
                placeholder={"—\nAda · Knowrevo\n[Knowrevo](https://knowrevo.com) · [Book a call](https://cal.com/ada)"}
              />
            </Field>
            <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
              <span className="tiny muted">
                {form.email_footer.length.toLocaleString()} / 4,000 characters · added at send time
              </span>
              {dirty && <span className="tiny">Unsaved — use Save settings below.</span>}
            </div>
            {(form.email_footer.trim() || form.include_opt_out_footer) && (
              <div>
                <div className="tiny strong" style={{ marginBottom: 6 }}>
                  Preview
                </div>
                <div
                  className="footer-preview"
                  dangerouslySetInnerHTML={{
                    __html: buildOutgoingEmailHtml({
                      body: "Hi there,\n\nA short note about your business goes here.",
                      footer: form.email_footer,
                      includeOptOutFooter: form.include_opt_out_footer === true,
                      template: form.email_template,
                      appUrl: typeof window !== "undefined" ? window.location.origin : "",
                      senderName: form.sender_name,
                      senderRole: form.sender_role,
                      senderCompany: form.sender_company,
                    }),
                  }}
                />
              </div>
            )}
          </div>
        </Card>

        </fieldset>

        <div id="ai-engine">
          {!loading && (
            <AiProviderSettingsCard />
          )}
        </div>

        <Card
          id="operator"
          title="Operator"
          sub="How the assistant behaves in your workspace, and what it remembers."
        >
          <Toggle
            checked={developerMode}
            onChange={changeDeveloperMode}
            label="Developer mode"
            hint="Adds a Developer option to the operator's mode switch for diagnosing problems and proposing fixes. Leave it off for day-to-day outreach."
          />
          <div className="divider" />
          <div className="strong" style={{ fontSize: 13.5, marginBottom: 4 }}>Memory</div>
          <p className="tiny muted" style={{ margin: "0 0 12px", lineHeight: 1.55 }}>
            Conversations and actions the operator remembers. Saved in your account, so it follows
            you to any computer. Clear it in the danger zone below.
          </p>
          <div className="grid grid-3">
            <Stat label="Conversations remembered" value={memoryStats ? memoryStats.count : "—"} />
            <Stat label="Space used" value={memoryStats ? formatBytes(memoryStats.bytes) : "—"} />
            <Stat
              label="Last remembered"
              value={
                memoryStats?.lastAt ? new Date(memoryStats.lastAt).toLocaleDateString() : "—"
              }
            />
          </div>
          {memoryError ? (
            <p className="tiny" style={{ marginTop: 10, color: "var(--bad)" }}>
              Memory could not be read: {memoryError}
            </p>
          ) : (
            <p className="tiny muted" style={{ marginTop: 10 }}>
              {memoryStats && memoryStats.count > 0
                ? "The operator uses this memory to pick up earlier work."
                : "Nothing remembered yet. As you work with the operator, its conversations and actions are saved here."}
            </p>
          )}
        </Card>

        <fieldset disabled={!settingsReady} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        <Card
          id="sending"
          title="Sending rules"
          sub="Limits and hours that keep sending inside Gmail rules. Enforced before every send."
        >
          <div className="grid grid-3">
            <Field label="Most emails per day" hint="Across all campaigns. Default 200; 1–500 allowed.">
              <input
                className="input"
                type="number"
                min={1}
                max={500}
                value={form.daily_limit}
                onChange={(e) => set("daily_limit", Number(e.target.value))}
              />
            </Field>
            <Field label="Most emails per campaign, per day" hint="1–500 allowed.">
              <input
                className="input"
                type="number"
                min={1}
                max={500}
                value={form.campaign_limit}
                onChange={(e) => set("campaign_limit", Number(e.target.value))}
              />
            </Field>
            <Field label="Gap between emails (seconds)" hint="30 seconds to 15 minutes (900). A longer gap looks less automated.">
              <input
                className="input"
                type="number"
                min={30}
                max={900}
                value={form.interval_seconds}
                onChange={(e) => set("interval_seconds", Number(e.target.value))}
              />
            </Field>
            <Field label="Sending starts at" hint="In your time zone below.">
              <select
                className="select"
                value={form.send_window_start}
                onChange={(e) => set("send_window_start", Number(e.target.value))}
              >
                {Array.from({ length: 24 }, (_, hour) => (
                  <option key={hour} value={hour}>{hourLabel(hour)}</option>
                ))}
              </select>
            </Field>
            <Field label="Sending ends at" hint="Must be after the start time.">
              <select
                className="select"
                value={form.send_window_end}
                onChange={(e) => set("send_window_end", Number(e.target.value))}
              >
                {Array.from({ length: 24 }, (_, index) => index + 1).map((hour) => (
                  <option key={hour} value={hour}>{hourLabel(hour)}</option>
                ))}
              </select>
            </Field>
            <div className="field">
              <span className="label" id="settings-send-days-label">Sending days</span>
              <div className="segmented" role="group" aria-labelledby="settings-send-days-label">
                {SEND_DAY_OPTIONS.map((day) => {
                  const selected = parseSendDays(form.send_days).includes(day.value);
                  return (
                    <button
                      key={day.value}
                      type="button"
                      className={`btn btn-sm${selected ? " segmented-on" : ""}`}
                      aria-pressed={selected}
                      onClick={() => {
                        const current = parseSendDays(form.send_days);
                        const next = selected
                          ? current.filter((value) => value !== day.value)
                          : [...current, day.value].sort((a, b) => a - b);
                        set("send_days", next.join(","));
                      }}
                    >
                      {day.label}
                    </button>
                  );
                })}
              </div>
              <span className="hint">Emails only go out on the days you pick. Pick at least one.</span>
            </div>
            <Field
              label="Your time zone"
              hint={`Sending times above are read at this fixed offset. Your browser zone is ${
                typeof Intl !== "undefined" ? Intl.DateTimeFormat().resolvedOptions().timeZone : "unknown"
              }; daylight-saving changes are not tracked automatically, so re-check the offset when clocks change. Nigeria (WAT) is UTC+1.`}
            >
              <select
                className="select"
                value={form.timezone_offset}
                onChange={(e) => set("timezone_offset", Number(e.target.value))}
              >
                {utcOffsetOptions(form.timezone_offset).map((minutes) => (
                  <option key={minutes} value={minutes}>{utcOffsetLabel(minutes)}</option>
                ))}
              </select>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                style={{ justifySelf: "start" }}
                onClick={() => set("timezone_offset", -new Date().getTimezoneOffset())}
              >
                Use my current zone ({typeof Intl !== "undefined" ? Intl.DateTimeFormat().resolvedOptions().timeZone : "browser"})
              </button>
            </Field>
            <Field label="Default follow-up gap (days)" hint="1–30 days after the first email.">
              <input
                className="input"
                type="number"
                min={1}
                max={30}
                value={form.followup_days}
                onChange={(e) => set("followup_days", Number(e.target.value))}
              />
            </Field>
            <Field label="Default minimum lead score" hint="0–100. New campaigns start from this bar.">
              <input
                className="input"
                type="number"
                min={0}
                max={100}
                value={form.min_score}
                onChange={(e) => set("min_score", Number(e.target.value))}
              />
            </Field>
          </div>
          <div style={{ margin: "12px 0" }}>
            <Toggle
              checked={Boolean(form.include_opt_out_footer)}
              onChange={(checked) => set("include_opt_out_footer", checked)}
              label="Include opt-out line in email footer"
              hint="Recommended on: every email carries a plain opt-out line, which many anti-spam rules require."
            />
            {!form.include_opt_out_footer && (
              <div style={{ marginTop: 10 }}>
                <Banner tone="warn">
                  Opt-out line is off. Cold email without an opt-out can breach anti-spam rules and
                  hurt deliverability — turn it on unless you have a specific reason not to.
                </Banner>
              </div>
            )}
          </div>
          <p className="tiny muted" style={{ margin: 0 }}>
            Emails are never sent outside these hours or on days you have not picked.
            {dirty ? " Unsaved changes are waiting in the save bar below." : ""}
          </p>
        </Card>

        </fieldset>

        <fieldset disabled={!settingsReady} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        <Card id="suppression" title="Suppression list" sub="Contacts who must never be emailed again, including automatic opt-outs.">
          {suppressionError && (
            <div style={{ marginBottom: 12 }}>
              <Banner tone="bad">
                <div className="row" style={{ justifyContent: "space-between", width: "100%", gap: 10, flexWrap: "wrap" }}>
                  <span>The suppression list could not be loaded ({suppressionError}). It is not empty — changes are paused until it loads.</span>
                  <button type="button" className="btn btn-sm" onClick={() => { setLoading(true); void loadSettings(); }}>Retry</button>
                </div>
              </Banner>
            </div>
          )}
          <div className="row" style={{ marginBottom: 12, alignItems: "flex-end", flexWrap: "wrap", gap: 10 }}>
            <Field label="Email address">
              <input
                className="input"
                style={{ width: 280, maxWidth: "100%" }}
                placeholder="email@example.com"
                type="email"
                value={email}
                disabled={suppressionBusy !== null || Boolean(suppressionError)}
                onChange={(e) => setEmail(e.target.value)}
              />
            </Field>
            <Field label="Reason (optional)">
              <input
                className="input"
                style={{ width: 280, maxWidth: "100%" }}
                placeholder="Asked to stop"
                value={reason}
                disabled={suppressionBusy !== null || Boolean(suppressionError)}
                onChange={(e) => setReason(e.target.value)}
              />
            </Field>
            <button className="btn" onClick={() => void block()} type="button" disabled={suppressionBusy !== null || Boolean(suppressionError)}>
              {suppressionBusy === "add" ? "Suppressing…" : "Suppress address"}
            </button>
          </div>
          {suppressionError ? null : suppressions.length === 0 ? (
            <Empty title="No suppressed addresses">
              Addresses are added here automatically when replies are synced and a prospect asks you to stop.
            </Empty>
          ) : (
            <ResponsiveDataList
              rows={suppressions}
              getKey={(entry) => entry.email}
              ariaLabel="Suppressed addresses"
              columns={[
                { key: "email", header: "Email", primary: true, render: (entry) => entry.email },
                {
                  key: "reason",
                  header: "Reason",
                  secondary: true,
                  render: (entry) => entry.reason,
                },
                {
                  key: "added",
                  header: "Added",
                  meta: true,
                  width: "150px",
                  render: (entry) => <span className="nowrap">{fmtDate(entry.created_at)}</span>,
                },
              ]}
              actions={(entry) => (
                <button
                  className="btn btn-sm btn-ghost"
                  onClick={() => void unblock(entry.email)}
                  type="button"
                  disabled={suppressionBusy !== null}
                >
                  {suppressionBusy === entry.email ? "Updating…" : "Allow again"}
                </button>
              )}
            />
          )}
        </Card>

        </fieldset>

        <Card
          id="knowledge-base"
          title="Knowledge base"
          sub="What the AI knows about your business. Used by research, scoring, email writing and the Growth Advisor."
        >
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <Link href="/knowledge" className="btn btn-primary btn-sm">
              <BookOpen size={13} />
              Open knowledge base
            </Link>
            <Link href="/onboarding" className="btn btn-sm">
              <RotateCcw size={13} />
              Re-run setup questions
            </Link>
          </div>
        </Card>

        <Card
          id="data"
          title="Your data"
          sub="Stored privately under your account. Only you can read or change it."
        >
          <ul className="tiny muted" style={{ paddingLeft: 16, margin: 0, lineHeight: 1.7 }}>
            <li>Delete a prospect and its emails from the Leads page. The deletion is recorded in the activity log.</li>
            <li>Delete rejected and failed emails in Email Review, clear sent history, and delete replies in Conversations.</li>
            <li>Google access is removed when you disconnect in Integrations. Signing out only ends this session; the stored Google connection stays until you disconnect it.</li>
            <li>Campaign history and activity records stay available for your own records until you clear them.</li>
          </ul>
        </Card>

        <section
          id="danger-zone"
          aria-label="Danger zone"
          style={{
            border: "1px solid color-mix(in srgb, var(--bad) 35%, var(--line))",
            background: "var(--bad-soft)",
            borderRadius: "var(--radius-lg)",
            padding: 20,
            scrollMarginTop: 76,
          }}
        >
          <h2 className="card-title" style={{ color: "var(--bad)" }}>Danger zone</h2>
          <p className="card-sub" style={{ marginBottom: 6 }}>
            Permanent actions. Each one asks you to confirm first, and none can be undone.
          </p>
          {[
            {
              title: "Clear operator memory",
              body: "Deletes every saved conversation, message and action log. The operator will not remember any of it.",
              label: clearingMemory ? "Clearing…" : "Clear memory",
              disabled: clearingMemory || dangerBusy || !memoryStats || memoryStats.count === 0,
              onClick: () => void clearMemory(),
            },
            {
              title: "Delete profile and knowledge base",
              body: "Deletes your setup answers, knowledge sections, version history, notes, uploaded documents and Growth Advisor profile. Leads and emails are not touched.",
              label: dangerBusy ? "Deleting…" : "Delete profile and knowledge",
              disabled: dangerBusy || clearingMemory,
              onClick: async () => {
                if (dangerBusy) return;
                const ok = await confirmDialog({
                  title: "Delete all profile and knowledge base data?",
                  message:
                    "This permanently deletes your saved setup answers, knowledge sections, version history, custom notes, uploaded documents, and Growth Advisor profile.",
                  confirmLabel: "Delete all data",
                  tone: "bad",
                });
                if (!ok) return;
                setDangerBusy(true);
                try {
                  await deleteAllUserProfileAndKnowledgeData(user.uid);
                  toast.success("Profile and knowledge base deleted", "Your workspace knowledge has been wiped.");
                } catch (err) {
                  toast.error("Could not delete data", errorMessage(err));
                } finally {
                  setDangerBusy(false);
                }
              },
            },
            {
              title: "Clear activity log",
              body: "Removes audit records of pipeline activity, automated runs, imports and sends. Leads, campaigns, messages and analysis are never touched.",
              label: "Clear activity",
              disabled: dangerBusy || clearingMemory,
              onClick: () => setClearActivityOpen(true),
            },
          ].map((row, index) => (
            <div
              key={row.title}
              className="row"
              style={{
                justifyContent: "space-between",
                alignItems: "center",
                gap: 16,
                flexWrap: "wrap",
                padding: "14px 0",
                borderTop: index === 0 ? "none" : "1px solid color-mix(in srgb, var(--bad) 18%, var(--line))",
              }}
            >
              <div style={{ flex: "1 1 320px", minWidth: 0 }}>
                <div className="strong" style={{ fontSize: 13.5 }}>{row.title}</div>
                <div className="tiny muted" style={{ lineHeight: 1.55 }}>{row.body}</div>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-danger"
                disabled={row.disabled}
                onClick={() => void row.onClick()}
              >
                <Trash2 size={12} aria-hidden="true" />
                {row.label}
              </button>
            </div>
          ))}
        </section>

        <ClearActivityModal
          open={clearActivityOpen}
          onClose={() => setClearActivityOpen(false)}
          uid={user.uid}
          onCleared={() => {}}
        />

        {dirty && (
          <div className="st-savebar" role="status">
            <span style={{ fontSize: 13.5, fontWeight: 600 }}>Unsaved changes</span>
            <span className="tiny muted">Sender, footer and sending rules save together.</span>
            <span style={{ marginLeft: "auto", display: "inline-flex", gap: 8 }}>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={busy}
                onClick={() => savedForm && setForm(savedForm)}
              >
                Discard
              </button>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={busy}
                onClick={() => void save()}
              >
                {busy ? "Saving…" : "Save settings"}
              </button>
            </span>
          </div>
        )}
      </div>
      </div>
    </main>
  );
}
