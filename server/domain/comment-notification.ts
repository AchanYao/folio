import type { CommentNotification, CommentNotificationResult } from "@shared/dto/collaboration.js";
import type { FolioStore } from "../store/index.js";
import type { TaskStageRow } from "../store/workflow.js";
import type { StageRunRow } from "../store/stage-runs.js";
import type { TaskRow } from "../store/tasks.js";
import type { CommentRow } from "../store/collaboration.js";
import type { CommentNotificationPaseoPort } from "./ports/paseo.js";
import { commandFailureKind, sameEndpoint } from "./ports/paseo-helpers.js";
import { redactSensitiveText } from "../redact.js";
import { isTaskClosed } from "./task-closure.js";
import type { WorkflowEngine } from "./workflow/engine.js";

type SkippedReason = Extract<CommentNotificationResult, { status: "skipped" }>["reason"];
function skipped(reason: SkippedReason): CommentNotificationResult {
  return { status: "skipped", reason };
}

type DeliveryContext = { store: FolioStore; bridge: CommentNotificationPaseoPort; engine: WorkflowEngine };
type BoundRun = StageRunRow & { paseo_agent_id: string };
type BoundStage = { index: number; stage: TaskStageRow; run: BoundRun };
type ReceiptStatus = CommentNotificationResult | { status: "pending"; phase: "sending" };

export function pendingCommentReceipt(stage: TaskStageRow): CommentNotification {
  return { stageId: stage.id, stageName: stage.name, stagePosition: stage.position, status: "pending", phase: "checking" };
}

export async function notifyCommentStages(ctx: DeliveryContext, task: TaskRow, comment: CommentRow, stages: TaskStageRow[]): Promise<CommentNotification[]> {
  const receipts = stages.map(pendingCommentReceipt);
  const groups = new Map<string, BoundStage[]>();
  const update = (index: number, status: ReceiptStatus) => {
    const { stageId, stageName, stagePosition } = receipts[index]!;
    receipts[index] = { stageId, stageName, stagePosition, ...status };
  };
  for (const [index, stage] of stages.entries()) {
    const run = ctx.store.runs.latestBoundStageAgent(task.id, stage.id);
    if (!run?.paseo_agent_id) {
      update(index, skipped("no_agent"));
      continue;
    }
    // Distinct workflow runs can reference the same Paseo session. Only that exact endpoint + Agent can share a send.
    const key = JSON.stringify([run.connection_id, run.paseo_endpoint_generation ?? 0, run.paseo_agent_id]);
    const entry = { index, stage, run: { ...run, paseo_agent_id: run.paseo_agent_id } };
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  ctx.store.collaboration.setCommentNotifications(comment.id, receipts);
  await Promise.all([...groups.values()].map(async (group) => {
    const result = await deliverCommentGroup(ctx, task, comment, group, (entries, status) => {
      for (const entry of entries) update(entry.index, status);
      ctx.store.collaboration.setCommentNotifications(comment.id, receipts);
    });
    for (const entry of group) {
      const receipt = receipts[entry.index]!;
      if (receipt.status === "pending") update(entry.index, result);
    }
    ctx.store.collaboration.setCommentNotifications(comment.id, receipts);
  }));
  return receipts;
}

async function deliverCommentGroup(
  { store, bridge, engine }: DeliveryContext,
  task: TaskRow, comment: CommentRow, group: BoundStage[], publish: (entries: BoundStage[], status: ReceiptStatus) => void,
): Promise<CommentNotificationResult> {
  const { run } = group[0]!;
  const connection = run.connection_id ? store.connections.getConnection(run.connection_id) : null;
  if (!sameEndpoint(run, connection)) return skipped("endpoint_changed");
  if (group.some((entry) => engine.hasPendingAgentArchive(entry.run.id))) return skipped("archiving");
  if (!bridge.isLive(connection.id)) return skipped("offline");

  let agent;
  try {
    agent = await bridge.inspectLive(connection.id, run.paseo_agent_id);
  } catch (error) {
    if (!sameEndpoint(run, store.connections.getConnection(connection.id))) return skipped("endpoint_changed");
    // Nothing was sent, even if the lookup itself had an unknown outcome.
    return skipped(commandFailureKind(error) === "not_sent" ? "offline" : "inspection_failed");
  }
  if (!agent) return skipped("agent_missing");
  if (agent.archivedAt != null) return skipped("archived");
  if (agent.pendingPermissions.length > 0) return skipped("permissions");
  if (agent.status === "closed" && agent.resumable === false) return skipped("agent_closed");
  if (agent.status === "unknown") return skipped("agent_unknown");
  const taskLabel = agent.labels?.["folio.task_id"]?.trim();
  if (agent.id !== run.paseo_agent_id || (taskLabel && taskLabel !== task.id)) return skipped("agent_mismatch");

  // The host check awaited I/O. Recheck local eligibility without redirecting the notification.
  const currentTask = store.tasks.getTask(task.id);
  if (!currentTask || isTaskClosed(currentTask)) return skipped("task_closed");
  if (!store.collaboration.getComment(comment.id)) return skipped("target_changed");
  if (!sameEndpoint(run, store.connections.getConnection(connection.id))) return skipped("endpoint_changed");
  const eligible: BoundStage[] = [];
  const unbound: BoundStage[] = [];
  const changed: BoundStage[] = [];
  for (const entry of group) {
    const stage = store.workflow.getTaskStage(entry.stage.id);
    const latest = stage?.archived_at === null && store.runs.latestBoundStageAgent(task.id, stage.id);
    if (latest === null) unbound.push(entry);
    else if (latest && latest.id === entry.run.id && latest.paseo_agent_id === run.paseo_agent_id && sameEndpoint(latest, connection)) eligible.push(entry);
    else changed.push(entry);
  }
  if (unbound.length) publish(unbound, skipped("no_agent"));
  if (changed.length) publish(changed, skipped("target_changed"));
  if (!eligible.length) return skipped("target_changed");
  const current = currentTask.current_run_id ? store.runs.getStageRun(currentTask.current_run_id) : null;
  const guardedRun = current && current.paseo_agent_id === run.paseo_agent_id && sameEndpoint(current, connection) ? current : null;
  if (eligible.some((entry) => engine.hasPendingAgentArchive(entry.run.id))
    || (guardedRun && engine.hasPendingAgentArchive(guardedRun.id))) return skipped("archiving");

  const text = redactSensitiveText(
    `Folio comment ${comment.id}\nTask: ${task.title} (${task.id})\nStages: ${eligible.map(({ stage }) => `#${stage.position + 1} ${stage.name}`).join(", ")}\nComment by: ${comment.actor_name}\n\n${comment.body}`,
    bridge.knownSecrets(),
  );
  const messageId = `comment:${comment.id}:${eligible[0]!.stage.id}`;
  // Keep the send's identity independently of the visible comment (which can be deleted).
  // The host can publish a turn before it acknowledges the request, or after a restart.
  store.transaction(() => {
    publish(eligible, { status: "pending", phase: "sending" });
    if (guardedRun) store.collaboration.recordCommentTurnDispatch(guardedRun, messageId);
  });
  try {
    await bridge.send(connection.id, run.paseo_agent_id, text, { messageId, activeTurnBehavior: "steer" }, connection.endpoint_generation);
    return { status: "sent" };
  } catch (error) {
    // Store only allowlisted reasons, never remote error strings or credentials.
    const outcome = error instanceof Error && error.name === "DaemonProtocolError" ? "unknown" : commandFailureKind(error);
    if (guardedRun && outcome !== "unknown") store.collaboration.removeCommentTurnDispatch(guardedRun.id, messageId);
    switch (outcome) {
      case "not_sent": return skipped(sameEndpoint(run, store.connections.getConnection(connection.id)) ? "offline" : "endpoint_changed");
      case "rejected": return { status: "failed", reason: "rejected" };
      case "unknown": return { status: "unknown", reason: "unconfirmed" };
    }
  }
}
