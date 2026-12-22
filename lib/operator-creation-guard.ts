/**
 * Operator creation guard.
 *
 * Live defect: while asked to process existing prospects, the operator
 * invented work — creating stray competitor leads and new campaigns the
 * user never asked for. Creating records is therefore only allowed when
 * the user's own latest message explicitly asks for creation. Processing
 * existing records (research / qualify / write / Gatekeeper / schedule /
 * delete proven-unfit) never implies permission to create leads or
 * campaigns.
 */

export type OperatorCreationKind = "lead" | "campaign" | "import" | "discovery_save";

export interface OperatorCreationDecision {
  allowed: boolean;
  kind: OperatorCreationKind;
  reason: string;
}

const NEGATED_RE =
  /\b(?:do not|don't|dont|never|no new|stop|without)\b[^.]{0,40}\b(?:create|add|import|save|discover|find|new campaign|new lead)/i;

function clean(text: string | null | undefined): string {
  return String(text ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

/** The user named this exact business/email themselves: adding it is explicit. */
function userSuppliedIdentity(text: string, args?: Record<string, unknown>): boolean {
  if (!args) return false;
  const email = clean(String(args.email ?? ""));
  if (email && text.includes(email)) return true;
  const business = clean(String(args.business ?? ""));
  return business.length >= 4 && text.includes(business);
}

export function operatorCreationDecision(input: {
  kind: OperatorCreationKind;
  userText: string | null | undefined;
  args?: Record<string, unknown>;
}): OperatorCreationDecision {
  const text = clean(input.userText);
  const deny = (reason: string): OperatorCreationDecision => ({
    allowed: false,
    kind: input.kind,
    reason,
  });
  if (!text) {
    return deny(
      "BLOCKED: creating records needs an explicit request from the user in this turn. Work with the existing prospects/campaigns instead.",
    );
  }
  if (NEGATED_RE.test(text)) {
    return deny("BLOCKED: the user said not to create new records. Work with existing ones only.");
  }

  switch (input.kind) {
    case "lead": {
      const explicit =
        /\b(?:add|create|save|insert|register)\b[^.]{0,60}\b(?:lead|prospect|church|business|contact|them|it|this|him|her)\b/.test(text) ||
        /\bnew (?:lead|prospect|church|business|contact)\b/.test(text) ||
        userSuppliedIdentity(text, input.args);
      return explicit
        ? { allowed: true, kind: input.kind, reason: "User explicitly asked to add a lead." }
        : deny(
            "BLOCKED: the user did not explicitly ask to add/create a lead. Do not create stray leads while processing existing prospects; use list_leads and work with existing records.",
          );
    }
    case "campaign": {
      const explicit =
        /\b(?:create|start|make|set up|setup|plan|launch|build|open)\b[^.]{0,60}\bcampaign\b/.test(text) ||
        /\bnew campaign\b/.test(text);
      return explicit
        ? { allowed: true, kind: input.kind, reason: "User explicitly asked for a campaign." }
        : deny(
            "BLOCKED: the user did not explicitly ask to create a campaign. Use the existing campaign; never create a stray campaign while processing prospects.",
          );
    }
    case "import": {
      const explicit =
        /\b(?:import|upload|bring in|add)\b[^.]{0,80}\b(?:sheet|spreadsheet|list|prospects|leads|churches|contacts|csv)\b/.test(text) ||
        /\bimport\b/.test(text);
      return explicit
        ? { allowed: true, kind: input.kind, reason: "User explicitly asked to import." }
        : deny(
            "BLOCKED: the user did not explicitly ask to import prospects. Work with the existing list only.",
          );
    }
    case "discovery_save": {
      const explicit =
        /\b(?:find|discover|search for|look for|get me)\b[^.]{0,80}\b(?:lead|prospect|church|business|contact)/.test(text) &&
        /\b(?:add|save|import|put|create)\b/.test(text);
      const saveOnly = /\b(?:save|add|import)\b[^.]{0,60}\b(?:them|those|these|prospects|leads|churches)\b/.test(text);
      return explicit || saveOnly
        ? { allowed: true, kind: input.kind, reason: "User explicitly asked to find and save prospects." }
        : deny(
            "Discovery is preview-only: the user did not explicitly ask to save new prospects, so nothing was added to Leads.",
          );
    }
  }
}

export function isOperatorCreationTool(toolName: string, args?: Record<string, unknown>): OperatorCreationKind | null {
  switch (toolName) {
    case "add_lead":
      return "lead";
    case "plan_and_create_campaign":
      return args?.auto_create === false ? null : "campaign";
    case "import_google_sheet":
      return "import";
    case "discover_prospects":
      return args?.save_to_leads ? "discovery_save" : null;
    default:
      return null;
  }
}
