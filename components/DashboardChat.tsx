"use client";

import { usePathname, useRouter } from "next/navigation";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from "react";
import {
  AlertCircle,
  ArrowUpRight,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  GripVertical,
  History,
  ImagePlus,
  MessageSquare,
  Mic,
  MoreHorizontal,
  MousePointer2,
  PanelRight,
  Paperclip,
  Pause,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Search,
  Send,
  ShieldAlert,
  Compass,
  ShieldCheck,
  Square,
  Trash2,
  Volume2,
  Wrench,
  X,
} from "lucide-react";
import { motion } from "framer-motion";
import {
  buildQuickWorkspaceSummary,
  executeAgentTool,
  type AgentExecutionEnv,
  type ToolExecutionResult,
} from "@/lib/agent-executor";
import {
  operatorBatchCompletionSummary,
  operatorBatchProgressLine,
  readOperatorBatchPlan,
  runOperatorBatchChunks,
  type OperatorBatchStepOutcome,
} from "@/lib/operator-batch";
import {
  describeToolCall,
  getConfirmationPrompt,
  isConfirmationRequired,
  shouldRetryAgentTool,
  normalizeAgentTurnResponse,
  type AgentContent,
  type AgentFunctionCall,
  type AgentPart,
  type AgentTurnResponse,
  type AppRoute,
} from "@/lib/agent-meta";
import { authedPost, errorMessage } from "@/lib/client";
import { runWithAutoRetry } from "@/lib/resilience/client-runner";
import {
  AGENT_AI_TURN_TIMEOUT_MS,
  AGENT_BATCH_CHUNK_TIMEOUT_MS,
  AGENT_HEARTBEAT_MS,
  AGENT_SUMMARY_TIMEOUT_MS,
  AGENT_STOPPED_MESSAGE,
  AGENT_TOOL_TIMEOUT_MS,
  checkpointIsInterrupted,
  heartbeatLabel,
  isStuck,
  isUserStop,
  resolveShowCursor,
  parseCheckpoint,
  stuckLabel,
  withDeadline,
  type AgentRunCheckpoint,
} from "@/lib/agent-reliability";
import { MAX_PROCESS_ATTEMPTS, isRetryableProcessError } from "@/lib/resilience/policy";
import { readWorkspaceToken as getWorkspaceAccessToken } from "@/lib/workspace-token";
import { getSettings, saveSettings } from "@/lib/store";
import { isFatalAutosaveError, isOperatorAutosaveReady } from "@/lib/data-write";
import { buildLiveKnowledgeDigest } from "@/lib/pipeline-client";
import { sanitizeOperatorReply, shouldSkipToolCall, toolCallSignature } from "@/lib/operator-guard";
import { formatResponseTime, formatSessionDuration } from "@/lib/format";
import { useAuth } from "./AuthProvider";
import { UserAvatar } from "./UserAvatar";
import { Menu, MenuItem, MenuSeparator } from "./Menu";
import { useAgentPresence } from "./AgentPresence";
import { useConfirm } from "./Feedback";
import { ACCOUNT_SWITCHED_EVENT } from "@/lib/client-cleanup";
import {
  OPERATOR_MEMORY_CLEARED,
  clearOperatorMemory,
  deleteOperatorMemory,
  loadOperatorMemory,
  saveOperatorMemory,
  type OperatorMemoryRecord,
} from "@/lib/operator-memory";

/**
 * Auto classifies every message server-side: conversation stays a fast, tiny
 * no-tools reply, app actions load the Operator tools. Chat/Agent/Developer
 * are explicit locks the user can pick.
 */
type OperatorMode = "auto" | "chat" | "agent" | "developer";
type DockMode = "floating" | "docked";

interface ActionStep {
  id: string;
  toolName: string;
  label: string;
  status: "running" | "done" | "error" | "cancelled" | "awaiting";
  summary?: string;
  needsWorkspace?: boolean;
  navigatedTo?: AppRoute;
  /** Set once the change was checked against the page/state. */
  verified?: boolean;
  attempts?: number;
  /** True while this step is a chunked bulk job with a live progress line. */
  batch?: boolean;
  paused?: boolean;
}

interface Conversation {
  id: string;
  title: string;
  mode: OperatorMode;
  model?: string;
  providerId?: string;
  createdAt: number;
  updatedAt: number;
  startedAt?: number | null;
  endedAt?: number | null;
  durationSeconds?: number;
  messages: ChatMessage[];
  contents: AgentContent[];
}

interface Attachment {
  id: string;
  name: string;
  mimeType: string;
  /** Base64 without the data: prefix, sent as inline data. */
  data: string;
  dataUrl: string;
  size: number;
}

interface VoiceNote {
  mimeType: string;
  data: string;
  dataUrl: string;
  seconds: number;
  transcript: string;
}

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  steps?: ActionStep[];
  modelUsed?: string;
  responseTimeMs?: number;
  error?: string;
  retryPrompt?: string;
  attachments?: { name: string; dataUrl?: string }[];
  voice?: { seconds: number; transcript: string };
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: (() => void) | null;
  start: () => void;
  stop: () => void;
}

const IMAGE_TYPES = /^image\/(png|jpe?g|webp|gif)$/i;
const MAX_ATTACHMENTS = 4;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("That file could not be read."));
    reader.readAsDataURL(file);
  });
}

function formatSeconds(total: number): string {
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

interface PendingConfirmation {
  assistantMsgId: string;
  modelContent: AgentContent;
  baseHistory: AgentContent[];
  priorResponses: { id?: string; name: string; response: Record<string, unknown> }[];
  gatedCalls: AgentFunctionCall[];
  round: number;
  model?: string;
}

// One request keeps running until the job is actually finished. Real work
// (research → qualify → compose → review) needs dozens of model turns, so this
// is only a runaway guard, not a place to stop and ask the operator.
const MAX_TOOL_ROUNDS = 60;
const SESSION_INACTIVITY_MS = 15 * 60 * 1000;
const CONFIRM_KEY = "agent-operator-confirm-risky";
const LIVE_KEY = "agent-operator-live-monitoring";
const RECENT_KEY = "agent-operator-recent";
const DOCK_KEY = "agent-operator-dock";
const MODE_KEY = "agent-operator-mode";
const DOCK_MODE_KEY = "agent-operator-dock-mode";
const CONV_KEY = "agent-operator-conversations";
const ACTIVE_KEY = "agent-operator-active";
const DRAFT_KEY = "agent-operator-draft";
const CHECKPOINT_KEY = "agent-operator-run-checkpoint";
const RECENT_LIMIT = 40;
const DEVELOPER_MODE_KEY = "os:developer-mode";

function userScopedKey(base: string, uid: string): string {
  return `${base}:${uid || "anon"}`;
}

interface RecentAction {
  id: string;
  label: string;
  toolName: string;
  status: ActionStep["status"];
  at: number;
  summary?: string;
}

function conversationFromMemory(record: OperatorMemoryRecord): Conversation {
  const mode: OperatorMode =
    record.mode === "chat" || record.mode === "developer" ? record.mode : "agent";
  return {
    id: record.id,
    title: record.title,
    mode,
    model: record.model,
    providerId: record.providerId,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    startedAt: record.startedAt ?? null,
    endedAt: record.endedAt ?? null,
    durationSeconds: record.durationSeconds ?? 0,
    messages: (record.messages ?? []) as ChatMessage[],
    contents: (record.contents ?? []) as AgentContent[],
  };
}

/**
 * What the operator is told about earlier work. It is built from the saved
 * memory in the database, so it works on a computer that has never opened the
 * panel before. Keeping it compact matters: it rides along with every turn.
 */
function buildMemoryDigest(
  conversations: Conversation[],
  recent: RecentAction[],
  activeId: string | null,
): string {
  const sections: string[] = [];
  const past = conversations
    .filter((conversation) => conversation.id !== activeId)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 8);

  if (past.length > 0) {
    sections.push(
      "Saved conversations (most recent first):",
      ...past.map((conversation) => {
        const lastUser = [...conversation.messages].reverse().find((message) => message.role === "user")?.text;
        const lastReply = [...conversation.messages]
          .reverse()
          .find((message) => message.role === "assistant" && message.text)?.text;
        const actions = [
          ...new Set(
            conversation.messages
              .flatMap((message) => message.steps ?? [])
              .filter((step) => step.status === "done")
              .map((step) => step.label),
          ),
        ].slice(-6);
        return [
          `- ${new Date(conversation.updatedAt).toISOString().slice(0, 10)} [${conversation.mode}] ${conversation.title}`,
          lastUser ? `  asked: ${lastUser.replace(/\s+/g, " ").slice(0, 200)}` : "",
          lastReply ? `  outcome: ${lastReply.replace(/\s+/g, " ").slice(0, 240)}` : "",
          actions.length > 0 ? `  actions completed: ${actions.join("; ")}` : "",
        ]
          .filter(Boolean)
          .join("\n");
      }),
    );
  }

  const logged = recent.slice(0, 12);
  if (logged.length > 0) {
    sections.push(
      "Recent logged activity:",
      ...logged.map(
        (entry) =>
          `- ${entry.label}${entry.summary ? ` — ${entry.summary.slice(0, 140)}` : ""} [${entry.status}]`,
      ),
    );
  }

  return sections.join("\n").slice(0, 6000);
}

function timeAgo(timestamp: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

const noopSubscribe = () => () => {};
const wait = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));
const nowEpochMs = () => Date.now();

function readStored<T>(key: string): T | null {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

let localIdSeq = 0;
function makeLocalId(prefix: string): string {
  localIdSeq += 1;
  return `${prefix}_${localIdSeq}`;
}

import { FormattedChatMessage as FormattedReply } from "@/components/FormattedChatMessage";

const STARTER_PROMPTS = [
  "Give me a live summary of my pipeline and what needs attention",
  "Find 5 dental clinics in Austin with outdated websites and save them to Leads",
  "Plan and create a website redesign campaign for my unprocessed leads",
  "Run research, qualify my leads, and draft outreach emails",
];

export function DashboardChat({
  open,
  onClose,
  onDataMutated,
}: {
  open: boolean;
  onClose: () => void;
  onDataMutated: () => void;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const { user, workspaceToken, reconnectWorkspace } = useAuth();
  const presence = useAgentPresence();
  const confirmDialog = useConfirm();
  const narrate = presence.narrate;
  const cursorEnabled = presence.enabled;
  const setCursorEnabled = presence.setEnabled;
  const setAgentBusy = presence.setBusy;

  // Autopilot is the default: the operator runs the whole job. Operators who
  // want a pause before external/irreversible actions can switch it back on.
  const [confirmRisky, setConfirmRisky] = useState(() => {
    if (typeof window === "undefined") return false;
    return readStored<boolean>(userScopedKey(CONFIRM_KEY, user.uid)) === true;
  });
  const confirmRiskyRef = useRef(confirmRisky);

  const toggleConfirmRisky = () => {
    const next = !confirmRiskyRef.current;
    confirmRiskyRef.current = next;
    setConfirmRisky(next);
    try {
      window.localStorage.setItem(userScopedKey(CONFIRM_KEY, user.uid), JSON.stringify(next));
    } catch {
      /* storage unavailable */
    }
    narrate(
      next
        ? "Confirmations on — I'll pause before sending, deleting or writing to Sheets."
        : "Autopilot on — I won't stop to ask.",
    );
  };

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  // Keep an unsent composer draft across route changes and reloads.
  const [input, setInput] = useState(() => {
    if (typeof window === "undefined") return "";
    return readStored<string>(userScopedKey(DRAFT_KEY, user.uid)) ?? "";
  });

  useEffect(() => {
    try {
      const key = userScopedKey(DRAFT_KEY, user.uid);
      if (input) window.localStorage.setItem(key, JSON.stringify(input));
      else window.localStorage.removeItem(key);
    } catch {
      /* storage unavailable */
    }
  }, [input, user.uid]);
  const [busy, setBusyState] = useState(false);
  const [statusLabel, setStatusLabel] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmation | null>(null);
  const [resolvingConfirm, setResolvingConfirm] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [persistenceNotice, setPersistenceNotice] = useState<string | null>(null);
  const persistenceNoticeRef = useRef<string | null>(null);
  const notePersistenceFailure = useCallback(
    (message: string) => {
      if (persistenceNoticeRef.current === message) return;
      persistenceNoticeRef.current = message;
      setPersistenceNotice(message);
      narrate(message);
    },
    [narrate],
  );
  const [collapsed, setCollapsed] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [live, setLive] = useState(() => {
    if (typeof window === "undefined") return true;
    const stored = readStored<boolean>(userScopedKey(LIVE_KEY, user.uid));
    return stored === null ? true : stored;
  });
  const [liveNote, setLiveNote] = useState<string | null>(null);
  const [view, setView] = useState<"chat" | "history">("chat");
  // The panel only exists in the browser: its saved position and work log come
  // from localStorage, and mounting after hydration keeps those reads out of
  // effects and out of the server render.
  const hydrated = useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );
  const [recent, setRecent] = useState<RecentAction[]>(() => {
    if (typeof window === "undefined") return [];
    const stored = readStored<RecentAction[]>(userScopedKey(RECENT_KEY, user.uid));
    return Array.isArray(stored) ? stored.slice(0, RECENT_LIMIT) : [];
  });
  const [dockPos, setDockPos] = useState<{ x: number; y: number } | null>(() => {
    if (typeof window === "undefined") return null;
    const stored = readStored<{ x: number; y: number }>(userScopedKey(DOCK_KEY, user.uid));
    return stored && Number.isFinite(stored.x) && Number.isFinite(stored.y) ? stored : null;
  });
  const [dragging, setDragging] = useState(false);
  const [now, setNow] = useState(() => nowEpochMs());
  const [sessionSeconds, setSessionSeconds] = useState(0);
  const lastActivityRef = useRef<number>(0);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [attachNotice, setAttachNotice] = useState<string | null>(null);
  const [fileDrag, setFileDrag] = useState(false);
  const [voice, setVoice] = useState<VoiceNote | null>(null);
  const [recording, setRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [recordError, setRecordError] = useState<string | null>(null);
  const [transcribing, setTranscribing] = useState(false);
  const [waveBars, setWaveBars] = useState<number[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const transcriptRef = useRef("");
  const recordTimerRef = useRef<number | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const waveTimerRef = useRef<number | null>(null);
  const recordSecondsRef = useRef(0);

  const visionCapable = true;
  const audioCapable = true;

  // Operator modes: chat answers only, agent operates the app, developer
  // diagnoses and proposes patches.
  const [mode, setMode] = useState<OperatorMode>(() => {
    const stored = typeof window === "undefined" ? null : readStored<OperatorMode>(userScopedKey(MODE_KEY, user.uid));
    return stored === "auto" || stored === "chat" || stored === "agent" || stored === "developer"
      ? stored
      : "auto";
  });
  // Developer mode is switched on from Settings, never from the operator menu.
  const [developerEnabled, setDeveloperEnabled] = useState(() => {
    if (typeof window === "undefined") return false;
    try {
      return window.localStorage.getItem(DEVELOPER_MODE_KEY) === "true";
    } catch {
      return false;
    }
  });

  useEffect(() => {
    const sync = () => {
      let enabled = false;
      try {
        enabled = window.localStorage.getItem(DEVELOPER_MODE_KEY) === "true";
      } catch {
        enabled = false;
      }
      setDeveloperEnabled(enabled);
      // Turning developer mode off from Settings also leaves that mode behind.
      if (!enabled) setMode((current) => (current === "developer" ? "agent" : current));
    };
    window.addEventListener("storage", sync);
    window.addEventListener(DEVELOPER_MODE_KEY, sync);
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener(DEVELOPER_MODE_KEY, sync);
    };
  }, []);
  const [dockMode, setDockMode] = useState<DockMode>(() => {
    const stored = typeof window === "undefined" ? null : readStored<DockMode>(userScopedKey(DOCK_MODE_KEY, user.uid));
    return stored === "docked" ? "docked" : "floating";
  });

  // The docked/floating choice and the floating panel's position belong to the
  // account, not to one browser, so they are stored in the settings document.
  const prefsReadyRef = useRef(false);

  useEffect(() => {
    let active = true;
    void getSettings(user.uid)
      .then((settings) => {
        if (!active) return;
        try {
          const prefs = settings.ui_prefs
            ? (JSON.parse(settings.ui_prefs) as {
                dockMode?: DockMode;
                x?: number;
                y?: number;
                operatorMode?: OperatorMode;
                liveMonitoring?: boolean;
                confirmRiskyActions?: boolean;
                showCursor?: boolean;
                showCursorV2?: boolean;
              })
            : null;
          if (prefs?.dockMode === "docked" || prefs?.dockMode === "floating") setDockMode(prefs.dockMode);
          if (Number.isFinite(prefs?.x) && Number.isFinite(prefs?.y)) {
            setDockPos({ x: Number(prefs?.x), y: Number(prefs?.y) });
          }
          // Saved operator switches win over this browser's local copy, so a
          // toggle turned off on one device stays off everywhere.
          if (
            prefs?.operatorMode === "auto" ||
            prefs?.operatorMode === "chat" ||
            prefs?.operatorMode === "agent" ||
            prefs?.operatorMode === "developer"
          ) {
            setMode(prefs.operatorMode);
          }
          if (typeof prefs?.liveMonitoring === "boolean") setLive(prefs.liveMonitoring);
          if (typeof prefs?.confirmRiskyActions === "boolean") {
            confirmRiskyRef.current = prefs.confirmRiskyActions;
            setConfirmRisky(prefs.confirmRiskyActions);
          }
          // On by default; legacy showCursor=false was auto-persisted by
          // the old default-off build and is not an explicit choice.
          setCursorEnabled(resolveShowCursor(prefs));
        } catch {
          /* a corrupt preference falls back to the defaults */
        }
        prefsReadyRef.current = true;
      })
      .catch(() => {
        prefsReadyRef.current = true;
      });
    return () => {
      active = false;
    };
  }, [setCursorEnabled, user.uid]);

  useEffect(() => {
    if (!prefsReadyRef.current) return;
    const prefs = {
      dockMode,
      operatorMode: mode,
      liveMonitoring: live,
      confirmRiskyActions: confirmRisky,
      showCursor: cursorEnabled,
      showCursorV2: cursorEnabled,
      ...(dockPos ? { x: dockPos.x, y: dockPos.y } : {}),
    };
    void saveSettings(user.uid, { ui_prefs: JSON.stringify(prefs) }).catch(() =>
      notePersistenceFailure("Operator preferences could not be saved to your account; they are kept in this browser only."),
    );
  }, [dockMode, dockPos, user.uid, mode, live, confirmRisky, cursorEnabled, notePersistenceFailure]);
  const [conversations, setConversations] = useState<Conversation[]>(() => {
    if (typeof window === "undefined") return [];
    const stored = readStored<Conversation[]>(userScopedKey(CONV_KEY, user.uid));
    return Array.isArray(stored) ? stored : [];
  });
  const [activeId, setActiveId] = useState<string | null>(() => {
    if (typeof window === "undefined") return null;
    return readStored<string>(userScopedKey(ACTIVE_KEY, user.uid));
  });
  const [search, setSearch] = useState("");
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  const modeRef = useRef<OperatorMode>(mode);
  const activeIdRef = useRef<string | null>(activeId);

  const setBusy = (value: boolean) => {
    setBusyState(value);
    setAgentBusy(value);
  };

  const historyRef = useRef<AgentContent[]>([]);
  const knowledgeRef = useRef<string>("");
  const pathnameRef = useRef(pathname);
  const cancelledRef = useRef(false);
  const runAbortRef = useRef<AbortController | null>(null);
  /** Bumped on reset/open/clear so a stale run can never write into a new chat. */
  const runGenerationRef = useRef(0);
  const resolvingConfirmRef = useRef(false);
  const phaseRef = useRef("Working");
  const lastProgressRef = useRef(0);
  const checkpointRef = useRef<AgentRunCheckpoint | null>(null);
  const [interruptedRun, setInterruptedRun] = useState<AgentRunCheckpoint | null>(null);

  const noteProgress = (phase: string, stepsDone?: number) => {
    phaseRef.current = phase;
    lastProgressRef.current = nowEpochMs();
    const cp = checkpointRef.current;
    if (cp) {
      cp.phase = phase;
      cp.lastProgressAt = lastProgressRef.current;
      if (stepsDone !== undefined) cp.stepsDone = stepsDone;
      try { window.localStorage.setItem(userScopedKey(CHECKPOINT_KEY, user.uid), JSON.stringify(cp)); } catch { /* storage unavailable */ }
    }
  };
  const stopRun = () => {
    if (cancelledRef.current) return;
    cancelledRef.current = true;
    runAbortRef.current?.abort();
    setStopping(true);
    setStatusLabel("Stopping after the current step…");
    narrate("Stopping after the current step. Anything already completed stays saved.");
  };
  /** Reset/open/clear: abort in-flight work and invalidate its generation. */
  const abortRunForReset = useCallback(() => {
    runGenerationRef.current += 1;
    cancelledRef.current = true;
    runAbortRef.current?.abort();
    runAbortRef.current = null;
    resolvingConfirmRef.current = false;
    setResolvingConfirm(false);
    setStopping(false);
    checkpointRef.current = null;
    try {
      window.localStorage.removeItem(userScopedKey(CHECKPOINT_KEY, user.uid));
    } catch {
      /* storage unavailable */
    }
  }, [user.uid]);
  // Bulk jobs pause between chunks; Stop still wins through cancelledRef.
  const batchPauseRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const dockRef = useRef<HTMLDivElement | null>(null);
  const dockPosRef = useRef<{ x: number; y: number } | null>(dockPos);
  const dragStartRef = useRef<{ pointerX: number; pointerY: number; left: number; top: number } | null>(null);
  const conversationsRef = useRef<Conversation[]>(conversations);
  const memoryReadyRef = useRef(false);
  const memoryTimerRef = useRef<number | null>(null);
  /** Set after a 400/403: that autosave can never succeed, so it stops retrying. */
  const memoryWriteBlockedRef = useRef(false);

  useEffect(() => {
    pathnameRef.current = pathname;
  }, [pathname]);

  useEffect(() => {
    conversationsRef.current = conversations;
  }, [conversations]);

  // If memory is cleared from Settings while this panel is mounted, empty the
  // panel too; otherwise its next save would write the old thread straight back.
  useEffect(() => {
    const onCleared = () => {
      conversationsRef.current = [];
      historyRef.current = [];
      activeIdRef.current = null;
      setConversations([]);
      setActiveId(null);
      setMessages([]);
      setRecent([]);
      setPendingConfirm(null);
      abortRunForReset();
      setBusy(false);
      setStatusLabel(null);
    };
    window.addEventListener(OPERATOR_MEMORY_CLEARED, onCleared);
    window.addEventListener(ACCOUNT_SWITCHED_EVENT, onCleared);
    return () => {
      window.removeEventListener(OPERATOR_MEMORY_CLEARED, onCleared);
      window.removeEventListener(ACCOUNT_SWITCHED_EVENT, onCleared);
    };
    // setBusy is a stable wrapper around state setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [abortRunForReset]);

  // Memory lives in the database strictly scoped to user.uid. Never merge or
  // re-upload local browser entries from another account into Supabase.
  useEffect(() => {
    let active = true;
    memoryReadyRef.current = false;
    void loadOperatorMemory(user.uid)
      .then((records) => {
        if (!active) return;
        const remote = records
          .map(conversationFromMemory)
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, 40);
        setConversations(remote);
        conversationsRef.current = remote;
        const restore = remote.find((conversation) => conversation.id === activeIdRef.current) ?? null;
        if (restore) {
          historyRef.current = restore.contents ?? [];
          setMessages(restore.messages ?? []);
          setMode(restore.mode);
          if (restore.startedAt && !restore.endedAt) {
            setSessionSeconds(
              Math.max(restore.durationSeconds ?? 0, Math.floor((Date.now() - restore.startedAt) / 1000)),
            );
          } else {
            setSessionSeconds(restore.durationSeconds ?? 0);
          }
        } else {
          historyRef.current = [];
          activeIdRef.current = null;
          setActiveId(null);
          setMessages([]);
          setSessionSeconds(0);
        }
      })
      .catch(() => {
        if (active) {
          notePersistenceFailure("Saved conversations could not be loaded from your account. New messages still work, but history may be missing until this succeeds.");
        }
      })
      .finally(() => {
        if (active) memoryReadyRef.current = true;
      });
    return () => {
      active = false;
    };
  }, [user.uid, notePersistenceFailure]);

  useEffect(() => {
    try {
      window.localStorage.setItem(userScopedKey(RECENT_KEY, user.uid), JSON.stringify(recent));
    } catch {
      /* storage unavailable */
    }
  }, [recent, user.uid]);

  useEffect(() => {
    modeRef.current = mode;
    try {
      window.localStorage.setItem(userScopedKey(MODE_KEY, user.uid), JSON.stringify(mode));
    } catch {
      /* storage unavailable */
    }
  }, [mode, user.uid]);

  // Live monitoring and confirmation preferences must survive a refresh too.
  useEffect(() => {
    try {
      window.localStorage.setItem(userScopedKey(LIVE_KEY, user.uid), JSON.stringify(live));
    } catch {
      /* storage unavailable */
    }
  }, [live, user.uid]);

  useEffect(() => {
    try {
      window.localStorage.setItem(userScopedKey(CONFIRM_KEY, user.uid), JSON.stringify(confirmRisky));
    } catch {
      /* storage unavailable */
    }
  }, [confirmRisky, user.uid]);

  useEffect(() => {
    try {
      window.localStorage.setItem(userScopedKey(DOCK_MODE_KEY, user.uid), JSON.stringify(dockMode));
    } catch {
      /* storage unavailable */
    }
    document.body.dataset.operatorDock = dockMode === "docked" && open ? "true" : "false";
    return () => {
      delete document.body.dataset.operatorDock;
    };
  }, [dockMode, open, user.uid]);

  useEffect(() => {
    activeIdRef.current = activeId;
    try {
      const k = userScopedKey(ACTIVE_KEY, user.uid);
      if (activeId) window.localStorage.setItem(k, JSON.stringify(activeId));
      else window.localStorage.removeItem(k);
    } catch {
      /* storage unavailable */
    }
  }, [activeId, user.uid]);

  useEffect(() => {
    try {
      window.localStorage.setItem(userScopedKey(CONV_KEY, user.uid), JSON.stringify(conversations.slice(0, 40)));
    } catch {
      /* storage unavailable */
    }
  }, [conversations, user.uid]);

  // Persist the open conversation — transcript, action log and model context —
  // on every change, lightly debounced so a streaming reply is not one write
  // per token. Nothing is written until the database memory has loaded.
  useEffect(() => {
    if (memoryWriteBlockedRef.current) return undefined;
    const current = conversations.find((conversation) => conversation.id === activeIdRef.current);
    if (!current) return undefined;
    // Nothing is saved before memory loads, before the account is known, or for
    // a conversation that still has no messages — those empty writes were the
    // ones looping against /api/data and filling the console with 400s.
    if (
      !isOperatorAutosaveReady({
        userId: user.uid,
        messages: current.messages,
        memoryReady: memoryReadyRef.current,
      })
    ) {
      return undefined;
    }
    if (memoryTimerRef.current) window.clearTimeout(memoryTimerRef.current);
    memoryTimerRef.current = window.setTimeout(() => {
      void saveOperatorMemory(user.uid, current).catch((err: unknown) => {
        if (isFatalAutosaveError(err)) memoryWriteBlockedRef.current = true;
        notePersistenceFailure("This conversation could not be saved to your account yet. It is kept in this browser; check your connection before reloading.");
      });
    }, 900);
    return () => {
      if (memoryTimerRef.current) window.clearTimeout(memoryTimerRef.current);
    };
  }, [conversations, user.uid, notePersistenceFailure]);

  // Keep the open conversation saved as it grows, so reopening the operator
  // (or reloading) returns the same thread, action log included.
  useEffect(() => {
    if (!hydrated || !activeId || messages.length === 0) return;
    setConversations((prev) => {
      const existing = prev.find((item) => item.id === activeId);
      const firstUser = messages.find((message) => message.role === "user");
      const title = existing?.title || (firstUser?.text ?? "New conversation").slice(0, 70);
      const modelUsed = [...messages].reverse().find((message) => message.modelUsed)?.modelUsed;
      // Base64 media is stripped before persisting: the transcript, file names
      // and the conversation survive, without filling the browser's storage quota.
      const storedMessages = messages.map((message) => ({
        ...message,
        attachments: message.attachments?.map((attachment) => ({ name: attachment.name })),
      }));
      const storedContents = historyRef.current.map((turn) => ({
        ...turn,
        parts: turn.parts.map((part) =>
          part.inlineData
            ? { text: part.inlineData.mimeType.startsWith("image/") ? "[image attached]" : "[voice note attached]" }
            : part,
        ),
      }));
      const existingDuration =
        existing?.startedAt && !existing?.endedAt
          ? Math.max(existing.durationSeconds ?? 0, Math.floor((Date.now() - existing.startedAt) / 1000))
          : (existing?.durationSeconds ?? 0);
      const entry: Conversation = {
        id: activeId,
        title,
        mode: existing?.mode ?? modeRef.current,
        model: modelUsed || existing?.model,
        providerId: existing?.providerId,
        createdAt: existing?.createdAt ?? Date.now(),
        updatedAt: Date.now(),
        startedAt: existing?.startedAt ?? Date.now(),
        endedAt: existing?.endedAt ?? null,
        durationSeconds: existingDuration,
        messages: storedMessages,
        contents: storedContents,
      };
      return [entry, ...prev.filter((item) => item.id !== activeId)].slice(0, 40);
    });
  }, [messages, activeId, hydrated]);

  useEffect(() => {
    if (view !== "history") return undefined;
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [view]);

  useEffect(() => {
    if (!open) return;
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [open, messages, pendingConfirm, busy]);

  useEffect(() => {
    if (open) {
      const t = setTimeout(() => inputRef.current?.focus(), 60);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [open]);

  // Tick a visible clock while the agent is working so progress is legible.
  useEffect(() => {
    if (!busy) return undefined;
    const id = window.setInterval(() => setElapsed((value) => value + 1), 1000);
    return () => window.clearInterval(id);
  }, [busy]);

  // Heartbeat: every 5s publish the real phase + time since last real
  // progress. Long AI/tool calls used to freeze the label and cursor with
  // no sign of life; now the status (and cursor label) keep telling the
  // truth, and a stuck phase says so instead of pretending.
  useEffect(() => {
    if (!busy) return undefined;
    if (!lastProgressRef.current) lastProgressRef.current = nowEpochMs();
    const id = window.setInterval(() => {
      const phase = phaseRef.current;
      const label = isStuck(lastProgressRef.current, nowEpochMs())
        ? stuckLabel(phase, lastProgressRef.current, nowEpochMs())
        : heartbeatLabel(phase, lastProgressRef.current, nowEpochMs());
      setStatusLabel(label);
      narrate(label.slice(0, 110));
    }, AGENT_HEARTBEAT_MS);
    return () => window.clearInterval(id);
  }, [busy, narrate]);

  // Resume after reload: a checkpoint with no live run means the previous
  // run was interrupted (reload/close/crash). Offer Continue; never
  // auto-replay actions that may already have happened.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        const cp = parseCheckpoint(window.localStorage.getItem(userScopedKey(CHECKPOINT_KEY, user.uid)));
        if (checkpointIsInterrupted(cp, false, nowEpochMs())) setInterruptedRun(cp);
      } catch { /* storage unavailable */ }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [user.uid]);

  const finalizeActiveSession = (overrideId?: string | null) => {
    const targetId = overrideId ?? activeIdRef.current;
    if (!targetId) return;
    const target = conversationsRef.current.find((item) => item.id === targetId);
    if (!target || !target.startedAt || target.endedAt) return;
    const endedAt = Date.now();
    const durationSeconds = Math.max(
      target.durationSeconds ?? 0,
      Math.max(1, Math.round((endedAt - target.startedAt) / 1000)),
    );
    const finalized: Conversation = {
      ...target,
      endedAt,
      durationSeconds,
      updatedAt: endedAt,
    };
    setConversations((prev) =>
      prev.map((item) => (item.id === targetId ? finalized : item)),
    );
    if (activeIdRef.current === targetId) {
      setSessionSeconds(durationSeconds);
    }
    if (memoryReadyRef.current && !memoryWriteBlockedRef.current) {
      void saveOperatorMemory(user.uid, finalized).catch((err: unknown) => {
        if (isFatalAutosaveError(err)) memoryWriteBlockedRef.current = true;
        notePersistenceFailure("This conversation could not be saved to your account yet. It is kept in this browser; check your connection before reloading.");
      });
    }
  };

  // Track live session duration against server-persisted startedAt and end on
  // 15 minutes of inactivity or panel close/collapse.
  useEffect(() => {
    if (!open || collapsed || !activeId) return undefined;
    const tick = () => {
      const current = conversationsRef.current.find((item) => item.id === activeId);
      if (!current?.startedAt) {
        setSessionSeconds(0);
        return;
      }
      if (current.endedAt) {
        setSessionSeconds(current.durationSeconds ?? 0);
        return;
      }
      const currentNow = Date.now();
      if (!busy && currentNow - lastActivityRef.current >= SESSION_INACTIVITY_MS) {
        finalizeActiveSession(current.id);
        return;
      }
      setSessionSeconds(Math.max(current.durationSeconds ?? 0, Math.floor((currentNow - current.startedAt) / 1000)));
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reads live refs safely
  }, [open, collapsed, activeId, busy]);

  useEffect(() => {
    lastActivityRef.current = nowEpochMs();
    const onPageHide = () => {
      finalizeActiveSession();
    };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- finalizes current session on hide
  }, [user.uid]);

  // "Full-time agent" presence: while idle and open, keep reading the workspace
  // and narrating what it notices, without taking any action on its own.
  useEffect(() => {
    if (!open || !live || busy || pendingConfirm) return undefined;
    let cancelled = false;
    const look = async () => {
      // A hidden tab never polls: this summary is a full workspace read.
      if (typeof document !== "undefined" && document.hidden) return;
      try {
        const summary = await buildQuickWorkspaceSummary(user.uid);
        if (cancelled) return;
        const lines = summary
          .split("\n")
          .map((line) => line.replace(/^#+\s*|^[-•*]\s*/, "").trim())
          .filter((line) => line.length > 8);
        const note = lines[1] ?? lines[0] ?? "Watching your workspace";
        setLiveNote(note.slice(0, 120));
        narrate(note.slice(0, 90));
      } catch {
        if (!cancelled) setLiveNote("Watching your workspace");
      }
    };
    void look();
    const id = window.setInterval(() => {
      // No background chatter: a hidden tab stops reading the live summary.
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void look();
    }, 30_000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [open, live, busy, pendingConfirm, user.uid, narrate]);

  const updateAssistantMessage = (msgId: string, updater: (msg: ChatMessage) => ChatMessage) => {
    setMessages((prev) => prev.map((m) => (m.id === msgId ? updater(m) : m)));
  };

  const recordRecent = (step: ActionStep) => {
    setRecent((prev) =>
      [
        {
          id: step.id,
          label: step.label,
          toolName: step.toolName,
          status: step.status,
          at: Date.now(),
          summary: step.summary,
        },
        ...prev.filter((entry) => entry.id !== step.id),
      ].slice(0, RECENT_LIMIT),
    );
  };

  const appendStep = (msgId: string, step: ActionStep) => {
    updateAssistantMessage(msgId, (m) => ({
      ...m,
      steps: [...(m.steps ?? []), step],
    }));
    recordRecent(step);
  };

  const patchStep = (msgId: string, stepId: string, patch: Partial<ActionStep>) => {
    updateAssistantMessage(msgId, (m) => ({
      ...m,
      steps: (m.steps ?? []).map((s) => (s.id === stepId ? { ...s, ...patch } : s)),
    }));
    if (patch.status) {
      const nextStatus = patch.status;
      setRecent((prev) =>
        prev.map((entry) =>
          entry.id === stepId
            ? { ...entry, status: nextStatus, summary: patch.summary ?? entry.summary }
            : entry,
        ),
      );
    }
  };

  const persistDock = (next: { x: number; y: number } | null) => {
    dockPosRef.current = next;
    setDockPos(next);
    try {
      const k = userScopedKey(DOCK_KEY, user.uid);
      if (next) window.localStorage.setItem(k, JSON.stringify(next));
      else window.localStorage.removeItem(k);
    } catch {
      /* storage unavailable */
    }
  };

  const onHeaderPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (window.innerWidth < 900 || dockMode === "docked") return;
    const target = event.target as HTMLElement;
    if (target.closest("button, a, input, textarea, select")) return;
    const dock = dockRef.current;
    if (!dock) return;
    const rect = dock.getBoundingClientRect();
    dragStartRef.current = {
      pointerX: event.clientX,
      pointerY: event.clientY,
      left: rect.left,
      top: rect.top,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
  };

  const onHeaderPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    const dock = dockRef.current;
    if (!start || !dock) return;
    const width = dock.offsetWidth;
    const height = dock.offsetHeight;
    const x = Math.min(
      Math.max(8, start.left + (event.clientX - start.pointerX)),
      Math.max(8, window.innerWidth - width - 8),
    );
    const y = Math.min(
      Math.max(8, start.top + (event.clientY - start.pointerY)),
      Math.max(8, window.innerHeight - height - 8),
    );
    dockPosRef.current = { x, y };
    setDockPos({ x, y });
  };

  const onHeaderPointerUp = () => {
    if (!dragStartRef.current) return;
    dragStartRef.current = null;
    setDragging(false);
    persistDock(dockPosRef.current);
  };

  const resetDock = () => {
    dragStartRef.current = null;
    setDragging(false);
    persistDock(null);
  };

  /**
   * Check that an action actually changed something. Navigation is confirmed
   * against the live route; data actions are confirmed against the tool's own
   * result. A step is only marked "verified" when this passes.
   */
  const verifyAction = async (
    toolName: string,
    result: { ok: boolean; summary: string; data: Record<string, unknown>; navigatedTo?: AppRoute },
    routeArg: string | null,
  ): Promise<{ verified: boolean; note: string }> => {
    if (!result.ok) return { verified: false, note: "Action failed" };
    if (toolName === "navigate_to_page") {
      const want = result.navigatedTo ?? routeArg;
      if (!want) return { verified: false, note: "No route returned" };
      for (let attempt = 0; attempt < 10; attempt += 1) {
        if (pathnameRef.current === want) return { verified: true, note: `Page is ${want}` };
        await wait(120);
      }
      return { verified: false, note: `Still on ${pathnameRef.current}` };
    }
    const data = (result.data ?? {}) as Record<string, unknown>;
    if (typeof data.error === "string" && data.error) return { verified: false, note: data.error };
    if (data.saved === false || data.updated === false || data.deleted === false) {
      return { verified: false, note: "The action reported no change" };
    }
    return { verified: true, note: "Change confirmed" };
  };

  const makeExecEnv = () => ({
    uid: user.uid,
    navigate: (route: AppRoute) => {
      if (pathnameRef.current !== route) {
        pathnameRef.current = route;
        router.push(route);
      }
    },
    onDataMutated,
    hasWorkspaceToken: () => Boolean(getWorkspaceAccessToken()),
  });

  /**
   * Bulk tools only queue a plan (exact ids + strict keep-status). The actual
   * work runs here, three items per request, so a 50-item job cannot time out
   * a single serverless call. Progress, Pause and Stop stay inside the chat.
   */
  const driveBatchPlan = async (
    assistantMsgId: string,
    stepId: string,
    toolName: string,
    result: ToolExecutionResult,
    env: AgentExecutionEnv,
  ): Promise<ToolExecutionResult> => {
    const plan = readOperatorBatchPlan(result.data);
    if (!plan) return result;
    const generation = runGenerationRef.current;

    batchPauseRef.current = false;
    const initial = operatorBatchProgressLine(plan, {
      done: 0,
      failed: 0,
      total: plan.itemIds.length,
      state: "working",
    });
    patchStep(assistantMsgId, stepId, {
      batch: true,
      paused: false,
      label: describeToolCall(toolName, undefined),
      summary: initial,
    });
    setStatusLabel(initial);

    const effectivePlan =
      plan.jobType === "research_and_rewrite" ? { ...plan, chunkSize: 1 } : plan;

    const run = await runOperatorBatchChunks({
      plan: effectivePlan,
      transport: (chunk) =>
        authedPost<OperatorBatchStepOutcome>(
          "/api/operator/batch-step",
          {
            jobType: effectivePlan.jobType,
            itemIds: chunk,
            keepInStatus: effectivePlan.keepInStatus,
            targetStatus: effectivePlan.keepInStatus,
            campaignId: effectivePlan.campaignId,
            instruction: effectivePlan.instruction,
            chunkSize: effectivePlan.chunkSize,
          },
          { retryTransient: false, timeoutMs: AGENT_BATCH_CHUNK_TIMEOUT_MS, signal: runAbortRef.current?.signal },
        ),
      shouldStop: () => cancelledRef.current || runGenerationRef.current !== generation,
      shouldPause: () => batchPauseRef.current,
      onProgress: (progress) => {
        const line = operatorBatchProgressLine(plan, progress);
        noteProgress(line, progress.done);
        setStatusLabel(line);
        // Cursor moves on real chunk progress, not on a fake animation.
        void presence.moveTo("[data-agent-page]", { label: line.slice(0, 80), click: false, dwellMs: 120 });
        patchStep(assistantMsgId, stepId, {
          summary: line,
          paused: progress.state === "paused",
        });
      },
    });

    if (run.processed.length > 0) env.onDataMutated();
    batchPauseRef.current = false;

    return {
      ok: run.failed.length < plan.itemIds.length,
      summary: operatorBatchCompletionSummary(plan, run),
      data: {
        ...result.data,
        batch_result: {
          processed: run.processed.length,
          failed: run.failed,
          stopped: run.stopped,
        },
      },
    };
  };

  const runAgentLoop = async (
    assistantMsgId: string,
    contents: AgentContent[],
    startRound: number,
    model?: string,
    runMode: OperatorMode = "agent",
    turnStartedAt?: number,
    generation: number = runGenerationRef.current,
  ) => {
    const isStaleRun = () => runGenerationRef.current !== generation;
    const effectiveStartedAt = turnStartedAt ?? nowEpochMs();
    let workingHistory = [...contents];
    let round = startRound;
    // Three consecutive rounds with no successful tool result means the model is
    // looping on a broken step. Stop and report instead of burning minutes.
    let failedRounds = 0;
    let activeModel = model;
    const narration: string[] = [];
    // Identical failed calls are never retried in a loop.
    const failedToolSignatures = new Set<string>();

    // Keep the model's running commentary in the reply bubble so the operator
    // reads what is happening instead of waiting on a silent panel.
    const showNarration = (line: string) => {
      const clean = line.trim();
      if (!clean) return;
      if (narration[narration.length - 1] === clean) return;
      narration.push(clean);
      updateAssistantMessage(assistantMsgId, (m) => ({ ...m, text: narration.join("\n\n") }));
    };

    while (round < MAX_TOOL_ROUNDS) {
      if (isStaleRun()) return;
      if (cancelledRef.current) {
        updateAssistantMessage(assistantMsgId, (m) => ({
          ...m,
          text: [m.text, AGENT_STOPPED_MESSAGE].filter(Boolean).join("\n\n"),
        }));
        return;
      }

      setStatusLabel(round === 0 ? "Thinking…" : "Reviewing results…");
      noteProgress(round === 0 ? "Thinking…" : "Reviewing results…", round);
      const summary = await withDeadline(
        buildQuickWorkspaceSummary(user.uid),
        AGENT_SUMMARY_TIMEOUT_MS,
        "Reading the workspace",
      ).catch(() => "");
      if (isStaleRun()) return;
      // One flat 8-attempt budget: a 429/timeout/empty reply rotates provider
      // automatically and never dumps "click Retry" after a single blip.
      const rawTurn = await runWithAutoRetry({
        label: "Operator turn",
        maxAttempts: MAX_PROCESS_ATTEMPTS,
        isRetryable: (err) => !cancelledRef.current && isRetryableProcessError(err),
        onRetry: ({ status, attempt, maxAttempts }) => {
          setStatusLabel(status);
          narrate(`Switching provider — ${status.replace(/^Attempt /, `attempt ${attempt + 1}`)} (${maxAttempts} tries max)`);
        },
        execute: () =>
          authedPost<AgentTurnResponse>(
            "/api/ai/chat",
            {
              contents: workingHistory,
              model: activeModel,
              mode: runMode,
              context: {
                currentPath: pathnameRef.current,
                workspaceConnected: Boolean(getWorkspaceAccessToken()),
                userEmail: user.email,
                userName: user.displayName,
                summary,
                knowledge: knowledgeRef.current,
                memory: buildMemoryDigest(conversationsRef.current, recent, activeIdRef.current),
              },
            },
            { retryTransient: false, timeoutMs: AGENT_AI_TURN_TIMEOUT_MS, signal: runAbortRef.current?.signal },
          ),
      });

      if (isStaleRun()) return;
      const turn = normalizeAgentTurnResponse(rawTurn);
      // Say so when the chosen model could not answer and another one did, so a
      // silent fallback never looks like the selected model was used.
      if (turn.modelUsed && activeModel && turn.modelUsed !== activeModel) {
        showNarration(`Note: ${activeModel} was unavailable, so this reply came from ${turn.modelUsed}.`);
      }
      if (turn.modelUsed) {
        activeModel = turn.modelUsed;
      }
      const modelContent = turn.modelContent;
      // Chat mode is conversation only: any tool call is ignored, never run.
      const requestedCalls = runMode === "chat" ? [] : turn.functionCalls;
      if (requestedCalls.length > 0) {
        showNarration(turn.text);
      }

      if (requestedCalls.length === 0) {
        if (isStaleRun()) return;
        workingHistory = [...workingHistory, modelContent];
        historyRef.current = workingHistory;
        const finishedAt = nowEpochMs();
        const responseTimeMs = Math.max(100, finishedAt - effectiveStartedAt);
        lastActivityRef.current = finishedAt;
        updateAssistantMessage(assistantMsgId, (m) => ({
          ...m,
          text: sanitizeOperatorReply([...narration, turn.text.trim()].filter(Boolean).join("\n\n")) || "Done.",
          modelUsed: turn.modelUsed,
          responseTimeMs,
          error: undefined,
          retryPrompt: undefined,
        }));
        return;
      }

      // Split non-gated vs confirmation-gated tool calls so safe actions (e.g. navigate_to_page) run immediately
      const safeCalls: AgentFunctionCall[] = [];
      const gatedCalls: AgentFunctionCall[] = [];
      for (const fc of requestedCalls) {
        const toolName = fc.name ?? "";
        if (confirmRiskyRef.current && isConfirmationRequired(toolName, fc.args)) {
          gatedCalls.push(fc);
        } else {
          safeCalls.push(fc);
        }
      }

      const env = makeExecEnv();
      const responses: { id?: string; name: string; response: Record<string, unknown> }[] = [];
      let successfulCalls = 0;

      for (const fc of safeCalls) {
        if (isStaleRun()) return;
        if (cancelledRef.current) break;
        const toolName = fc.name ?? "unknown_tool";
        const stepId = makeLocalId("step");
        const label = describeToolCall(toolName, fc.args);
        noteProgress(label);
        setStatusLabel(label);
        const routeArg = typeof fc.args?.route === "string" ? fc.args.route : null;
        void presence.moveTo(routeArg ? `[data-agent-nav="${routeArg}"]` : "[data-agent-page]", {
          label,
          click: true,
          dwellMs: 280,
        });
        appendStep(assistantMsgId, {
          id: stepId,
          toolName,
          label,
          status: "running",
        });

        const lastUserMessage = [...workingHistory]
          .reverse()
          .find((m) => m.role === "user")?.parts?.map((p) => p.text ?? "").join(" ") ?? "";
        const toolEnv = { ...env, userTextCorpus: lastUserMessage };
        const signature = toolCallSignature(toolName, fc.args);
        const guard = shouldSkipToolCall({
          name: toolName,
          args: fc.args,
          failedSignatures: failedToolSignatures,
          userText: lastUserMessage,
        });
        let attempts = 1;
        let res = guard.skip
          ? {
              ok: false,
              summary: "Skipped",
              data: { ok: false, skipped: true, error: guard.reason },
            }
          : await withDeadline(executeAgentTool(toolName, fc.args, toolEnv), AGENT_TOOL_TIMEOUT_MS, label);
        // One honest retry for transient failures of READ-ONLY tools only.
        // A mutating tool may already have landed; never run it twice.
        while (
          !guard.skip &&
          shouldRetryAgentTool(toolName) &&
          !res.ok &&
          !res.needsWorkspace &&
          attempts < 2 &&
          !cancelledRef.current &&
          !isStaleRun()
        ) {
          attempts += 1;
          await wait(700);
          res = await withDeadline(executeAgentTool(toolName, fc.args, toolEnv), AGENT_TOOL_TIMEOUT_MS, label);
        }
        if (!guard.skip) {
          if (res.ok) {
            failedToolSignatures.delete(signature);
            successfulCalls += 1;
          } else {
            failedToolSignatures.add(signature);
          }
        }
        if (isStaleRun()) return;
        res = await driveBatchPlan(assistantMsgId, stepId, toolName, res, env);
        if (isStaleRun()) return;
        const check = await verifyAction(toolName, res, routeArg);
        const stepStopped =
          cancelledRef.current && /signal is aborted|operation was aborted/i.test(res.summary ?? "");
        patchStep(assistantMsgId, stepId, {
          status: stepStopped ? "cancelled" : res.ok ? "done" : "error",
          summary: stepStopped
            ? "Stopped by you"
            : check.verified
              ? `${res.summary} · verified`
              : `${res.summary} · ${check.note}`,
          needsWorkspace: res.needsWorkspace,
          navigatedTo: res.navigatedTo,
          verified: check.verified,
          attempts,
        });
        narrate(res.summary ? `${label} — ${res.summary}`.slice(0, 110) : label);
        if (res.navigatedTo) {
          void presence.moveTo("[data-agent-page]", { label: `Now on ${res.navigatedTo}`, click: false, dwellMs: 620 });
        }
        responses.push({
          id: fc.id,
          name: toolName,
          response: res.data,
        });
      }

      if (isStaleRun()) return;
      if (cancelledRef.current) {
        updateAssistantMessage(assistantMsgId, (m) => ({
          ...m,
          text: [m.text, AGENT_STOPPED_MESSAGE].filter(Boolean).join("\n\n"),
        }));
        return;
      }

      if (gatedCalls.length > 0) {
        for (const fc of gatedCalls) {
          const toolName = fc.name ?? "unknown_tool";
          appendStep(assistantMsgId, {
            id: makeLocalId("await"),
            toolName,
            label: describeToolCall(toolName, fc.args),
            status: "awaiting",
            summary: "Waiting for your confirmation",
          });
        }
        setPendingConfirm({
          assistantMsgId,
          modelContent,
          baseHistory: workingHistory,
          priorResponses: responses,
          gatedCalls,
          round,
          model: activeModel,
        });
        setStatusLabel(null);
        setBusy(false);
        return;
      }

      const responseTurn: AgentContent = {
        role: "user",
        parts: responses.map((r) => ({
          functionResponse: {
            ...(r.id ? { id: r.id } : {}),
            name: r.name,
            response: r.response,
          },
        })),
      };

      workingHistory = [...workingHistory, modelContent, responseTurn];
      historyRef.current = workingHistory;
      round += 1;

      failedRounds = successfulCalls > 0 ? 0 : failedRounds + 1;
      if (failedRounds >= 3) {
        updateAssistantMessage(assistantMsgId, (m) => ({
          ...m,
          responseTimeMs: Math.max(100, nowEpochMs() - effectiveStartedAt),
          text: sanitizeOperatorReply(
            [
              ...narration,
              "I stopped after three steps that did not change anything, so this is not an endless retry loop. The blocker is real — check the last error above (usually a missing Google connection, an empty key, or a provider outage) and send \"continue\" once it is fixed.",
            ]
              .filter(Boolean)
              .join("\n\n"),
          ),
        }));
        return;
      }
    }

    updateAssistantMessage(assistantMsgId, (m) => ({
      ...m,
      responseTimeMs: Math.max(100, nowEpochMs() - effectiveStartedAt),
      text:
        m.text ||
        `I reached this run's safety limit (${MAX_TOOL_ROUNDS} steps) before the job was fully done. Everything so far is saved — send "continue" and I'll pick up exactly where I stopped.`,
    }));
  };

  const addFiles = async (files: File[]) => {
    setAttachNotice(null);
    if (files.length === 0) return;
    if (!visionCapable) {
      setAttachNotice(
        "The current AI model cannot read images. Configure a vision-capable model in Settings → AI Provider.",
      );
      return;
    }
    const room = MAX_ATTACHMENTS - attachments.length;
    if (room <= 0) {
      setAttachNotice(`You can attach up to ${MAX_ATTACHMENTS} images per message.`);
      return;
    }

    const accepted: Attachment[] = [];
    const problems: string[] = [];
    for (const file of files.slice(0, room)) {
      if (!IMAGE_TYPES.test(file.type)) {
        problems.push(`${file.name} is not a PNG, JPG, WEBP or GIF image.`);
        continue;
      }
      if (file.size > MAX_IMAGE_BYTES) {
        problems.push(`${file.name} is larger than 4 MB.`);
        continue;
      }
      try {
        const dataUrl = await readFileAsDataUrl(file);
        const data = dataUrl.split(",")[1] ?? "";
        if (!data) {
          problems.push(`${file.name} could not be read.`);
          continue;
        }
        accepted.push({
          id: `${Date.now()}-${file.name}-${accepted.length}`,
          name: file.name,
          mimeType: file.type,
          data,
          dataUrl,
          size: file.size,
        });
      } catch {
        problems.push(`${file.name} could not be read.`);
      }
    }

    if (accepted.length > 0) {
      setAttachments((prev) => [...prev, ...accepted].slice(0, MAX_ATTACHMENTS));
      narrate(`${accepted.length} image${accepted.length === 1 ? "" : "s"} attached.`);
    }
    if (problems.length > 0) setAttachNotice(problems.join(" "));
  };

  const stopAudioCapture = () => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    void audioCtxRef.current?.close().catch(() => undefined);
    audioCtxRef.current = null;
    if (waveTimerRef.current) {
      window.clearInterval(waveTimerRef.current);
      waveTimerRef.current = null;
    }
    if (recordTimerRef.current) {
      window.clearInterval(recordTimerRef.current);
      recordTimerRef.current = null;
    }
    setWaveBars([]);
  };

  const transcribe = async (note: { mimeType: string; data: string }) => {
    setTranscribing(true);
    try {
      const res = await authedPost<{ transcript: string }>("/api/ai/transcribe", { audio: note });
      setVoice((current) =>
        current && current.data === note.data ? { ...current, transcript: res.transcript } : current,
      );
      if (!res.transcript) setRecordError("No speech was detected in that recording.");
    } catch (err) {
      setRecordError(errorMessage(err));
    } finally {
      setTranscribing(false);
    }
  };

  const finishRecording = async () => {
    const mimeType = recorderRef.current?.mimeType?.split(";")[0] || "audio/webm";
    const chunks = chunksRef.current;
    const seconds = recordSecondsRef.current;
    stopAudioCapture();
    recognitionRef.current?.stop();
    recognitionRef.current = null;
    recorderRef.current = null;
    setRecording(false);
    if (chunks.length === 0) {
      setRecordError("Nothing was recorded. Check the microphone and try again.");
      return;
    }
    const blob = new Blob(chunks, { type: mimeType });
    const dataUrl = await readFileAsDataUrl(blob);
    const data = dataUrl.split(",")[1] ?? "";
    const transcript = transcriptRef.current.trim();
    setVoice({ mimeType, data, dataUrl, seconds, transcript });
    if (!transcript) void transcribe({ mimeType, data });
  };

  const startRecording = async () => {
    setRecordError(null);
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setRecordError("This browser cannot record audio. Type the note instead.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      transcriptRef.current = "";
      chunksRef.current = [];
      recordSecondsRef.current = 0;
      setRecordSeconds(0);

      const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : "audio/webm";
      const recorder = new MediaRecorder(stream, { mimeType });
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        void finishRecording();
      };
      recorderRef.current = recorder;
      recorder.start(250);
      setRecording(true);

      // Real input levels, so the user can see the microphone is live.
      try {
        const AudioCtor =
          window.AudioContext ??
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (AudioCtor) {
          const ctx = new AudioCtor();
          audioCtxRef.current = ctx;
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 64;
          ctx.createMediaStreamSource(stream).connect(analyser);
          const buffer = new Uint8Array(analyser.frequencyBinCount);
          waveTimerRef.current = window.setInterval(() => {
            analyser.getByteFrequencyData(buffer);
            setWaveBars(Array.from({ length: 20 }, (_, index) => Math.max(6, Math.round((buffer[index * 2] ?? 0) / 4))));
          }, 120);
        }
      } catch {
        /* the waveform is cosmetic; recording still works */
      }

      recordTimerRef.current = window.setInterval(() => {
        recordSecondsRef.current += 1;
        setRecordSeconds(recordSecondsRef.current);
        if (recordSecondsRef.current >= 120) recorderRef.current?.stop();
      }, 1000);

      // Browser speech recognition provides a free live transcript. When it is
      // missing, the selected provider transcribes the audio instead.
      const speechWindow = window as unknown as {
        SpeechRecognition?: new () => SpeechRecognitionLike;
        webkitSpeechRecognition?: new () => SpeechRecognitionLike;
      };
      const Recognition = speechWindow.SpeechRecognition ?? speechWindow.webkitSpeechRecognition;
      if (Recognition) {
        try {
          const recognition = new Recognition();
          recognition.continuous = true;
          recognition.interimResults = true;
          recognition.lang = navigator.language || "en-US";
          recognition.onresult = (event) => {
            let text = "";
            for (let index = 0; index < event.results.length; index += 1) {
              text += event.results[index]?.[0]?.transcript ?? "";
            }
            transcriptRef.current = text.trim();
          };
          recognition.onerror = () => undefined;
          recognition.start();
          recognitionRef.current = recognition;
        } catch {
          recognitionRef.current = null;
        }
      }

      narrate("Recording a voice note…");
    } catch {
      setRecordError("Microphone permission was refused. Allow it in your browser settings, or type the note instead.");
    }
  };

  const stopRecording = () => {
    if (recorderRef.current && recorderRef.current.state !== "inactive") {
      recorderRef.current.stop();
    } else {
      stopAudioCapture();
      setRecording(false);
    }
  };

  const cancelRecording = () => {
    chunksRef.current = [];
    transcriptRef.current = "";
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      recorder.onstop = null;
      recorder.stop();
    }
    recorderRef.current = null;
    recognitionRef.current?.stop();
    recognitionRef.current = null;
    stopAudioCapture();
    setRecording(false);
    setRecordSeconds(0);
    recordSecondsRef.current = 0;
    setRecordError(null);
  };

  const sendPrompt = async (promptText: string) => {
    const clean = promptText.trim();
    const pendingAttachments = attachments;
    const pendingVoice = voice;
    if ((!clean && pendingAttachments.length === 0 && !pendingVoice) || busy || pendingConfirm) return;
    if (!clean && pendingVoice && !pendingVoice.transcript && !audioCapable) {
      setRecordError(
        "This model cannot read audio and no transcript was produced. Type the note, or switch to an audio-capable model.",
      );
      return;
    }

    cancelledRef.current = false;
    setStopping(false);
    const generation = runGenerationRef.current;
    setView("chat");
    setInput("");
    setAttachments([]);
    setVoice(null);
    setAttachNotice(null);
    setRecordError(null);
    setElapsed(0);
    const nowMs = nowEpochMs();
    lastActivityRef.current = nowMs;
    if (!activeIdRef.current) {
      const id = makeLocalId("conv");
      activeIdRef.current = id;
      setActiveId(id);
      setSessionSeconds(0);
    } else {
      const existing = conversationsRef.current.find((item) => item.id === activeIdRef.current);
      if (existing?.endedAt) {
        const carrySeconds = existing.durationSeconds ?? 0;
        const resumedStart = nowMs - carrySeconds * 1000;
        setConversations((prev) =>
          prev.map((item) =>
            item.id === existing.id ? { ...item, startedAt: resumedStart, endedAt: null } : item,
          ),
        );
      }
    }
    cancelledRef.current = false;
    runAbortRef.current = new AbortController();
    checkpointRef.current = {
      prompt: clean, phase: "Preparing workspace context…",
      startedAt: nowEpochMs(), lastProgressAt: nowEpochMs(), stepsDone: 0,
    };
    setInterruptedRun(null);
    noteProgress("Preparing workspace context…", 0);
    setBusy(true);
    setStatusLabel("Preparing workspace context…");
    narrate("Reading your request and the current workspace…");
    void presence.moveTo("[data-agent-page]", {
      label: "Taking over the workspace",
      click: false,
      dwellMs: 180,
    });

    const parts: AgentPart[] = [];
    const promptWithVoice = [clean, pendingVoice?.transcript ? `Voice note transcript: ${pendingVoice.transcript}` : ""]
      .filter(Boolean)
      .join("\n\n");
    if (promptWithVoice) parts.push({ text: promptWithVoice });
    for (const file of pendingAttachments) {
      parts.push({ inlineData: { mimeType: file.mimeType, data: file.data } });
    }
    if (pendingVoice && audioCapable) {
      parts.push({ inlineData: { mimeType: pendingVoice.mimeType, data: pendingVoice.data } });
    }

    const userMsg: ChatMessage = {
      id: makeLocalId("u"),
      role: "user",
      text:
        clean ||
        (pendingVoice
          ? `Voice note (${formatSeconds(pendingVoice.seconds)})${pendingVoice.transcript ? `: “${pendingVoice.transcript}”` : ""}`
          : `${pendingAttachments.length} image${pendingAttachments.length === 1 ? "" : "s"} attached`),
      attachments:
        pendingAttachments.length > 0
          ? pendingAttachments.map((file) => ({ name: file.name, dataUrl: file.dataUrl }))
          : undefined,
      voice: pendingVoice ? { seconds: pendingVoice.seconds, transcript: pendingVoice.transcript } : undefined,
    };
    const assistantId = makeLocalId("a");
    const assistantMsg: ChatMessage = {
      id: assistantId,
      role: "assistant",
      text: "",
      steps: [],
    };
    setMessages((prev) => [...prev, userMsg, assistantMsg]);

    const prevHistory = historyRef.current;
    const nextHistory: AgentContent[] = [...prevHistory, { role: "user", parts }];

    try {
      const turnStartedAt = nowEpochMs();
      await getSettings(user.uid).catch(() => null);
      // Read the knowledge base once per request: it is the source of truth for
      // every draft, plan and claim the operator makes in this turn.
      knowledgeRef.current = await buildLiveKnowledgeDigest(user.uid).catch(() => "");
      if (runGenerationRef.current !== generation) return;
      await runAgentLoop(assistantId, nextHistory, 0, undefined, mode, turnStartedAt, generation);
    } catch (err) {
      if (runGenerationRef.current !== generation) return;
      // Only keep history clean if no tool exchange completed yet
      if (historyRef.current === prevHistory) {
        historyRef.current = prevHistory;
      }
      const stopped = isUserStop(err, cancelledRef.current);
      const msg = errorMessage(err);
      updateAssistantMessage(assistantId, (m) => ({
        ...m,
        error: stopped ? undefined : msg,
        retryPrompt: stopped ? undefined : clean,
        steps: stopped
          ? (m.steps ?? []).map((step) =>
              step.status === "running"
                ? { ...step, status: "cancelled" as const, summary: "Stopped by you" }
                : step,
            )
          : m.steps,
        text: stopped
          ? [m.text, AGENT_STOPPED_MESSAGE].filter(Boolean).join("\n\n")
          : m.text || "I ran into an error while handling that request.",
      }));
    } finally {
      if (runGenerationRef.current === generation) {
        checkpointRef.current = null;
        try { window.localStorage.removeItem(userScopedKey(CHECKPOINT_KEY, user.uid)); } catch { /* storage unavailable */ }
        setStatusLabel(null);
        setStopping(false);
        setBusy(false);
      }
    }
  };

  const resolveConfirmation = async (approved: boolean) => {
    // Ref guard: a double-click must never execute gated tools twice.
    if (!pendingConfirm || resolvingConfirmRef.current) return;
    resolvingConfirmRef.current = true;
    setResolvingConfirm(true);
    const pending = pendingConfirm;
    const generation = runGenerationRef.current;
    setPendingConfirm(null);
    setBusy(true);
    setElapsed(0);
    cancelledRef.current = false;
    setStopping(false);
    runAbortRef.current = new AbortController();
    narrate(approved ? "Running the action you confirmed." : "Cancelling that action.");

    try {
      const env = makeExecEnv();
      const gatedResponses: { id?: string; name: string; response: Record<string, unknown> }[] = [];

      updateAssistantMessage(pending.assistantMsgId, (m) => ({
        ...m,
        steps: (m.steps ?? []).filter((step) => step.status !== "awaiting"),
      }));

      for (const fc of pending.gatedCalls) {
        if (runGenerationRef.current !== generation) return;
        const toolName = fc.name ?? "unknown_tool";
        const stepId = makeLocalId("step");
        const label = describeToolCall(toolName, fc.args);

        if (!approved) {
          appendStep(pending.assistantMsgId, {
            id: stepId,
            toolName,
            label,
            status: "cancelled",
            summary: "Cancelled by user",
          });
          gatedResponses.push({
            id: fc.id,
            name: toolName,
            response: { cancelled_by_user: true, message: "The user declined to confirm this action." },
          });
          continue;
        }

        setStatusLabel(label);
        appendStep(pending.assistantMsgId, {
          id: stepId,
          toolName,
          label,
          status: "running",
        });
        try {
          const executed = await executeAgentTool(toolName, fc.args, env);
          if (runGenerationRef.current !== generation) return;
          const res = await driveBatchPlan(pending.assistantMsgId, stepId, toolName, executed, env);
          if (runGenerationRef.current !== generation) return;
          patchStep(pending.assistantMsgId, stepId, {
            status: res.ok ? "done" : "error",
            summary: res.summary,
            needsWorkspace: res.needsWorkspace,
            navigatedTo: res.navigatedTo,
          });
          gatedResponses.push({ id: fc.id, name: toolName, response: res.data });
        } catch (err) {
          const stopped = isUserStop(err, cancelledRef.current);
          const msg = stopped ? "Stopped by you" : errorMessage(err);
          patchStep(pending.assistantMsgId, stepId, {
            status: stopped ? "cancelled" : "error",
            summary: msg,
          });
          gatedResponses.push({
            id: fc.id,
            name: toolName,
            response: { ok: false, error: msg },
          });
        }
      }

      if (runGenerationRef.current !== generation) return;
      const allResponses = [...pending.priorResponses, ...gatedResponses];
      const responseTurn: AgentContent = {
        role: "user",
        parts: allResponses.map((r) => ({
          functionResponse: {
            ...(r.id ? { id: r.id } : {}),
            name: r.name,
            response: r.response,
          },
        })),
      };
      const nextHistory = [...pending.baseHistory, pending.modelContent, responseTurn];
      historyRef.current = nextHistory;
      await runAgentLoop(
        pending.assistantMsgId,
        nextHistory,
        pending.round + 1,
        pending.model,
        modeRef.current,
        nowEpochMs(),
        generation,
      );
    } catch (err) {
      if (runGenerationRef.current !== generation) return;
      const stopped = isUserStop(err, cancelledRef.current);
      const msg = errorMessage(err);
      updateAssistantMessage(pending.assistantMsgId, (m) => ({
        ...m,
        error: stopped ? undefined : msg,
        retryPrompt: stopped ? undefined : m.retryPrompt,
        steps: stopped
          ? (m.steps ?? []).map((step) =>
              step.status === "running"
                ? { ...step, status: "cancelled" as const, summary: "Stopped by you" }
                : step,
            )
          : m.steps,
        text: stopped
          ? [m.text, AGENT_STOPPED_MESSAGE].filter(Boolean).join("\n\n")
          : m.text || "I ran into an error while finishing that action.",
      }));
    } finally {
      resolvingConfirmRef.current = false;
      setResolvingConfirm(false);
      if (runGenerationRef.current === generation) {
        setStatusLabel(null);
        setStopping(false);
        setBusy(false);
      }
    }
  };

  const resetChat = () => {
    finalizeActiveSession();
    abortRunForReset();
    historyRef.current = [];
    activeIdRef.current = null;
    setActiveId(null);
    setPendingConfirm(null);
    setMessages([]);
    setSessionSeconds(0);
    setBusy(false);
    setStatusLabel(null);
    setView("chat");
  };

  const openConversation = (conversation: Conversation) => {
    if (conversation.id !== activeIdRef.current) {
      finalizeActiveSession();
    }
    abortRunForReset();
    historyRef.current = conversation.contents ?? [];
    activeIdRef.current = conversation.id;
    setActiveId(conversation.id);
    setMessages(conversation.messages ?? []);
    setMode(conversation.mode ?? "agent");
    if (conversation.startedAt && !conversation.endedAt) {
      setSessionSeconds(
        Math.max(
          conversation.durationSeconds ?? 0,
          Math.floor((nowEpochMs() - conversation.startedAt) / 1000),
        ),
      );
    } else {
      setSessionSeconds(conversation.durationSeconds ?? 0);
    }
    setPendingConfirm(null);
    setBusy(false);
    setStatusLabel(null);
    setView("chat");
  };

  const deleteConversation = (id: string) => {
    setConversations((prev) => prev.filter((item) => item.id !== id));
    void deleteOperatorMemory(user.uid, id).catch(() =>
      notePersistenceFailure("That conversation could not be deleted from your account; it may reappear on reload."),
    );
    if (activeIdRef.current === id) resetChat();
  };

  const commitRename = () => {
    if (!renaming) return;
    const value = renaming.value.trim();
    if (value) {
      setConversations((prev) =>
        prev.map((item) => (item.id === renaming.id ? { ...item, title: value } : item)),
      );
    }
    setRenaming(null);
  };

  const clearAllConversations = () => {
    setConversations([]);
    resetChat();
    void clearOperatorMemory(user.uid).catch(() =>
      notePersistenceFailure("Saved conversations could not be cleared from your account; they may reappear on reload."),
    );
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void sendPrompt(input);
    }
  };

  const filteredConversations = useMemo(() => {
    const query = search.trim().toLowerCase();
    const sorted = [...conversations].sort((a, b) => b.updatedAt - a.updatedAt);
    if (!query) return sorted;
    return sorted.filter(
      (conversation) =>
        conversation.title.toLowerCase().includes(query) ||
        conversation.messages.some((message) => message.text.toLowerCase().includes(query)),
    );
  }, [conversations, search]);

  const modeOptions: { value: OperatorMode; label: string; icon: typeof MessageSquare; hint: string }[] = [
    {
      value: "auto",
      label: "Auto",
      icon: Compass,
      hint: "Picks Chat for conversation and Operator for app actions automatically",
    },
    {
      value: "chat",
      label: "Chat",
      icon: MessageSquare,
      hint: "Conversation only — nothing in your workspace is changed",
    },
    {
      value: "agent",
      label: "Agent",
      icon: MousePointer2,
      hint: "Operate the app: research, campaigns, drafts and sends",
    },
    ...(developerEnabled
      ? [
          {
            value: "developer" as OperatorMode,
            label: "Developer",
            icon: Wrench,
            hint: "Diagnose problems and propose fixes",
          },
        ]
      : []),
  ];

  const liveLine = stopping
    ? "Stopping — cancelling the current step…"
    : busy
      ? statusLabel ?? "Working…"
    : pendingConfirm
      ? "Waiting for your confirmation"
      : live
        ? liveNote ?? "Watching your workspace"
        : "Monitoring paused";

  if (!hydrated) return null;

  // Closing the panel must not hide a run that is still going: keep a compact
  // progress chip on screen until the operator stops it or the job finishes.
  if (!open) {
    if (!busy) return null;
    return (
      <div className="agent-mini" role="status" aria-live="polite" aria-label="Operator is working">
        <span className="busy-dot" aria-hidden="true" />
        <span className="agent-mini-text">{liveLine}</span>
        <span className="agent-mini-elapsed">{elapsed}s</span>
        <button
          type="button"
          className="btn btn-sm agent-mini-stop"
          onClick={stopRun}
          disabled={stopping}
          aria-label={stopping ? "Stopping the operator" : "Stop the operator"}
        >
          <Square size={11} aria-hidden="true" />
          <span>{stopping ? "Stopping…" : "Stop"}</span>
        </button>
      </div>
    );
  }

  return (
    <motion.div
      ref={dockRef}
      className="agent-dock"
      data-collapsed={collapsed ? "true" : "false"}
      data-dragging={dragging ? "true" : "false"}
      data-dock={dockMode}
      data-mode={mode}
      initial={{ opacity: 0, y: 16, scale: 0.985 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ type: "spring", stiffness: 250, damping: 26 }}
      style={
        dockMode === "docked"
          ? undefined
          : dockPos
            ? { left: dockPos.x, top: dockPos.y, right: "auto", bottom: "auto" }
            : undefined
      }
      aria-label="Operator"
    >
      <div
        className="chat-header"
        onPointerDown={onHeaderPointerDown}
        onPointerMove={onHeaderPointerMove}
        onPointerUp={onHeaderPointerUp}
        onPointerCancel={onHeaderPointerUp}
        onDoubleClick={resetDock}
        title={dockPos ? "Drag to move · double-click to dock it back" : "Drag to move this panel"}
      >
        <div className="chat-header-title">
          <span className="chat-drag-grip" aria-hidden="true">
            <GripVertical size={13} />
          </span>
          <div className={`chat-avatar${busy ? " busy" : ""}`}>
            <Bot size={18} aria-hidden="true" />
          </div>
          <div style={{ minWidth: 0 }}>
            <div className="chat-title-row">
              <div className="chat-title">Operator</div>
              {activeId && sessionSeconds > 0 && (
                <span className="chat-session-timer" title="Chat session duration">
                  <Clock size={11} aria-hidden="true" />
                  <span>{formatSessionDuration(sessionSeconds)}</span>
                </span>
              )}
            </div>
            <div className="chat-live-line" data-busy={busy ? "true" : "false"} title={liveLine}>
              <span className="chat-live-dot" />
              <span className="chat-live-text">{liveLine}</span>
              {busy && <span className="chat-elapsed">{elapsed}s</span>}
            </div>
          </div>
        </div>
        <div className="chat-header-tools">
          {busy && (
            <button
              type="button"
              className="btn btn-sm btn-danger chat-stop-btn"
              onClick={stopRun}
              disabled={stopping}
              aria-label={stopping ? "Stopping the operator" : "Stop the operator"}
            >
              <Square size={11} aria-hidden="true" />
              <span>{stopping ? "Stopping…" : "Stop"}</span>
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() =>
              setCollapsed((value) => {
                if (!value) finalizeActiveSession();
                return !value;
              })
            }
            title={collapsed ? "Expand operator" : "Collapse operator"}
            aria-label={collapsed ? "Expand operator" : "Collapse operator"}
            aria-expanded={!collapsed}
          >
            {collapsed ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
          </button>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() => {
              finalizeActiveSession();
              onClose();
            }}
            title="Close operator"
            aria-label="Close operator"
          >
            <X size={15} />
          </button>
        </div>
        <div className="chat-toolbar">
        <div className="agent-mode-switch" role="group" aria-label="Operator mode">
          {modeOptions.map((option) => {
            const Icon = option.icon;
            return (
              <button
                key={option.value}
                type="button"
                className="agent-mode"
                data-on={mode === option.value ? "true" : "false"}
                aria-pressed={mode === option.value}
                title={option.hint}
                onClick={() => setMode(option.value)}
              >
                <Icon size={12} aria-hidden="true" />
                <span>{option.label}</span>
              </button>
            );
          })}
        </div>
        <div className="chat-toolbar-actions">
          <button
            type="button"
            className="btn btn-sm btn-ghost chat-toggle-btn"
            data-on={dockMode === "docked" ? "true" : "false"}
            onClick={() => setDockMode((value) => (value === "docked" ? "floating" : "docked"))}
            title={dockMode === "docked" ? "Float the operator (draggable)" : "Dock the operator to the right"}
            aria-label={dockMode === "docked" ? "Float the operator" : "Dock the operator"}
            aria-pressed={dockMode === "docked"}
          >
            <PanelRight size={13} />
          </button>
          <button
            type="button"
            className="btn btn-sm btn-ghost chat-toggle-btn"
            data-on={view === "history" ? "true" : "false"}
            onClick={() => setView((value) => (value === "history" ? "chat" : "history"))}
            title={view === "history" ? "Back to the conversation" : "Recent work history"}
            aria-label={view === "history" ? "Back to the conversation" : "Recent work history"}
            aria-pressed={view === "history"}
          >
            <History size={13} />
          </button>
          <Menu label="Operator settings" align="end" className="chat-overflow" trigger={<MoreHorizontal size={14} />}>
            {(close) => (
              <>
                <MenuItem
                  onClick={() => {
                    toggleConfirmRisky();
                    close();
                  }}
                  hint={confirmRisky ? "on" : "off"}
                >
                  {confirmRisky ? <ShieldAlert size={13} /> : <ShieldCheck size={13} />}
                  <span style={{ display: "grid", gap: 2, textAlign: "left" }}>
                    <span>Confirm risky actions</span>
                    <span className="tiny muted" style={{ fontWeight: 400 }}>
                      {confirmRisky
                        ? "Pauses before sending, deleting or writing to Sheets"
                        : "Autopilot: external actions run without asking"}
                    </span>
                  </span>
                </MenuItem>
                <MenuItem
                  onClick={() => {
                    const next = !cursorEnabled;
                    setCursorEnabled(next);
                    if (next) narrate("AI cursor on — I'll show every move.");
                    close();
                  }}
                  hint={cursorEnabled ? "on" : "off"}
                >
                  <MousePointer2 size={13} />
                  <span style={{ display: "grid", gap: 2, textAlign: "left" }}>
                    <span>Show AI cursor</span>
                    <span className="tiny muted" style={{ fontWeight: 400 }}>
                      Draws a pointer while the Operator navigates pages
                    </span>
                  </span>
                </MenuItem>
                <MenuItem
                  onClick={() => {
                    setLive((value) => {
                      const next = !value;
                      if (next) narrate("Back on watch — reading the workspace.");
                      else narrate("Monitoring paused.");
                      return next;
                    });
                    close();
                  }}
                  hint={live ? "on" : "paused"}
                >
                  {live ? <Pause size={13} /> : <Play size={13} />}
                  <span style={{ display: "grid", gap: 2, textAlign: "left" }}>
                    <span>Live monitoring</span>
                    <span className="tiny muted" style={{ fontWeight: 400 }}>
                      Keeps the Operator watching workspace changes as you work
                    </span>
                  </span>
                </MenuItem>
                {messages.length > 0 ? (
                  <>
                    <MenuSeparator />
                    <MenuItem
                      onClick={() => {
                        resetChat();
                        close();
                      }}
                    >
                      <RotateCcw size={13} />
                      <span>New conversation</span>
                    </MenuItem>
                  </>
                ) : null}
              </>
            )}
          </Menu>
        </div>
        </div>
      </div>

      {collapsed ? null : (
      <>
      {persistenceNotice && (
        <div className="banner" data-tone="bad" role="alert" style={{ margin: "8px 12px 0", padding: "8px 11px", fontSize: 12.4 }}>
          <span>{persistenceNotice}</span>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            style={{ marginLeft: "auto" }}
            onClick={() => {
              persistenceNoticeRef.current = null;
              setPersistenceNotice(null);
            }}
          >
            Dismiss
          </button>
        </div>
      )}
      <div className="chat-messages" ref={scrollRef}>
        {view === "history" ? (
          <div className="agent-history">
            <div className="agent-convos">
              <div className="agent-history-head">
                <div>
                  <div className="strong">Conversations</div>
                  <div className="tiny">
                    {conversations.length > 0
                      ? `${conversations.length} saved to your account`
                      : "Nothing saved yet"}
                  </div>
                </div>
                <div className="row" style={{ gap: 4 }}>
                  <button type="button" className="btn btn-sm" onClick={resetChat} title="New chat">
                    <Plus size={12} aria-hidden="true" />
                    <span>New</span>
                  </button>
                  {conversations.length > 0 && (
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={() => {
                        void confirmDialog({
                          title: "Clear the operator's memory?",
                          message:
                            "Every saved conversation and action log is deleted from your account, and the operator will not remember any of it. This cannot be undone.",
                          confirmLabel: "Clear memory",
                          tone: "bad",
                        }).then((ok) => {
                          if (ok) clearAllConversations();
                        });
                      }}
                      title="Clear all conversations"
                      aria-label="Clear all conversations"
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>

              <label className="agent-search">
                <Search size={13} aria-hidden="true" />
                <input
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Search conversations"
                  aria-label="Search conversations"
                />
              </label>

              {filteredConversations.length === 0 ? (
                <p className="agent-convos-empty">
                  Conversations, their messages and every action are remembered in your account — on any device.
                  Start one from the chat tab.
                </p>
              ) : (
                <ul className="agent-convos-list">
                  {filteredConversations.map((conversation) => (
                    <li key={conversation.id} className="agent-convo" data-active={conversation.id === activeId}>
                      {renaming?.id === conversation.id ? (
                        <form
                          className="agent-convo-rename"
                          onSubmit={(event) => {
                            event.preventDefault();
                            commitRename();
                          }}
                        >
                          <input
                            autoFocus
                            value={renaming.value}
                            onChange={(event) => setRenaming({ id: conversation.id, value: event.target.value })}
                            onBlur={commitRename}
                            aria-label="Conversation name"
                          />
                        </form>
                      ) : (
                        <button
                          type="button"
                          className="agent-convo-open"
                          onClick={() => openConversation(conversation)}
                          title={conversation.title}
                        >
                          <span className="agent-convo-title">{conversation.title}</span>
                          <span className="agent-convo-meta">
                            {conversation.mode} · {timeAgo(conversation.updatedAt, now)}
                            {(conversation.durationSeconds ?? 0) > 0
                              ? ` · ${formatSessionDuration(conversation.durationSeconds)}`
                              : ""}
                          </span>
                        </button>
                      )}
                      <div className="agent-convo-actions">
                        <button
                          type="button"
                          onClick={() => setRenaming({ id: conversation.id, value: conversation.title })}
                          aria-label="Rename conversation"
                          title="Rename"
                        >
                          <Pencil size={12} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            void confirmDialog({
                              title: "Delete this conversation?",
                              message:
                                "Its messages and action log are deleted from your account memory. This cannot be undone.",
                              confirmLabel: "Delete",
                              tone: "bad",
                            }).then((ok) => {
                              if (ok) deleteConversation(conversation.id);
                            });
                          }}
                          aria-label="Delete conversation"
                          title="Delete"
                        >
                          <Trash2 size={12} aria-hidden="true" />
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="agent-history-head">
              <div>
                <div className="strong">Recent work</div>
                <div className="tiny">
                  {recent.length > 0
                    ? `${recent.length} action${recent.length === 1 ? "" : "s"} logged`
                    : "Nothing logged yet"}
                </div>
              </div>
              {recent.length > 0 && (
                <button
                  type="button"
                  className="btn btn-sm btn-ghost btn-icon"
                  onClick={() => setRecent([])}
                  title="Clear history"
                  aria-label="Clear history"
                >
                  <Trash2 size={13} />
                </button>
              )}
            </div>
            {recent.length === 0 ? (
              <div className="agent-history-empty">
                <History size={18} />
                <p>
                  Every move I make is logged here — navigation, research, drafts, sends and settings
                  changes — with the time it happened.
                </p>
              </div>
            ) : (
              <div className="agent-history-list">
                {recent.map((entry) => (
                  <div key={entry.id} className="agent-history-row" data-status={entry.status}>
                    <span className="agent-history-icon">
                      {entry.status === "running" && <span className="busy-dot" aria-hidden="true" />}
                      {entry.status === "done" && <CheckCircle2 size={12} />}
                      {entry.status === "error" && <AlertCircle size={12} />}
                      {entry.status === "cancelled" && <X size={12} />}
                      {entry.status === "awaiting" && <ShieldAlert size={12} />}
                    </span>
                    <span className="agent-history-body">
                      <span className="agent-history-label">{entry.label}</span>
                      {entry.summary && <span className="agent-history-summary">{entry.summary}</span>}
                    </span>
                    <span className="agent-history-time">{timeAgo(entry.at, now)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : messages.length === 0 ? (
          <div className="chat-empty">
            <div className="chat-empty-icon">
              <MousePointer2 size={19} />
            </div>
            <h3>Tell me what to do in your dashboard</h3>
            <p>
              I can find prospects, import Google Sheets, build campaigns, run research and qualification,
              draft or edit emails, sync Gmail replies, update settings, and navigate live while you watch.
            </p>
            <div className="chat-starters">
              {STARTER_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  className="chat-starter"
                  onClick={() => void sendPrompt(prompt)}
                >
                  <span>{prompt}</span>
                  <ArrowUpRight size={13} className="chat-starter-icon" />
                </button>
              ))}
            </div>
            <div className="chat-safety-note">
              <ShieldAlert size={13} />
              <span>
                Autopilot runs the whole job without stopping. Use the shield button above if you want a pause before sending emails, deleting leads or writing to Sheets.
              </span>
            </div>
          </div>
        ) : (
          messages.map((msg) => (
            <div key={msg.id} className={`chat-msg chat-msg-${msg.role}`}>
              {msg.role === "user" ? (
                <div className="chat-user-row">
                  <div className="chat-bubble chat-bubble-user">
                    {msg.attachments && msg.attachments.length > 0 ? (
                      <div className="chat-bubble-media">
                        {msg.attachments.map((attachment, index) =>
                          attachment.dataUrl ? (
                            // eslint-disable-next-line @next/next/no-img-element -- a data URL of the user's own upload
                            <img key={`${attachment.name}-${index}`} src={attachment.dataUrl} alt={attachment.name} />
                          ) : (
                            <span key={`${attachment.name}-${index}`} className="chat-bubble-file">
                              <ImagePlus size={12} aria-hidden="true" /> {attachment.name}
                            </span>
                          ),
                        )}
                      </div>
                    ) : null}
                    {msg.voice ? (
                      <div className="chat-bubble-voice">
                        <Volume2 size={12} aria-hidden="true" />
                        <span>Voice note · {formatSeconds(msg.voice.seconds)}</span>
                        {msg.voice.transcript ? <em>“{msg.voice.transcript}”</em> : null}
                      </div>
                    ) : null}
                    {msg.text}
                  </div>
                  <UserAvatar
                    photoURL={user.photoURL}
                    name={user.displayName}
                    email={user.email}
                    size={26}
                    className="chat-user-avatar"
                  />
                </div>
              ) : (
                <div className="chat-assistant-block">
                  {msg.steps && msg.steps.length > 0 && (
                    <div className="chat-steps">
                      {msg.steps.map((step) => (
                        <div key={step.id} className={`chat-step chat-step-${step.status}`}>
                          <div className="chat-step-head">
                            {step.status === "running" && <span className="busy-dot" aria-hidden="true" />}
                            {step.status === "done" && <CheckCircle2 size={13} className="chat-step-icon ok" />}
                            {step.status === "error" && <AlertCircle size={13} className="chat-step-icon bad" />}
                            {step.status === "cancelled" && <X size={13} className="chat-step-icon muted" />}
                            {step.status === "awaiting" && <ShieldAlert size={13} className="chat-step-icon warn" />}
                            <span className="chat-step-label">{step.label}</span>
                            {step.batch && step.status === "running" && (
                              <button
                                type="button"
                                className="chat-step-route"
                                onClick={() => {
                                  const next = !batchPauseRef.current;
                                  batchPauseRef.current = next;
                                  patchStep(msg.id, step.id, { paused: next });
                                  setStatusLabel(next ? "Paused — click Resume to continue" : "Resuming…");
                                }}
                              >
                                {step.paused ? "Resume" : "Pause"}
                              </button>
                            )}
                            {step.navigatedTo && (
                              <button
                                type="button"
                                className="chat-step-route"
                                onClick={() => router.push(step.navigatedTo!)}
                              >
                                {step.navigatedTo}
                              </button>
                            )}
                          </div>
                          {step.summary && <div className="chat-step-summary">{step.summary}</div>}
                          {step.batch && step.status === "running" && (
                            <div className="progress-track" style={{ marginTop: 7 }}>
                              <span />
                            </div>
                          )}
                          {step.needsWorkspace && !workspaceToken && (
                            <div style={{ marginTop: 6 }}>
                              <button
                                type="button"
                                className="btn btn-sm btn-primary"
                                onClick={() => void reconnectWorkspace()}
                              >
                                Reconnect Gmail &amp; Sheets
                              </button>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  {msg.error && (
                    <div className="banner" data-tone="bad" style={{ padding: "8px 11px", fontSize: 12.4, flexDirection: "column", gap: 6 }}>
                      <div>{msg.error}</div>
                      {msg.retryPrompt && !busy && !pendingConfirm && (
                        <div>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => void sendPrompt(msg.retryPrompt!)}
                          >
                            <RotateCcw size={12} />
                            <span>Retry</span>
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  {msg.text && (
                    <div className="chat-bubble chat-bubble-assistant">
                      <FormattedReply text={msg.text} />
                      {typeof msg.responseTimeMs === "number" && msg.responseTimeMs > 0 && (
                        <div className="chat-reply-meta">
                          Response time · {formatResponseTime(msg.responseTimeMs)}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          ))
        )}

        {pendingConfirm && (
          <div className="chat-confirm">
            <div className="chat-confirm-head">
              <ShieldAlert size={15} />
              <span>Confirmation required before executing</span>
            </div>
            <div className="chat-confirm-items">
              {pendingConfirm.gatedCalls.map((fc, idx) => {
                const prompt = getConfirmationPrompt(fc.name ?? "", fc.args);
                return (
                  <div key={`${fc.name ?? "call"}-${idx}`} className="chat-confirm-item">
                    <div className="strong">{prompt.title}</div>
                    <div className="tiny" style={{ color: "var(--ink-2)" }}>
                      {prompt.detail}
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="row" style={{ marginTop: 10 }}>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={resolvingConfirm}
                onClick={() => void resolveConfirmation(true)}
              >
                {pendingConfirm.gatedCalls.length === 1
                  ? getConfirmationPrompt(
                      pendingConfirm.gatedCalls[0].name ?? "",
                      pendingConfirm.gatedCalls[0].args,
                    ).confirmLabel
                  : `Confirm & run (${pendingConfirm.gatedCalls.length})`}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={resolvingConfirm}
                onClick={() => void resolveConfirmation(false)}
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {!busy && interruptedRun && (
          <div className="chat-working" role="status">
            <span>
              Previous run was interrupted during “{interruptedRun.phase}” ({interruptedRun.stepsDone} step
              {interruptedRun.stepsDone === 1 ? "" : "s"} done). Nothing was replayed automatically.
            </span>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => void sendPrompt(`Continue the interrupted task: ${interruptedRun.prompt}`)}
            >
              Continue
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => {
                setInterruptedRun(null);
                try { window.localStorage.removeItem(userScopedKey(CHECKPOINT_KEY, user.uid)); } catch { /* storage unavailable */ }
              }}
            >
              Dismiss
            </button>
          </div>
        )}
        {busy && statusLabel && (
          <div className="chat-working">
            <span className="busy-dot" aria-hidden="true" />
            <span>{statusLabel}</span>
          </div>
        )}
      </div>

      <div
        className="chat-input-bar"
        data-file-drag={fileDrag ? "true" : "false"}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes("Files")) {
            event.preventDefault();
            setFileDrag(true);
          }
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFileDrag(false);
        }}
        onDrop={(event) => {
          if (event.dataTransfer.files?.length) {
            event.preventDefault();
            setFileDrag(false);
            void addFiles(Array.from(event.dataTransfer.files));
          }
        }}
      >
        <input
          ref={fileInputRef}
          type="file"
          hidden
          multiple
          accept="image/png,image/jpeg,image/webp,image/gif"
          onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = "";
            void addFiles(files);
          }}
        />

        {recording ? (
          <div className="chat-recorder" role="status" aria-live="polite">
            <span className="chat-rec-dot" aria-hidden="true" />
            <div className="chat-wave" aria-hidden="true">
              {(waveBars.length ? waveBars : Array.from({ length: 20 }, () => 8)).map((height, index) => (
                <span key={index} style={{ height }} />
              ))}
            </div>
            <span className="chat-rec-time">{formatSeconds(recordSeconds)}</span>
            <div className="row" style={{ gap: 6 }}>
              <button type="button" className="btn btn-sm btn-primary" onClick={stopRecording}>
                <Square size={11} />
                <span>Stop</span>
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost btn-icon"
                onClick={cancelRecording}
                aria-label="Cancel recording"
                title="Discard this recording"
              >
                <X size={12} />
              </button>
            </div>
          </div>
        ) : (
          <>
            {attachments.length > 0 || voice || attachNotice || recordError ? (
              <div className="chat-attachments">
                {attachments.map((file) => (
                  <figure key={file.id} className="chat-attachment">
                    {/* eslint-disable-next-line @next/next/no-img-element -- preview of the user's own upload */}
                    <img src={file.dataUrl} alt={file.name} />
                    <button
                      type="button"
                      onClick={() => setAttachments((prev) => prev.filter((item) => item.id !== file.id))}
                      aria-label={`Remove ${file.name}`}
                      title="Remove image"
                    >
                      <X size={11} />
                    </button>
                  </figure>
                ))}

                {voice ? (
                  <div className="chat-voice">
                    <audio controls src={voice.dataUrl} aria-label="Voice note playback" />
                    <div className="chat-voice-body">
                      <span className="tiny strong">
                        <Volume2 size={11} aria-hidden="true" /> Voice note · {formatSeconds(voice.seconds)}
                      </span>
                      {transcribing ? (
                        <span className="tiny chat-voice-status">
                          <span className="busy-dot" aria-hidden="true" /> Transcribing…
                        </span>
                      ) : (
                        <input
                          className="input"
                          value={voice.transcript}
                          onChange={(event) => setVoice({ ...voice, transcript: event.target.value })}
                          placeholder="Transcript (edit if needed)"
                          aria-label="Voice note transcript"
                        />
                      )}
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={() => {
                        setVoice(null);
                        setRecordError(null);
                      }}
                      aria-label="Remove voice note"
                      title="Remove voice note"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ) : null}

                {attachNotice ? (
                  <p className="chat-input-note" role="alert">
                    {attachNotice}
                  </p>
                ) : null}
                {recordError ? (
                  <p className="chat-input-note" role="alert">
                    {recordError}
                  </p>
                ) : null}
              </div>
            ) : null}

            <textarea
              ref={inputRef}
              className="chat-textarea"
              rows={2}
              placeholder={
                pendingConfirm
                  ? "Confirm or cancel the pending action above…"
                  : "Tell me what you want done in Knowrevo…"
              }
              value={input}
              disabled={busy || Boolean(pendingConfirm)}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={handleKeyDown}
              onPaste={(event) => {
                const files = Array.from(event.clipboardData.files ?? []);
                if (files.length > 0) {
                  event.preventDefault();
                  void addFiles(files);
                }
              }}
            />
            <div className="chat-input-actions">
              <div className="chat-input-tools">
                <button
                  type="button"
                  className="btn btn-sm btn-ghost btn-icon"
                  onClick={() => fileInputRef.current?.click()}
                  title="Attach images (or drop / paste them)"
                  aria-label="Attach images"
                  disabled={busy || Boolean(pendingConfirm)}
                >
                  <ImagePlus size={13} />
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost btn-icon"
                  onClick={() => void startRecording()}
                  title="Record a voice note"
                  aria-label="Record a voice note"
                  disabled={busy || Boolean(pendingConfirm)}
                >
                  <Mic size={13} />
                </button>
                {attachments.length > 0 ? (
                  <span className="chat-attach-count">
                    <Paperclip size={11} aria-hidden="true" /> {attachments.length}
                  </span>
                ) : null}
                <span className="tiny">
                  {workspaceToken ? "Gmail & Sheets active" : "Workspace disconnected"}
                </span>
              </div>
              {busy ? (
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  onClick={stopRun}
                  disabled={stopping}
                >
                  <Square size={11} />
                  <span>{stopping ? "Stopping…" : "Stop"}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={(!input.trim() && attachments.length === 0 && !voice) || Boolean(pendingConfirm)}
                  onClick={() => void sendPrompt(input)}
                >
                  <Send size={13} />
                  <span>Run</span>
                </button>
              )}
            </div>
          </>
        )}
      </div>
      </>
      )}
    </motion.div>
  );
}
