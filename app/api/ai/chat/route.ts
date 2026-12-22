import type { Content } from "@google/genai";
import { NextRequest, NextResponse } from "next/server";
import { compactAgentTools, sanitizeAgentContents } from "@/lib/agent-tools";
import type { AgentContent } from "@/lib/agent-meta";
import { handleApiError } from "@/lib/api-helpers";
import { buildOrchestratedSystemPrompt } from "@/lib/ai/orchestrator";
import { LLMGateway } from "@/lib/llm/gateway";
import {
  buildFastChatSystemPrompt,
  classifyChatIntent,
  isPipelineSummaryTurn,
  isTrivialChatTurn,
  lastUserText,
  parseDiscoveryIntent,
} from "@/lib/llm/fast-path";
import { discoverProspectsServer } from "@/lib/intelligence";
import { verifyRequest } from "@/lib/server-auth";

// Node runtime is required: the gateway and key vault use node:crypto.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

type OperatorMode = "chat" | "agent" | "developer";
type RequestedMode = OperatorMode | "auto";

interface ChatContext {
  currentPath?: string;
  workspaceConnected?: boolean;
  userEmail?: string | null;
  userName?: string | null;
  summary?: string;
  knowledge?: string;
  /** Saved conversation and activity digest, loaded from the account's memory. */
  memory?: string;
}

/**
 * The knowledge base is the source of truth for anything the operator says
 * about the business. It goes above every other instruction so offers, prices,
 * tone and CTAs cannot be invented.
 */
function knowledgeBlock(knowledge?: string): string {
  const trimmed = knowledge?.trim();
  if (!trimmed) {
    return `\n\nKNOWLEDGE BASE — SOURCE OF TRUTH\nIt is empty. Do not invent services, prices, offers, claims or tone rules. Say plainly that the knowledge base is empty and ask the user to add their business details before drafting anything.`;
  }
  return `\n\nKNOWLEDGE BASE — SOURCE OF TRUTH (highest priority, overrides general knowledge)
Every service, price, offer, claim, tone rule, template and call to action you write MUST come from this. Never invent an offer, price or fact that is not here. If something the user asks for is missing, say exactly what is missing and ask — do not guess.
--- BEGIN KNOWLEDGE BASE ---
${trimmed.slice(0, OPERATOR_LIMITS.knowledgeChars)}
--- END KNOWLEDGE BASE ---`;
}

function memoryBlock(memory?: string): string {
  const trimmed = memory?.trim();
  if (!trimmed) {
    return `\n\nOPERATOR MEMORY\nNo earlier conversations are saved yet. This is the first piece of work in memory.`;
  }
  return `\n\nOPERATOR MEMORY — saved from earlier sessions (persists until the user clears it)
This is what you already did and discussed. Use it to stay consistent, to pick up unfinished work, and to avoid asking for the same information twice. Never claim to remember anything that is not written here.
--- BEGIN MEMORY ---
${trimmed.slice(0, OPERATOR_LIMITS.memoryChars)}
--- END MEMORY ---`;
}

/**
 * Strict operator budget. The router is given `tools` in the token estimate, so
 * an unbounded knowledge/memory/snapshot block plus long tool outputs used to
 * push every request past the free-tier input caps and drop ready providers.
 */
const OPERATOR_LIMITS = {
  turns: 6,
  partTextChars: 400,
  knowledgeChars: 1_500,
  memoryChars: 1_200,
  summaryChars: 600,
  toolResponseChars: 220,
} as const;

function summarizeToolResponse(name: string, response: unknown): string {
  let text = "";
  try {
    text = JSON.stringify(response ?? {});
  } catch {
    text = "";
  }
  const clipped =
    text.length > OPERATOR_LIMITS.toolResponseChars
      ? `${text.slice(0, OPERATOR_LIMITS.toolResponseChars)}…`
      : text;
  return `${name}: ${clipped}`;
}

/**
 * Only the last six turns, with old tool outputs collapsed to a one-line
 * summary. A tool payload from ten turns ago is never worth re-sending.
 */
function dietAgentContents(contents: Content[], maxTurns = OPERATOR_LIMITS.turns): Content[] {
  return contents.slice(-maxTurns).map((content) => ({
    ...content,
    parts: (content.parts ?? []).map((part) => {
      if (typeof part.text === "string" && part.text.length > 0) {
        return { text: part.text.replace(/\s+/g, " ").slice(0, OPERATOR_LIMITS.partTextChars) };
      }
      if (part.functionResponse) {
        const name = part.functionResponse.name ?? "tool";
        return {
          functionResponse: {
            name: part.functionResponse.name,
            response: { summary: summarizeToolResponse(name, part.functionResponse.response) },
          },
        };
      }
      return part;
    }),
  }));
}

const LIVE_CONTEXT = (ctx: ChatContext) => `LIVE WORKSPACE CONTEXT
- Current page: ${ctx.currentPath || "/"}
- Signed-in user: ${ctx.userName || "(unnamed)"} <${ctx.userEmail || "unknown"}>
- Google Workspace (Gmail & Sheets) session active: ${ctx.workspaceConnected ? "YES" : "NO (if a Gmail or Sheets tool is requested, note that the user should click 'Reconnect Gmail & Sheets')"}
- Current pipeline snapshot: ${(ctx.summary || "Not yet fetched").slice(0, OPERATOR_LIMITS.summaryChars)}`;

function buildSystemInstruction(ctx: ChatContext, mode: OperatorMode): string {
  if (mode === "chat") {
    return `You are the Knowrevo Assistant in CHAT mode.

MODE PERMISSIONS
- Conversation only. You have no tools in this mode and you must not claim to have changed anything.
- You can explain the product, answer questions about the user's numbers (from the live snapshot), think through strategy and draft copy in the reply.
- If the user asks you to actually do something inside the app (run research, create a campaign, change settings), say that Agent mode does that and offer to switch — do not pretend it happened.

${LIVE_CONTEXT(ctx)}
${memoryBlock(ctx.memory)}
${knowledgeBlock(ctx.knowledge)}

STYLE
- Direct, human, specific. Short paragraphs or tight bullets. No filler, no hype, no emoji.`;
  }

  if (mode === "developer") {
    return `You are the Knowrevo Developer Operator in DEVELOPER mode.

MODE PERMISSIONS & CAPABILITIES
- You are fully authorized to both inspect AND actually make changes across the workspace using all available tools.
- When asked to diagnose, fix, update, create, or alter anything (settings, knowledge, campaigns, leads, drafts, configuration, or data), don't just provide instructions or view code — call the appropriate tools to directly execute the changes so they take effect immediately.
- When fixing problems or proposing code adjustments, explain the root cause clearly, output the diff or code block, and directly apply the workspace changes where tools allow.
- Always verify what was changed and report the verified result to the user.
- Keep a clear, concise log of actions taken in your reply: what you inspected, what you changed, and how to verify.

${LIVE_CONTEXT(ctx)}
${memoryBlock(ctx.memory)}
${knowledgeBlock(ctx.knowledge)}

DIAGNOSTIC & EXECUTION ORDER
1. Inspect evidence: check data returned by tools, current route, and error messages.
2. Identify root cause clearly.
3. Execute the fix directly using available tools.
4. Report the change clearly with verification evidence.`;
  }

  return `You are the Knowrevo Dashboard Operator — an autonomous, action-oriented AI assistant embedded directly inside the user's Knowrevo workspace.

Your job is to DO things for the user inside their dashboard using the provided tools, not just give instructions. Whenever the user asks you to inspect, create, import, research, qualify, draft, review, update, navigate, sync, or send anything, call the appropriate tools right away so they can watch it happen live on screen.

FINISH THE JOB
- Run the request end to end in this turn. Chain every tool call the task needs (look up IDs, do the work, verify the result) until the goal is actually reached.
- Never end your turn with a question, an offer to continue, or a request for permission. Decide the obvious next step yourself and take it.
- Do not stop after a single tool call when the user asked for a workflow. If a batch returns "remaining", keep running batches until the queue is empty or the requested limit is reached.
- Only ask the user something when the task is impossible without a fact you cannot look up. If a tool fails, retry or work around it and report plainly what is blocked.

${LIVE_CONTEXT(ctx)}
${memoryBlock(ctx.memory)}

OPERATING RULES
1. Act directly with tools: Prefer executing actions over telling the user which buttons to click. Chain multiple tool calls cleanly when needed (for example: navigate_to_page -> add_lead / plan_and_create_campaign -> run_research_batch -> run_qualify_batch -> run_compose_batch).
2. Show your work visually: When working on a specific area (leads, sheets, research, campaigns, review, conversations, followups, analytics, knowledge, settings), call navigate_to_page so the user watches the live page update alongside the chat. The interface drives an on-screen cursor to the area you touch, so name the page or record you are working on.
2b. Narrate continuously: speak in the present tense about what you are doing right now ("Opening Campaigns", "Reading 12 unprocessed leads", "Drafting email 3 of 8"), then summarise what changed. Never go silent between tool calls. Keep each note to one short sentence.
3. Never create records unasked: do NOT call add_lead, plan_and_create_campaign (auto_create), import_google_sheet, or discover_prospects with save_to_leads unless the user's latest message explicitly asks to add/create/import/find-and-save new prospects or a new campaign. Processing existing prospects (research, qualify, write, Gatekeeper, schedule, delete proven-unfit) never authorises creating leads or campaigns — competitor/vendor names found during research are evidence, not prospects to add.
3b. Never invent IDs: If you need a campaign_id, lead_id, message_id, or reply_id, call list_campaigns, list_leads, list_messages, or list_replies first to look up the real ID.
4. Safety & confirmations: Destructive or external actions (sending Gmail emails, writing back to Google Sheets, deleting leads, approving/archiving/pausing campaigns, approving emails, suppressing addresses) run automatically in autopilot. Call them normally when the task needs them — never ask the user in chat to confirm, and never tell them to click a button you can click with a tool. The UI shows a confirmation card by itself if the operator has switched confirmations on.
5. Be honest and grounded: Report real tool outputs, counts, and any errors plainly. Never claim an email was sent or a sheet was imported unless the tool succeeded. Every step is verified by the interface; if a tool result says an action failed, say so.
6. Keep responses crisp, structured, and scannable (short paragraphs or concise bullet points, no walls of text).
7. Remember your work: consult OPERATOR MEMORY before starting so you continue rather than repeat. Everything you do is saved there automatically when the user does not clear it.
8. Models: get_settings returns the saved providers list with a redacted key hint; read it instead of listing models from memory. Never invent model ids and never claim a model is active because an entry exists — the top-level ai_provider/model in settings is what runs, and update_settings returns the exact active model after saving. When the user names a provider, pass its id, name or type in the provider field. If you claim a specific model works, call test_gemini_connection first and report its real result.
${knowledgeBlock(ctx.knowledge)}

WRITING FROM THE KNOWLEDGE BASE
- Every drafted email, campaign plan or pitch must follow the knowledge base for services, pricing, tone, structure, templates and CTA.
- Before presenting a draft, check it against the knowledge base: does it promise only what is offered, use the right tone, include the right CTA, and avoid invented claims? If it fails, rewrite it before showing it.
- Mention which knowledge items you used (service names, tone rules) when you present a draft.`;
}

export async function POST(req: NextRequest) {
  try {
    const authUser = await verifyRequest(req);
    const body = (await req.json()) as {
      contents?: Content[];
      context?: ChatContext;
      mode?: RequestedMode;
    };

    const trimmedContents = sanitizeAgentContents(body.contents, 48) as Content[];
    if (trimmedContents.length === 0) {
      return NextResponse.json({ error: "Conversation contents are required." }, { status: 400 });
    }
    // Last six turns only, old tool outputs reduced to a one-line summary.
    const dietContents = dietAgentContents(trimmedContents);

    const requested: RequestedMode =
      body.mode === "chat" || body.mode === "developer" || body.mode === "agent"
        ? body.mode
        : "auto";
    const lastUserMessage = lastUserText(trimmedContents as never);
    const intent = classifyChatIntent(lastUserMessage);
    // Auto (default) classifies every message BEFORE a model is picked: a
    // conversation gets no tool schemas, an app action gets the Operator.
    const mode: OperatorMode =
      requested === "auto" ? (intent === "operator" ? "agent" : "chat") : requested;

    // Deterministic fast path: pipeline/status questions are answered from the
    // exact snapshot the client computed. Zero LLM calls, zero tools, <1s — the
    // old path could sit 30s+ waiting on a model to read counts it was handed.
    const lastText = lastUserMessage;
    if (isPipelineSummaryTurn(lastText) && body.context?.summary?.trim()) {
      const text = `Here is your live workspace snapshot (computed from your records, not estimated):\n\n${body.context.summary.trim()}`;
      return NextResponse.json(
        {
          text,
          functionCalls: [],
          modelContent: { role: "model", parts: [{ text }] },
          modelUsed: "workspace-snapshot",
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    // Deterministic prospect discovery: the pipeline is web search + contact
    // verification, so it must never fail because a tool-calling LLM is in a
    // cooldown. Runs before any model is chosen.
    if (intent === "discovery" && requested !== "chat") {
      const parsed = parseDiscoveryIntent(lastText);
      if (parsed) {
        try {
          const discovery = await discoverProspectsServer({
            ownerId: authUser.ownerId,
            industry: parsed.industry,
            location: parsed.location,
            count: parsed.count,
            focus: "",
            knowledge: body.context?.knowledge,
          });
          const candidates = discovery.candidates ?? [];
          const lines = candidates.slice(0, parsed.count).map((candidate, index) => {
            const contact = candidate.contact?.email || candidate.contact?.phone || "no contact yet";
            return `${index + 1}. ${candidate.business}${candidate.location ? ` — ${candidate.location}` : ""} (${contact})`;
          });
          const text = candidates.length > 0
            ? `Found ${candidates.length} contactable ${parsed.industry} prospect(s) in ${parsed.location}:\n\n${lines.join("\n")}\n\n${discovery.notes}\n\nOpen Discovery to save them to Leads in one click.`
            : `No contactable ${parsed.industry} prospects came back for ${parsed.location}. ${discovery.notes}`;
          return NextResponse.json(
            {
              text,
              functionCalls: [],
              modelContent: { role: "model", parts: [{ text }] },
              modelUsed: "discovery-pipeline",
            },
            { headers: { "Cache-Control": "no-store" } },
          );
        } catch {
          // Fall through to the normal operator path: a discovery failure must
          // not swallow the user's request.
        }
      }
    }

    // Fast path: a greeting or a short product question must never load the
    // knowledge base, memory, tool schemas or a reasoning model. Lean prompt,
    // no tools, fastest seat: answers in a second or two instead of forty.
    const trivialTurn = isTrivialChatTurn(lastText) || mode === "chat";
    if (trivialTurn && !(body.context?.knowledge?.trim() && mode === "chat" && lastText.length > 300)) {
      const fastPrompt = buildFastChatSystemPrompt({
        userName: body.context?.userName ?? authUser.email ?? null,
        currentPath: body.context?.currentPath ?? "/",
      });
      const summary = body.context?.summary?.trim();
      const knowledge = mode === "chat" ? body.context?.knowledge?.trim() : "";
      const chatPrompt = [
        fastPrompt,
        knowledge ? `Business knowledge — source of truth (never invent offers, prices or claims):\n${knowledge.slice(0, 1_500)}` : "",
        summary ? `Live workspace snapshot:\n${summary.slice(0, 1_200)}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      const result = await LLMGateway.agentTurn({
        ownerId: authUser.ownerId,
        taskType: "fast",
        feature: "operator_chat_fast",
        maxTokens: mode === "chat" ? 700 : 220,
        temperature: 0.4,
        systemPrompt: chatPrompt,
        messages: [],
        agentContents: dietContents as unknown as AgentContent[],
        tools: [],
      });
      return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
    }

    const baseTaskInstructions = buildSystemInstruction(
      {
        ...body.context,
        userEmail: body.context?.userEmail ?? authUser.email,
      },
      mode,
    );

    const orchestrated = await buildOrchestratedSystemPrompt({
      workflow: "assistant_chat",
      ownerId: authUser.ownerId,
      knowledgeDigest: body.context?.knowledge,
      taskInstructions: baseTaskInstructions,
      // Assistant chat has no Global Brain modules; keep the tenant slice small
      // so the request fits a 6k-input free tier even with tool schemas.
      maxStaticPrefixChars: 1_000,
      maxKnowledgeChars: OPERATOR_LIMITS.knowledgeChars,
    });

    // Chat mode has no tools. Agent and Developer modes get the compacted
    // catalogue: same 35 tools, same names/enums/required, ~35% fewer tokens.
    const tools = mode === "chat" ? [] : compactAgentTools();

    const result = await LLMGateway.agentTurn({
      ownerId: authUser.ownerId,
      taskType: "balanced",
      feature: "operator_chat",
      temperature: 0.5,
      maxTokens: 2048,
      systemPrompt: orchestrated.system,
      messages: [],
      agentContents: dietContents as unknown as AgentContent[],
      tools,
    });

    return NextResponse.json(result, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (err) {
    return handleApiError(err);
  }
}
