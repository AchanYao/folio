export type FlowTier = "routine" | "delivery" | "important";
export type FlowTone = "danger" | "warning" | null;

const ROUTINE_ACTIVITY_KINDS = new Set<string>([
  "created",
  "updated",
  "stage_entered",
  "stage_waiting_timer",
  "waiting_slot",
  "waiting_dependencies",
  "stage_agent_reused",
  "stage_agent_reuse_skipped",
  "stage_fast_unavailable",
  "paseo_agent_archived",
  "paseo_workspace_archived",
  "paseo_archive_skipped",
  "paseo_runtime_collected",
  "stage_resumed",
  "model_switch_skipped",
  "spawn_retry",
  "comment_addressed",
  "comment_item_addressed",
  "comment_superseded",
  "comment_updated",
  "evidence_added",
  "share_created",
  "share_revoked",
  "event_ingested",
  "event_synced",
]);

const DANGER_ACTIVITY_KINDS = new Set<string>([
  "stage_rejected",
  "rejected",
  "execution_error",
  "stage_failed",
  "permission",
  "human_blocked",
  "paseo_unreachable",
  "auto_reject_limited",
  "spawn_unreconciled",
  "orphan_agent",
  "outage_delivery_blocked",
  "outage_delivery_resume_failed",
  "runtime_interrupted",
  "runtime_interrupted_resume_failed",
  "plain_workspace_unavailable",
  "model_switch_failed",
]);

const WARNING_ACTIVITY_KINDS = new Set<string>([
  "awaiting_delivery",
  "awaiting_review",
  "stage_timeout",
  "stage_timeout_escalated",
]);

const DELIVERY_INLINE_MAX_LENGTH = 60;
const ROUTINE_PREVIEW_MAX_LENGTH = 24;
const ROUTINE_PREVIEW_COUNT = 3;

export function classifyActivityKind(kind: string): FlowTier {
  if (ROUTINE_ACTIVITY_KINDS.has(kind)) return "routine";
  if (kind === "stage_delivered") return "delivery";
  return "important";
}

export function activityTone(kind: string): FlowTone {
  if (DANGER_ACTIVITY_KINDS.has(kind)) return "danger";
  if (WARNING_ACTIVITY_KINDS.has(kind)) return "warning";
  return null;
}

export function splitDeliveryBody(body: string): { headline: string; summary: string | null } {
  const trimmed = body.trim();
  const periodIndex = trimmed.indexOf("。");
  const newlineIndex = trimmed.indexOf("\n");
  let splitIndex = -1;
  let includeDelimiter = false;

  if (periodIndex >= 0 && (newlineIndex < 0 || periodIndex < newlineIndex)) {
    splitIndex = periodIndex;
    includeDelimiter = true;
  } else if (newlineIndex >= 0) {
    splitIndex = newlineIndex;
  }

  if (splitIndex < 0) return { headline: trimmed, summary: null };

  const headline = (includeDelimiter ? trimmed.slice(0, splitIndex + 1) : trimmed.slice(0, splitIndex)).trim();
  const rest = trimmed.slice(splitIndex + 1).trim();

  if (!rest) return { headline, summary: null };
  if (includeDelimiter && !rest.includes("\n") && rest.length <= DELIVERY_INLINE_MAX_LENGTH) {
    return { headline: trimmed, summary: null };
  }
  return { headline, summary: rest };
}

export function routinePreviewText(bodies: readonly string[]): string {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const body of bodies) {
    const firstLine = (body.split("\n")[0] ?? "").trim().replace(/。+$/, "").trim();
    if (!firstLine) continue;
    const clipped = firstLine.length > ROUTINE_PREVIEW_MAX_LENGTH
      ? `${firstLine.slice(0, ROUTINE_PREVIEW_MAX_LENGTH)}…`
      : firstLine;
    if (seen.has(clipped)) continue;
    seen.add(clipped);
    labels.push(clipped);
    if (labels.length >= ROUTINE_PREVIEW_COUNT) break;
  }
  return labels.join(" · ");
}
