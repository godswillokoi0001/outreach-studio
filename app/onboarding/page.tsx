"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Globe,
  Loader2,
  Sparkles,
} from "lucide-react";
import { useAuth } from "@/components/AuthProvider";
import { BrandLoader } from "@/components/BrandLoader";
import { useToast } from "@/components/Feedback";
import { authedGet, authedPost, authedPut, errorMessage } from "@/lib/client";
import type { OnboardingState } from "@/lib/onboarding";
import {
  EMPTY_QUICK_INPUT,
  OUTCOME_PRESETS,
  QUICK_AUDIENCES,
  QUICK_HOOKS,
  QUICK_IDENTITIES,
  QUICK_LOCATIONS,
  QUICK_OFFER_CATEGORIES,
  QUICK_PRICE_RANGES,
  isQuickOnboardingComplete,
  quickAnswersFromInput,
  quickInputFromAnswers,
  type QuickCompileResult,
  type QuickOnboardingInput,
} from "@/lib/onboarding-quick";

type Screen = 1 | 2 | 3 | "reveal";

interface CompileResponse extends QuickCompileResult {
  ok: boolean;
  persisted: boolean;
  warnings: string[];
}

const label = (value: string) => value;

function Progress({ screen }: { screen: Screen }) {
  const active = screen === "reveal" ? 3 : screen;
  return (
    <div style={{ display: "flex", gap: 6, marginBottom: 22 }} aria-hidden="true">
      {[1, 2, 3].map((index) => (
        <span
          key={index}
          style={{
            height: 5,
            flex: 1,
            borderRadius: 999,
            background: index <= active ? "var(--accent)" : "var(--line)",
            transition: "background 200ms ease",
          }}
        />
      ))}
    </div>
  );
}

function ChoiceCard({
  title,
  sub,
  active,
  onClick,
}: {
  title: string;
  sub?: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className="onb-choice"
      style={{
        flex: "1 1 220px",
        minHeight: 64,
        textAlign: "left",
        display: "flex",
        alignItems: "center",
        gap: 12,
        padding: "12px 14px",
        borderRadius: 12,
        border: `1.5px solid ${active ? "var(--accent)" : "var(--line)"}`,
        background: active ? "var(--accent-soft)" : "var(--surface)",
        cursor: "pointer",
        transition: "border-color 160ms ease, background 160ms ease, transform 120ms ease",
      }}
    >
      <span
        style={{
          width: 22,
          height: 22,
          borderRadius: 999,
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          border: `1.5px solid ${active ? "var(--accent)" : "var(--line)"}`,
          background: active ? "var(--accent)" : "transparent",
          color: "#f4fbf8",
          flex: "0 0 auto",
        }}
      >
        {active ? <Check size={14} aria-hidden="true" /> : null}
      </span>
      <span style={{ display: "grid", gap: 2 }}>
        <span style={{ fontSize: 14, fontWeight: 650, color: "var(--ink)" }}>{title}</span>
        {sub ? <span style={{ fontSize: 12, color: "var(--muted)", lineHeight: 1.4 }}>{sub}</span> : null}
      </span>
    </button>
  );
}

function Chip({
  children,
  active,
  onClick,
}: {
  children: React.ReactNode;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className="onb-chip"
      style={{
        minHeight: 44,
        padding: "0 14px",
        borderRadius: 999,
        fontSize: 13,
        fontWeight: 600,
        border: `1.5px solid ${active ? "var(--accent)" : "var(--line)"}`,
        background: active ? "var(--accent-soft)" : "var(--surface)",
        color: active ? "var(--accent-2)" : "var(--ink-2)",
        cursor: "pointer",
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        transition: "border-color 160ms ease, background 160ms ease",
      }}
    >
      {active ? <Check size={13} aria-hidden="true" /> : null}
      {children}
    </button>
  );
}

const fieldStyle: React.CSSProperties = {
  width: "100%",
  minHeight: 44,
  fontSize: 16,
  padding: "10px 12px",
  borderRadius: 10,
  border: "1px solid var(--line)",
  background: "var(--surface)",
  color: "var(--ink)",
};

const sectionTitleStyle: React.CSSProperties = {
  fontSize: 15,
  fontWeight: 700,
  letterSpacing: "-0.01em",
  margin: "0 0 8px",
};

export default function OnboardingPage() {
  const router = useRouter();
  const { user } = useAuth();
  const toast = useToast();

  const [loading, setLoading] = useState(true);
  const [screen, setScreen] = useState<Screen>(1);
  const [input, setInput] = useState<QuickOnboardingInput>(EMPTY_QUICK_INPUT);
  const [building, setBuilding] = useState(false);
  const [result, setResult] = useState<CompileResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [autofillUrl, setAutofillUrl] = useState("");
  const [autofilling, setAutofilling] = useState(false);
  const [autofillNote, setAutofillNote] = useState<string | null>(null);
  const [customAudience, setCustomAudience] = useState("");
  const [customLocation, setCustomLocation] = useState("");
  const [showOtherOffer, setShowOtherOffer] = useState(false);
  const [showCustomOutcome, setShowCustomOutcome] = useState(false);
  const [customOutcome, setCustomOutcome] = useState("");
  const [wasCompleted, setWasCompleted] = useState(false);
  const startedAtRef = useRef<string | undefined>(undefined);
  // Snapshot of the answers the page loaded, so an untouched page never rewrites
  // the saved state (that used to downgrade "completed" back to "in_progress").
  const loadedAnswersRef = useRef<string>("");
  const topRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let active = true;
    authedGet<{ state: OnboardingState }>("/api/onboarding/state")
      .then(({ state }) => {
        if (!active) return;
        const restored = quickInputFromAnswers(state.answers, {
          displayName: user.displayName,
          website: state.answers.website,
        });
        const next: QuickOnboardingInput = {
          ...restored,
          displayName: restored.displayName || user.displayName || "",
          preferredHook: restored.preferredHook || "free_look",
        };
        setInput(next);
        loadedAnswersRef.current = JSON.stringify(quickAnswersFromInput(next));
        setWasCompleted(state.status === "completed");
        startedAtRef.current = state.startedAt;
        setLoading(false);
      })
      .catch(() => {
        if (!active) return;
        const fallback = { ...EMPTY_QUICK_INPUT, displayName: user.displayName || "" };
        setInput(fallback);
        loadedAnswersRef.current = JSON.stringify(quickAnswersFromInput(fallback));
        setLoading(false);
      });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user.uid]);

  // Silent autosave: every tap survives a refresh or a closed tab.
  useEffect(() => {
    if (loading || result) return;
    // Nothing changed: leave the saved status alone. Without this an autosave on
    // an untouched page rewrote "completed" as "in_progress".
    const answers = quickAnswersFromInput(input);
    if (JSON.stringify(answers) === loadedAnswersRef.current) return;
    const timer = window.setTimeout(() => {
      void authedPut<{ state: OnboardingState }>("/api/onboarding/state", {
        status: "in_progress",
        currentStep: typeof screen === "number" ? screen : 3,
        answers,
        startedAt: startedAtRef.current || new Date().toISOString(),
      })
        .then(() => {
          loadedAnswersRef.current = JSON.stringify(answers);
        })
        .catch(() => {
          /* autosave never interrupts the flow */
        });
    }, 700);
    return () => window.clearTimeout(timer);
  }, [input, screen, loading, result]);

  const patch = useCallback((next: Partial<QuickOnboardingInput>) => {
    setInput((prev) => ({ ...prev, ...next }));
  }, []);

  const toggle = useCallback(
    (key: "offerCategories" | "audiences" | "locations", value: string) => {
      setInput((prev) => {
        const exists = prev[key].includes(value);
        return { ...prev, [key]: exists ? prev[key].filter((item) => item !== value) : [...prev[key], value] };
      });
    },
    [],
  );

  const goTo = (next: Screen) => {
    setScreen(next);
    setError(null);
    window.setTimeout(() => topRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 40);
  };

  const step1Valid =
    Boolean(input.displayName.trim()) &&
    Boolean(input.identity) &&
    input.offerCategories.length + ((input.otherOffer ?? "").trim() ? 1 : 0) > 0;
  const step2Valid =
    input.audiences.length > 0 &&
    input.locations.length > 0 &&
    Boolean(input.outcome.trim()) &&
    Boolean(input.priceRange);
  const step3Valid = Boolean(input.preferredHook);

  const outcomeOptions = useMemo(() => {
    const key = input.offerCategories[0] ?? "Other";
    return OUTCOME_PRESETS[key] ?? OUTCOME_PRESETS.Other;
  }, [input.offerCategories]);

  const runAutofill = async () => {
    if (!autofillUrl.trim()) return;
    setAutofilling(true);
    setAutofillNote(null);
    try {
      const res = await authedPost<{
        found: boolean;
        website?: string;
        offerCategories?: string[];
        audiences?: string[];
        outcomeSuggestion?: string;
        locations?: string[];
        proof?: string;
        message?: string;
        description?: string;
      }>("/api/onboarding/autofill", { url: autofillUrl.trim() });
      if (!res.found) {
        patch({ website: res.website ?? autofillUrl.trim() });
        setAutofillNote(res.message ?? "No problem — tap your details below and you're set.");
        return;
      }
      setInput((prev) => ({
        ...prev,
        website: res.website ?? prev.website,
        offerCategories: Array.from(new Set([...prev.offerCategories, ...(res.offerCategories ?? [])])).slice(0, 4),
        audiences: Array.from(new Set([...prev.audiences, ...(res.audiences ?? [])])).slice(0, 4),
        locations: prev.locations.length > 0 ? prev.locations : res.locations ?? [],
        outcome: prev.outcome || res.outcomeSuggestion || "",
        proof: prev.proof || res.proof || "",
      }));
      setAutofillNote("Filled in what we could verify. Adjust anything with a tap.");
      toast.success("Site scanned", "We pre-selected your best-fit answers.");
    } catch (err) {
      setAutofillNote(errorMessage(err));
    } finally {
      setAutofilling(false);
    }
  };

  const build = async () => {
    setBuilding(true);
    setError(null);
    try {
      const res = await authedPost<CompileResponse>("/api/onboarding/compile", { quick: input });
      setResult(res);
      setScreen("reveal");
      window.dispatchEvent(new CustomEvent("knowrevo:onboarding-completed"));
      window.setTimeout(() => topRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 40);
      if (res.warnings?.length) {
        toast.error("Saved with notes", res.warnings[0]);
      } else {
        toast.success("Outreach brain ready", "Your first email is below — take a look.");
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBuilding(false);
    }
  };

  if (loading) {
    return (
      <main className="page">
        <BrandLoader fullScreen />
      </main>
    );
  }

  return (
    <main
      style={{
        minHeight: "100vh",
        background: "var(--bg)",
        padding: "28px 16px 72px",
      }}
    >
      <div ref={topRef} style={{ maxWidth: 680, margin: "0 auto" }}>
        <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 18, gap: 12 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
            <span
              style={{
                width: 30,
                height: 30,
                borderRadius: 9,
                background: "var(--accent)",
                color: "#f4fbf8",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Sparkles size={16} aria-hidden="true" />
            </span>
            <span style={{ fontWeight: 700, letterSpacing: "-0.02em" }}>Quick setup</span>
          </div>
          <span style={{ fontSize: 12, color: "var(--muted)" }}>
            {screen === "reveal" ? "Done" : `${screen} of 3 · under a minute`}
          </span>
        </header>

        <Progress screen={screen} />

        {wasCompleted && !result && typeof screen === "number" && screen === 1 ? (
          <p className="hint" style={{ margin: "0 0 14px" }}>
            Re-running Quick Setup only updates your profile and Master Knowledge — your leads, campaigns and messages stay exactly as they are.
          </p>
        ) : null}

        <AnimatePresence mode="wait">
          <motion.section
            key={String(screen)}
            initial={{ opacity: 0, x: 18 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -18 }}
            transition={{ duration: 0.22, ease: "easeOut" }}
          >
            {screen === 1 ? (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  if (step1Valid) goTo(2);
                }}
                className="card"
                style={{ display: "grid", gap: 20, padding: 20 }}
              >
                <div>
                  <h1 style={{ margin: "0 0 4px", fontSize: 24, letterSpacing: "-0.03em" }}>Who you are &amp; what you do</h1>
                  <p className="hint" style={{ margin: 0 }}>Tap to answer. No essays, no copywriting rules — the Global Brain handles that.</p>
                </div>

                <div
                  style={{
                    border: "1px dashed var(--line)",
                    borderRadius: 12,
                    padding: 14,
                    background: "var(--surface-2)",
                    display: "grid",
                    gap: 8,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <Globe size={15} aria-hidden="true" style={{ color: "var(--accent)" }} />
                    <span style={{ fontSize: 13, fontWeight: 650 }}>Have a website or portfolio? Paste it to auto-fill</span>
                  </div>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <input
                      type="url"
                      inputMode="url"
                      placeholder="yourstudio.com"
                      value={autofillUrl}
                      onChange={(event) => setAutofillUrl(event.target.value)}
                      style={{ ...fieldStyle, flex: "1 1 200px" }}
                      aria-label="Website or portfolio URL"
                    />
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void runAutofill()}
                      disabled={autofilling || !autofillUrl.trim()}
                      style={{ minHeight: 44, minWidth: 120 }}
                    >
                      {autofilling ? <Loader2 size={14} className="spin" aria-hidden="true" /> : <Sparkles size={14} aria-hidden="true" />}
                      Auto-fill
                    </button>
                  </div>
                  <span className="hint">Optional — skip it if you don&apos;t have one yet.</span>
                  {autofillNote ? <span className="hint" style={{ color: "var(--ink-2)" }}>{autofillNote}</span> : null}
                </div>

                <div>
                  <p style={sectionTitleStyle}>How do you pitch?</p>
                  <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                    {QUICK_IDENTITIES.map((identity) => (
                      <ChoiceCard
                        key={identity.id}
                        title={identity.title}
                        sub={identity.sub}
                        active={input.identity === identity.id}
                        onClick={() => patch({ identity: identity.id })}
                      />
                    ))}
                  </div>
                </div>

                <div>
                  <p style={sectionTitleStyle}>What do you offer?</p>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    {QUICK_OFFER_CATEGORIES.map((category) => (
                      <Chip
                        key={category}
                        active={input.offerCategories.includes(category)}
                        onClick={() => {
                          toggle("offerCategories", category);
                          if (category === "Other" && !showOtherOffer) setShowOtherOffer(true);
                        }}
                      >
                        {label(category)}
                      </Chip>
                    ))}
                  </div>
                  {showOtherOffer || input.offerCategories.includes("Other") ? (
                    <input
                      type="text"
                      placeholder="One line: what you actually sell"
                      value={input.otherOffer}
                      onChange={(event) => patch({ otherOffer: event.target.value })}
                      style={{ ...fieldStyle, marginTop: 10 }}
                      aria-label="Your offer in one line"
                    />
                  ) : null}
                </div>

                <div>
                  <p style={sectionTitleStyle}>Your display name</p>
                  <input
                    type="text"
                    placeholder="How prospects should see you"
                    value={input.displayName}
                    onChange={(event) => patch({ displayName: event.target.value })}
                    style={fieldStyle}
                    autoComplete="name"
                  />
                  <span className="hint">Pre-filled from your sign-in when we have it.</span>
                </div>

                <div style={{ display: "flex", justifyContent: "flex-end" }}>
                  <button type="submit" className="btn btn-primary" disabled={!step1Valid} style={{ minHeight: 44, padding: "0 16px" }}>
                    Continue <ArrowRight size={15} aria-hidden="true" />
                  </button>
                </div>
              </form>
            ) : null}

            {screen === 2 ? (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  if (step2Valid) goTo(3);
                }}
                className="card"
                style={{ display: "grid", gap: 20, padding: 20 }}
              >
                <div>
                  <h1 style={{ margin: "0 0 4px", fontSize: 24, letterSpacing: "-0.03em" }}>Who you target &amp; the result you deliver</h1>
                  <p className="hint" style={{ margin: 0 }}>Pick the buyers and the outcome. This powers research and every first line.</p>
                </div>

                <div>
                  <p style={sectionTitleStyle}>Who do you want to reach?</p>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    {QUICK_AUDIENCES.map((audience) => (
                      <Chip key={audience} active={input.audiences.includes(audience)} onClick={() => toggle("audiences", audience)}>
                        {audience}
                      </Chip>
                    ))}
                    {input.audiences
                      .filter((audience) => !(QUICK_AUDIENCES as readonly string[]).includes(audience))
                      .map((audience) => (
                        <Chip key={audience} active onClick={() => toggle("audiences", audience)}>
                          {audience}
                        </Chip>
                      ))}
                  </div>
                  <div style={{ display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
                    <input
                      type="text"
                      placeholder="+ Add custom audience"
                      value={customAudience}
                      onChange={(event) => setCustomAudience(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          const value = customAudience.trim();
                          if (value && !input.audiences.includes(value)) toggle("audiences", value);
                          setCustomAudience("");
                        }
                      }}
                      style={{ ...fieldStyle, flex: "1 1 200px" }}
                      aria-label="Add a custom audience"
                    />
                    <button
                      type="button"
                      className="btn"
                      style={{ minHeight: 44 }}
                      onClick={() => {
                        const value = customAudience.trim();
                        if (value && !input.audiences.includes(value)) toggle("audiences", value);
                        setCustomAudience("");
                      }}
                    >
                      Add
                    </button>
                  </div>
                </div>

                <div>
                  <p style={sectionTitleStyle}>Where are they located?</p>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    {QUICK_LOCATIONS.map((location) => (
                      <Chip key={location} active={input.locations.includes(location)} onClick={() => toggle("locations", location)}>
                        {location}
                      </Chip>
                    ))}
                    {input.locations
                      .filter((location) => !(QUICK_LOCATIONS as readonly string[]).includes(location))
                      .map((location) => (
                        <Chip key={location} active onClick={() => toggle("locations", location)}>
                          {location}
                        </Chip>
                      ))}
                  </div>
                  <div style={{ display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
                    <input
                      type="text"
                      placeholder="+ Add a country or region"
                      value={customLocation}
                      onChange={(event) => setCustomLocation(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          const value = customLocation.trim();
                          if (value && !input.locations.includes(value)) toggle("locations", value);
                          setCustomLocation("");
                        }
                      }}
                      style={{ ...fieldStyle, flex: "1 1 200px" }}
                      aria-label="Add a custom location"
                    />
                    <button
                      type="button"
                      className="btn"
                      style={{ minHeight: 44 }}
                      onClick={() => {
                        const value = customLocation.trim();
                        if (value && !input.locations.includes(value)) toggle("locations", value);
                        setCustomLocation("");
                      }}
                    >
                      Add
                    </button>
                  </div>
                </div>

                <div>
                  <p style={sectionTitleStyle}>Main result you deliver</p>
                  <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                    {outcomeOptions.map((option) => (
                      <ChoiceCard
                        key={option}
                        title={option}
                        active={input.outcome === option && !showCustomOutcome}
                        onClick={() => {
                          setShowCustomOutcome(false);
                          patch({ outcome: option });
                        }}
                      />
                    ))}
                    <ChoiceCard
                      title="Write my own 1-liner"
                      active={showCustomOutcome}
                      onClick={() => {
                        setShowCustomOutcome(true);
                        patch({ outcome: customOutcome });
                      }}
                    />
                  </div>
                  {showCustomOutcome ? (
                    <input
                      type="text"
                      placeholder="e.g. Turn outdated church sites into clear, mobile-first pages"
                      value={customOutcome}
                      onChange={(event) => {
                        setCustomOutcome(event.target.value);
                        patch({ outcome: event.target.value });
                      }}
                      style={{ ...fieldStyle, marginTop: 10 }}
                      aria-label="Your outcome in one line"
                    />
                  ) : null}
                </div>

                <div>
                  <p style={sectionTitleStyle}>Typical price range</p>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    {QUICK_PRICE_RANGES.map((range) => (
                      <Chip key={range} active={input.priceRange === range} onClick={() => patch({ priceRange: range })}>
                        {range}
                      </Chip>
                    ))}
                  </div>
                </div>

                <div style={{ display: "flex", justifyContent: "space-between", gap: 10 }}>
                  <button type="button" className="btn" onClick={() => goTo(1)} style={{ minHeight: 44 }}>
                    <ArrowLeft size={15} aria-hidden="true" /> Back
                  </button>
                  <button type="submit" className="btn btn-primary" disabled={!step2Valid} style={{ minHeight: 44, padding: "0 16px" }}>
                    Continue <ArrowRight size={15} aria-hidden="true" />
                  </button>
                </div>
              </form>
            ) : null}

            {screen === 3 ? (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  if (step3Valid && !building) void build();
                }}
                className="card"
                style={{ display: "grid", gap: 20, padding: 20 }}
              >
                <div>
                  <h1 style={{ margin: "0 0 4px", fontSize: 24, letterSpacing: "-0.03em" }}>Your hand-raiser hook</h1>
                  <p className="hint" style={{ margin: 0 }}>How should a prospect raise their hand? One tap, then you&apos;re done.</p>
                </div>

                <div style={{ display: "grid", gap: 10 }}>
                  {QUICK_HOOKS.map((hook) => (
                    <ChoiceCard
                      key={hook.id}
                      title={hook.recommended ? `${hook.title}  ·  Recommended` : hook.title}
                      sub={hook.sub}
                      active={input.preferredHook === hook.id}
                      onClick={() => patch({ preferredHook: hook.id })}
                    />
                  ))}
                </div>

                <div>
                  <p style={sectionTitleStyle}>Optional 1-line proof</p>
                  <input
                    type="text"
                    placeholder="Best recent project URL or result — e.g. site link or 'Helped 12 clinics'"
                    value={input.proof}
                    onChange={(event) => patch({ proof: event.target.value })}
                    style={fieldStyle}
                    aria-label="Optional proof"
                  />
                  <span className="hint">Optional — skip if starting fresh. Never invented for you.</span>
                </div>

                {error ? (
                  <p style={{ margin: 0, fontSize: 13, color: "var(--bad)" }} role="alert">
                    {error}
                  </p>
                ) : null}

                <div style={{ display: "flex", justifyContent: "space-between", gap: 10 }}>
                  <button type="button" className="btn" onClick={() => goTo(2)} style={{ minHeight: 44 }} disabled={building}>
                    <ArrowLeft size={15} aria-hidden="true" /> Back
                  </button>
                  <button type="submit" className="btn btn-primary" disabled={!step3Valid || building} style={{ minHeight: 46, padding: "0 18px" }}>
                    {building ? <Loader2 size={15} className="spin" aria-hidden="true" /> : <Sparkles size={15} aria-hidden="true" />}
                    {building ? "Building your brain…" : "Build My Outreach Brain"}
                    {!building ? <ArrowRight size={15} aria-hidden="true" /> : null}
                  </button>
                </div>
              </form>
            ) : null}

            {screen === "reveal" && result ? (
              <div className="card" style={{ padding: 20, display: "grid", gap: 18 }}>
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
                    <span
                      style={{
                        width: 26,
                        height: 26,
                        borderRadius: 999,
                        background: "var(--accent)",
                        color: "#f4fbf8",
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <Check size={15} aria-hidden="true" />
                    </span>
                    <span className="badge" data-tone="ok">Outreach brain ready</span>
                  </div>
                  <h1 style={{ margin: "0 0 4px", fontSize: 24, letterSpacing: "-0.03em" }}>Here&apos;s the first email it will write</h1>
                  <p className="hint" style={{ margin: 0 }}>
                    4-beat Priority #0 hand-raiser · {result.sampleEmail.prospect}
                  </p>
                </div>

                <div
                  style={{
                    border: "1px solid var(--line)",
                    borderRadius: 12,
                    padding: 16,
                    background: "var(--surface-2)",
                    display: "grid",
                    gap: 10,
                  }}
                >
                  <div style={{ display: "grid", gap: 2 }}>
                    <span style={{ fontSize: 11, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--muted)", fontWeight: 700 }}>
                      Subject
                    </span>
                    <span style={{ fontSize: 14, fontWeight: 650 }}>{result.sampleEmail.subject}</span>
                  </div>
                  <div style={{ fontSize: 14, lineHeight: 1.62, whiteSpace: "pre-line", color: "var(--ink)" }}>
                    {result.sampleEmail.body}
                  </div>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {result.sampleEmail.beats.map((beat) => (
                      <span
                        key={beat}
                        style={{
                          fontSize: 11,
                          color: "var(--muted)",
                          border: "1px solid var(--line)",
                          borderRadius: 999,
                          padding: "3px 8px",
                          background: "var(--surface)",
                        }}
                      >
                        {beat}
                      </span>
                    ))}
                  </div>
                  <span className="hint">
                    {result.sampleEmail.check?.passed === false
                      ? `Self-check notes: ${result.sampleEmail.check.issues.join(" · ")}`
                      : "Passed the same deterministic gate every real draft uses."}
                  </span>
                </div>

                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  {result.profile.icp_targets.slice(0, 3).map((target) => (
                    <span key={target} className="badge" data-tone="neutral">{target}</span>
                  ))}
                  {result.profile.offer_category ? <span className="badge" data-tone="neutral">{result.profile.offer_category}</span> : null}
                  {result.profile.price_range ? <span className="badge" data-tone="neutral">{result.profile.price_range}</span> : null}
                  <span className="badge" data-tone="neutral">{result.profile.voice_mode === "team" ? "We voice" : "I voice"}</span>
                </div>

                <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ minHeight: 46, padding: "0 18px" }}
                    onClick={() => router.push("/growth-advisor")}
                  >
                    Launch Growth Advisor &amp; Find Leads <ArrowRight size={15} aria-hidden="true" />
                  </button>
                  <Link href="/" className="btn" style={{ minHeight: 46, padding: "0 16px", display: "inline-flex", alignItems: "center" }}>
                    Enter Dashboard
                  </Link>
                </div>
                <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
                  <Link href="/knowledge" style={{ fontSize: 12.5, color: "var(--muted)" }}>
                    Fine-tune Master Knowledge later
                  </Link>
                  <button
                    type="button"
                    onClick={() => {
                      setResult(null);
                      setScreen(1);
                    }}
                    style={{ background: "none", border: 0, padding: 0, fontSize: 12.5, color: "var(--muted)", cursor: "pointer" }}
                  >
                    Re-run Quick Setup
                  </button>
                </div>
                {result.missingGaps.length > 0 ? (
                  <p className="hint" style={{ margin: 0 }}>
                    Optional to add later: {result.missingGaps.join(", ")}.
                  </p>
                ) : null}
              </div>
            ) : null}
          </motion.section>
        </AnimatePresence>

        {screen !== "reveal" && !isQuickOnboardingComplete(input) ? (
          <p className="hint" style={{ textAlign: "center", marginTop: 18 }}>
            Takes under a minute. Everything here can be changed later in Master Knowledge.
          </p>
        ) : null}
      </div>
    </main>
  );
}
