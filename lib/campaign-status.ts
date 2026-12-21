import type { Campaign } from "./types";

export type CampaignAction =
  | "approve"
  | "pause"
  | "resume"
  | "unarchive"
  | "archive"
  | "complete"
  | "delete"
  | "assign";

/**
 * Which management actions make sense for each campaign status.
 * Offering Pause on an archived campaign (or Approve on a paused one)
 * only confuses: the menu and the next-step card both read this matrix.
 */
export function campaignActionsForStatus(status: Campaign["status"]): CampaignAction[] {
  switch (status) {
    case "draft":
      return ["approve", "assign", "archive"];
    case "approved":
    case "running":
      return ["assign", "pause", "complete", "archive"];
    case "paused":
      return ["resume", "assign", "archive"];
    case "completed":
      return ["archive"];
    case "archived":
      return ["unarchive", "delete"];
    default:
      return [];
  }
}

export function campaignCanRunBatches(status: Campaign["status"] | undefined): boolean {
  return status === "approved" || status === "running";
}
