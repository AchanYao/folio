import type { CommentNotificationResult, CommentNotificationTarget } from "@shared/types.js";
import type { CommentRow, DeskStore, TaskRow, TaskStageRow } from "../db.js";
import type { PaseoBridge } from "../paseo/bridge.js";
import { sameEndpoint } from "../paseo/endpoint-generation.js";
import { commandFailureKind } from "../paseo/explain.js";
import { redactSensitiveText } from "../redact.js";
import { isTaskClosed } from "./task-closure.js";
import type { WorkflowEngine } from "./workflow.js";

type SkippedReason = Extract<CommentNotificationResult, { status: "skipped" }>["reason"];
function skipped(reason: SkippedReason): CommentNotificationResult {
  return { status: "skipped", reason };
}

export async function notifyCommentStage(
  { store, bridge, engine }: { store: DeskStore; bridge: PaseoBridge; engine: WorkflowEngine },
  task: TaskRow, stage: TaskStageRow, comment: CommentRow, target: CommentNotificationTarget,
): Promise<CommentNotificationResult> {
  const run = store.latestBoundStageAgent(task.id, stage.id);
  if (!run?.paseo_agent_id) return skipped("no_agent");
  const connection = run.connection_id ? store.getConnection(run.connection_id) : null;
  if (!sameEndpoint(run, connection)) return skipped("endpoint_changed");
  if (engine.hasPendingAgentArchive(run.id)) return skipped("archiving");
  if (!bridge.isLive(connection.id)) return skipped("offline");

  let agent;
  try {
    agent = await bridge.inspectLive(connection.id, run.paseo_agent_id);
  } catch (error) {
    if (!sameEndpoint(run, store.getConnection(connection.id))) return skipped("endpoint_changed");
    // Nothing was sent, even if the lookup itself had an unknown outcome.
    return skipped(commandFailureKind(error) === "not_sent" ? "offline" : "inspection_failed");
  }
  if (!agent) return skipped("agent_missing");
  if (agent.archivedAt != null) return skipped("archived");
  if (agent.pendingPermissions.length > 0) return skipped("permissions");
  if (agent.status === "closed" && agent.resumable === false) return skipped("agent_closed");
  if (agent.status === "unknown") return skipped("agent_unknown");
  const taskLabel = agent.labels?.["folio.task_id"];
  if (agent.id !== run.paseo_agent_id || (taskLabel !== undefined && taskLabel !== task.id)) return skipped("agent_mismatch");

  // The host check awaited I/O. Recheck local eligibility without redirecting the notification.
  const currentTask = store.getTask(task.id);
  if (!currentTask || isTaskClosed(currentTask)) return skipped("task_closed");
  const currentStage = store.getTaskStage(stage.id);
  const latest = store.latestBoundStageAgent(task.id, stage.id);
  if (!currentStage || currentStage.archived_at !== null || !store.getComment(comment.id)
    || latest?.id !== run.id || latest.paseo_agent_id !== run.paseo_agent_id || latest.connection_id !== run.connection_id
    || latest.paseo_endpoint_generation !== run.paseo_endpoint_generation) return skipped("target_changed");
  if (!sameEndpoint(run, store.getConnection(connection.id))) return skipped("endpoint_changed");
  if (engine.hasPendingAgentArchive(run.id)) return skipped("archiving");

  const text = redactSensitiveText(
    `Folio comment ${comment.id}\nTask: ${task.title} (${task.id})\nStage: ${stage.name}\nComment by: ${comment.actor_name}\n\n${comment.body}`,
    bridge.knownSecrets(),
  );
  const messageId = `comment:${comment.id}`;
  // Keep the send's identity independently of the visible comment (which can be deleted).
  // The host can publish a turn before it acknowledges the request, or after a restart.
  const guard = currentTask.current_run_id === run.id;
  store.transaction(() => {
    store.setCommentNotification(comment.id, { ...target, status: "pending", phase: "sending" });
    if (guard) store.recordCommentTurnDispatch(run, messageId);
  });
  try {
    await bridge.send(connection.id, run.paseo_agent_id, text, { messageId, activeTurnBehavior: "steer" }, connection.endpoint_generation);
    return { status: "sent" };
  } catch (error) {
    // Store only allowlisted reasons, never remote error strings or credentials.
    const outcome = error instanceof Error && error.name === "DaemonProtocolError" ? "unknown" : commandFailureKind(error);
    if (guard && outcome !== "unknown") store.removeCommentTurnDispatch(run.id, messageId);
    switch (outcome) {
      case "not_sent": return skipped(sameEndpoint(run, store.getConnection(connection.id)) ? "offline" : "endpoint_changed");
      case "rejected": return { status: "failed", reason: "rejected" };
      case "unknown": return { status: "unknown", reason: "unconfirmed" };
    }
  }
}
