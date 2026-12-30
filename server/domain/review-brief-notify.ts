import type { ReviewBriefDeliveryReceiptDto } from "@shared/dto/review-brief.js";
import type { FolioStore } from "../store/index.js";
import type { ReviewBriefRow } from "../store/review-briefs.js";
import type { TaskRow } from "../store/tasks.js";
import type { CommentNotificationPaseoPort } from "./ports/paseo.js";
import { commandFailureKind, sameEndpoint } from "./ports/paseo-helpers.js";
import { redactSensitiveText } from "../redact.js";
import { isTaskClosed } from "./task-closure.js";
import type { WorkflowEngine } from "./workflow/engine.js";

export type ReviewBriefNotifyContext = {
  store: FolioStore;
  bridge: CommentNotificationPaseoPort;
  engine: WorkflowEngine;
};

type NotifyKind =
  | { kind: "continue_stage"; rev: number; decisionCount: number }
  | { kind: "ask"; rev: number; openAnnotationCount: number; eventId: string };

/**
 * Targeted single-run notification for `continue_stage` wakeup or `ask` reminder.
 * Never fans out to arbitrary stages and never embeds sensitive brief/annotation text.
 */
export async function notifyReviewBriefRun(
  ctx: ReviewBriefNotifyContext,
  task: TaskRow,
  brief: ReviewBriefRow,
  payload: NotifyKind,
): Promise<ReviewBriefDeliveryReceiptDto> {
  const { store, bridge, engine } = ctx;
  const runId = brief.active_run_id;
  if (!runId) return { status: "skipped", reason: "no_agent" };
  const run = store.runs.getStageRun(runId);
  const driver = run && engine.driver(run.driver_type ?? "paseo");
  if (driver && !driver.capabilities.interactiveChat) return { status: "skipped", reason: "driver_unsupported" };
  if (!run || run.task_id !== task.id || !run.paseo_agent_id) {
    return { status: "skipped", reason: "no_agent" };
  }
  const connection = run.connection_id ? store.connections.getConnection(run.connection_id) : null;
  const hostName = connection?.name?.trim() || null;
  if (!sameEndpoint(run, connection)) return { status: "skipped", reason: "endpoint_changed", hostName };
  if (engine.hasPendingAgentArchive(run.id)) return { status: "skipped", reason: "archiving", hostName };
  if (payload.kind === "ask" && store.resources.hasResumeIntentForAgent(connection.id, connection.endpoint_generation, run.paseo_agent_id)) {
    return { status: "skipped", reason: "resume_pending", hostName };
  }
  if (!bridge.isLive(connection.id)) return { status: "skipped", reason: "offline", hostName };

  let agent;
  try {
    agent = await bridge.inspectLive(connection.id, run.paseo_agent_id);
  } catch (error) {
    if (!store.isOpen()) return { status: "skipped", reason: "closed", hostName };
    if (!sameEndpoint(run, store.connections.getConnection(connection.id))) {
      return { status: "skipped", reason: "endpoint_changed", hostName };
    }
    return {
      status: "skipped",
      reason: commandFailureKind(error) === "not_sent" ? "offline" : "inspection_failed",
      hostName,
    };
  }
  if (!store.isOpen()) return { status: "skipped", reason: "closed", hostName };
  if (!agent) return { status: "skipped", reason: "agent_missing", hostName };
  if (agent.archivedAt != null) return { status: "skipped", reason: "archived", hostName };
  if (agent.pendingPermissions.length > 0) return { status: "skipped", reason: "permissions", hostName };
  if (agent.status === "closed" && agent.resumable === false) return { status: "skipped", reason: "agent_closed", hostName };
  if (agent.status === "unknown") return { status: "skipped", reason: "agent_unknown", hostName };
  const taskLabel = agent.labels?.["folio.task_id"]?.trim();
  if (agent.id !== run.paseo_agent_id || (taskLabel && taskLabel !== task.id)) {
    return { status: "skipped", reason: "agent_mismatch", hostName };
  }

  // Recheck local state after host I/O before dispatching.
  const currentTask = store.tasks.getTask(task.id);
  if (!currentTask || isTaskClosed(currentTask)) return { status: "skipped", reason: "task_closed", hostName };
  const freshConnection = store.connections.getConnection(connection.id);
  if (!sameEndpoint(run, freshConnection)) return { status: "skipped", reason: "endpoint_changed", hostName };
  const freshRun = store.runs.getStageRun(run.id);
  if (!freshRun || freshRun.paseo_agent_id !== run.paseo_agent_id || !sameEndpoint(freshRun, freshConnection)) {
    return { status: "skipped", reason: "target_changed", hostName };
  }
  if (payload.kind === "continue_stage") {
    if (currentTask.current_run_id !== freshRun.id || (freshRun.status !== "running" && freshRun.status !== "awaiting_delivery")) {
      return { status: "skipped", reason: "target_changed", hostName };
    }
  }
  const current = currentTask.current_run_id ? store.runs.getStageRun(currentTask.current_run_id) : null;
  // Only `ask` follow-ups belong in comment_turn_dispatches (covering reused sessions too).
  // `continue_stage` wakeups are real work turns and must NOT suppress ObservationsCommit resume.
  const guardedRun = payload.kind === "ask"
    && current
    && current.paseo_agent_id === freshRun.paseo_agent_id
    && sameEndpoint(current, freshConnection)
    ? current
    : null;
  if (engine.hasPendingAgentArchive(freshRun.id) || (guardedRun && engine.hasPendingAgentArchive(guardedRun.id))) {
    return { status: "skipped", reason: "archiving", hostName };
  }

  const inject = freshConnection.inject_folio_mcp !== 0;
  const lines = payload.kind === "continue_stage"
    ? [
        `Folio review brief ${brief.id} (rev v${payload.rev}) was approved to continue this stage.`,
        `Task: ${currentTask.title} (${currentTask.id})`,
        `Recorded decisions: ${payload.decisionCount}`,
        inject
          ? `Action: Call get_review_brief (briefId: "${brief.id}", rev: ${payload.rev}) to read the recorded decisions, then continue and complete this stage.`
          : `Action: Read the recorded decisions for brief ${brief.id} (rev v${payload.rev}) in Folio, then continue and complete this stage.`,
      ]
    : [
        `Folio review brief ${brief.id} (rev v${payload.rev}) has a follow-up question.`,
        `Task: ${currentTask.title} (${currentTask.id})`,
        `Open annotations: ${payload.openAnnotationCount}`,
        inject
          ? `Action: Call get_review_brief (briefId: "${brief.id}", rev: ${payload.rev}) to inspect the follow-up question and annotations.`
          : `Action: Inspect brief ${brief.id} (rev v${payload.rev}) in Folio to read the follow-up question.`,
      ];
  const prompt = redactSensitiveText(lines.join("\n"), bridge.knownSecrets());
  const messageId = payload.kind === "continue_stage"
    ? `brief-continue:${brief.id}:v${payload.rev}:${freshRun.id}`
    : `brief-ask:${brief.id}:v${payload.rev}:${payload.eventId}`;

  if (guardedRun || payload.kind === "ask") {
    const blockedByResume = store.transaction(() => {
      if (payload.kind === "ask" && store.resources.hasResumeIntentForAgent(freshConnection.id, freshConnection.endpoint_generation, freshRun.paseo_agent_id!)) {
        return true;
      }
      if (guardedRun) store.collaboration.recordCommentTurnDispatch(guardedRun, messageId);
      return false;
    });
    if (blockedByResume) return { status: "skipped", reason: "resume_pending", hostName };
  }
  try {
    const envoy = await engine.driver(freshRun.driver_type ?? "paseo").sendContinuation(payload.kind === "ask" ? "brief_ask" : "brief_continue", () => bridge.send(
      freshConnection.id,
      freshRun.paseo_agent_id!,
      prompt,
      { messageId, activeTurnBehavior: "steer" },
      freshConnection.endpoint_generation,
    ));
    if (envoy.kind === "unsupported") return { status: "skipped", reason: "driver_unsupported", hostName };
    return { status: "dispatched", hostName };
  } catch (error) {
    const outcome = error instanceof Error && error.name === "DaemonProtocolError" ? "unknown" : commandFailureKind(error);
    if (guardedRun && outcome !== "unknown" && store.isOpen()) {
      store.collaboration.removeCommentTurnDispatch(guardedRun.id, messageId);
    }
    if (outcome === "not_sent") {
      return {
        status: "skipped",
        reason: store.isOpen() && sameEndpoint(freshRun, store.connections.getConnection(freshConnection.id))
          ? "offline"
          : store.isOpen()
            ? "endpoint_changed"
            : "closed",
        hostName,
      };
    }
    return {
      status: "failed",
      reason: outcome === "rejected" ? "rejected" : "unconfirmed",
      hostName,
    };
  }
}
