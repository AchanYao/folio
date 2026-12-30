import { truncateText } from "@shared/comment-semantics.js";
import type { CommentNotification, CommentNotificationResult } from "@shared/dto/collaboration.js";
import { capabilitiesForDriver } from "@shared/dto/execution-driver.js";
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
import { commentHasOpenItems } from "./comments.js";
import {
  commentArtifactIds,
  commentAttachmentIds,
  commentEntityRefs,
  commentImageAnnotations,
} from "./comment-attachments.js";

const NOTIFY_MEDIA_MAX = 10;
const NOTIFY_LABEL_MAX = 120;
const NOTIFY_HREF_MAX = 200;
const NOTIFY_ANNOTATION_NOTE_MAX = 200;

function singleLine(value: string, max: number): string {
  return truncateText(value.replace(/\s+/g, " ").trim(), max);
}

type SkippedReason = Extract<CommentNotificationResult, { status: "skipped" }>["reason"];
function skipped(reason: SkippedReason): CommentNotificationResult {
  return { status: "skipped", reason };
}

type DeliveryContext = { store: FolioStore; bridge: CommentNotificationPaseoPort; engine: WorkflowEngine };
type TrackedDeliveryContext = Omit<DeliveryContext, "bridge"> & {
  bridge: CommentNotificationPaseoPort & { track(work: Promise<void>): void };
};
type BoundRun = StageRunRow & { paseo_agent_id: string };
type BoundStage = { index: number; stage: TaskStageRow; run: BoundRun };
type ReceiptStatus = CommentNotificationResult | { status: "pending"; phase: "sending" };

export type CommentNotificationPlan = {
  receipts: CommentNotification[];
  remoteGroups: BoundStage[][];
};

function applyReceiptStatus(receipts: CommentNotification[], index: number, status: ReceiptStatus): void {
  const { stageId, stageName, stagePosition } = receipts[index]!;
  receipts[index] = { stageId, stageName, stagePosition, ...status };
}

export function pendingCommentReceipt(stage: TaskStageRow): CommentNotification {
  return { stageId: stage.id, stageName: stage.name, stagePosition: stage.position, status: "pending", phase: "checking" };
}

export function commentStageTarget(store: FolioStore, taskId: string, stageId: string): StageRunRow | "unsupported" | null {
  const execution = store.runs.latestStageExecution(taskId, stageId);
  if (execution && !capabilitiesForDriver(execution.driver_type ?? "paseo").interactiveChat) return "unsupported";
  return store.runs.latestBoundStageAgent(taskId, stageId);
}

/** Pure local SQLite and in-memory precheck (zero network I/O). */
export function planCommentNotifications(
  ctx: Pick<DeliveryContext, "store" | "engine"> & { bridge: Pick<CommentNotificationPaseoPort, "isLive"> },
  task: TaskRow,
  stages: TaskStageRow[],
): CommentNotificationPlan {
  const receipts = stages.map(pendingCommentReceipt);
  const groups = new Map<string, BoundStage[]>();
  for (const [index, stage] of stages.entries()) {
    const run = commentStageTarget(ctx.store, task.id, stage.id);
    if (run === "unsupported") {
      applyReceiptStatus(receipts, index, skipped("driver_unsupported"));
      continue;
    }
    if (!run?.paseo_agent_id) {
      applyReceiptStatus(receipts, index, skipped("no_agent"));
      continue;
    }
    // Distinct workflow runs can reference the same Paseo session. Only that exact endpoint + Agent can share a send.
    const key = JSON.stringify([run.connection_id, run.paseo_endpoint_generation ?? 0, run.paseo_agent_id]);
    const entry = { index, stage, run: { ...run, paseo_agent_id: run.paseo_agent_id } };
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  const current = task.current_run_id ? ctx.store.runs.getStageRun(task.current_run_id) : null;
  const remoteGroups: BoundStage[][] = [];
  for (const group of groups.values()) {
    const { run } = group[0]!;
    const connection = run.connection_id ? ctx.store.connections.getConnection(run.connection_id) : null;
    if (!sameEndpoint(run, connection)) {
      for (const entry of group) applyReceiptStatus(receipts, entry.index, skipped("endpoint_changed"));
      continue;
    }
    const guardedRun = current && current.paseo_agent_id === run.paseo_agent_id && sameEndpoint(current, connection) ? current : null;
    if (group.some((entry) => ctx.engine.hasPendingAgentArchive(entry.run.id))
      || (guardedRun && ctx.engine.hasPendingAgentArchive(guardedRun.id))) {
      for (const entry of group) applyReceiptStatus(receipts, entry.index, skipped("archiving"));
      continue;
    }
    if (ctx.store.resources.hasResumeIntentForAgent(connection.id, connection.endpoint_generation, run.paseo_agent_id)) {
      for (const entry of group) applyReceiptStatus(receipts, entry.index, skipped("resume_pending"));
      continue;
    }
    if (!ctx.bridge.isLive(connection.id)) {
      for (const entry of group) applyReceiptStatus(receipts, entry.index, skipped("offline"));
      continue;
    }
    remoteGroups.push(group);
  }
  return { receipts, remoteGroups };
}

async function runRemoteGroups(
  ctx: DeliveryContext,
  task: TaskRow,
  comment: CommentRow,
  plan: CommentNotificationPlan,
): Promise<void> {
  const { receipts, remoteGroups } = plan;
  const stopped = () => ctx.engine.isStopped();
  const persist = () => {
    if (!stopped()) ctx.store.collaboration.setCommentNotifications(comment.id, receipts);
  };
  await Promise.all(remoteGroups.map(async (group) => {
    try {
      const result = await deliverCommentGroup(
        ctx,
        task,
        comment,
        group,
        (entries, status) => {
          if (stopped()) return;
          for (const entry of entries) applyReceiptStatus(receipts, entry.index, status);
          ctx.store.collaboration.setCommentNotifications(comment.id, receipts);
        },
        (entries, action) => {
          const snapshot = entries.map((entry) => ({ index: entry.index, receipt: receipts[entry.index]! }));
          try {
            action();
          } catch (error) {
            for (const item of snapshot) receipts[item.index] = item.receipt;
            throw error;
          }
        },
      );
      if (result === null || stopped()) return;
      for (const entry of group) {
        if (receipts[entry.index]!.status === "pending") applyReceiptStatus(receipts, entry.index, result);
      }
      persist();
    } catch (error) {
      console.error("[folio] comment notification failed", error instanceof Error ? error.name : "error");
      if (stopped()) return;
      for (const entry of group) {
        const receipt = receipts[entry.index]!;
        if (receipt.status === "pending") {
          applyReceiptStatus(receipts, entry.index, receipt.phase === "sending"
            ? { status: "unknown", reason: "unconfirmed" }
            : skipped("inspection_failed"));
        }
      }
      try {
        persist();
      } catch (persistError) {
        console.error("[folio] comment notification persist failed", persistError instanceof Error ? persistError.name : "error");
      }
    }
  }));
}

export function scheduleCommentNotifications(
  ctx: TrackedDeliveryContext,
  task: TaskRow,
  comment: CommentRow,
  plan: CommentNotificationPlan,
): void {
  if (plan.remoteGroups.length === 0 || ctx.engine.isStopped()) return;
  ctx.bridge.track(runRemoteGroups(ctx, task, comment, plan));
}

export async function notifyCommentStages(ctx: DeliveryContext, task: TaskRow, comment: CommentRow, stages: TaskStageRow[]): Promise<CommentNotification[]> {
  const plan = planCommentNotifications(ctx, task, stages);
  if (!ctx.engine.isStopped()) ctx.store.collaboration.setCommentNotifications(comment.id, plan.receipts);
  if (plan.remoteGroups.length > 0) await runRemoteGroups(ctx, task, comment, plan);
  return plan.receipts;
}

async function deliverCommentGroup(
  { store, bridge, engine }: DeliveryContext,
  task: TaskRow,
  comment: CommentRow,
  group: BoundStage[],
  publish: (entries: BoundStage[], status: ReceiptStatus) => void,
  withRollback: (entries: BoundStage[], action: () => void) => void,
): Promise<CommentNotificationResult | null> {
  const stopped = () => engine.isStopped();
  if (stopped()) return null;
  const { run } = group[0]!;
  const unsupported = group.filter((entry) => commentStageTarget(store, task.id, entry.stage.id) === "unsupported");
  if (unsupported.length) publish(unsupported, skipped("driver_unsupported"));
  if (unsupported.length === group.length) return null;
  const connection = run.connection_id ? store.connections.getConnection(run.connection_id) : null;
  if (!sameEndpoint(run, connection)) return skipped("endpoint_changed");
  const preCurrent = task.current_run_id ? store.runs.getStageRun(task.current_run_id) : null;
  const preGuarded = preCurrent && preCurrent.paseo_agent_id === run.paseo_agent_id && sameEndpoint(preCurrent, connection) ? preCurrent : null;
  if (group.some((entry) => engine.hasPendingAgentArchive(entry.run.id))
    || (preGuarded && engine.hasPendingAgentArchive(preGuarded.id))) return skipped("archiving");
  if (store.resources.hasResumeIntentForAgent(connection.id, connection.endpoint_generation, run.paseo_agent_id)) {
    return skipped("resume_pending");
  }
  if (!bridge.isLive(connection.id)) return skipped("offline");

  if (stopped()) return null;
  let agent;
  try {
    agent = await bridge.inspectLive(connection.id, run.paseo_agent_id);
  } catch (error) {
    if (stopped()) return null;
    if (!sameEndpoint(run, store.connections.getConnection(connection.id))) return skipped("endpoint_changed");
    // Nothing was sent, even if the lookup itself had an unknown outcome.
    return skipped(commandFailureKind(error) === "not_sent" ? "offline" : "inspection_failed");
  }
  if (stopped()) return null;
  if (!agent) return skipped("agent_missing");
  if (agent.archivedAt != null) return skipped("archived");
  if (agent.pendingPermissions.length > 0) return skipped("permissions");
  if (agent.status === "closed" && agent.resumable === false) return skipped("agent_closed");
  if (agent.status === "unknown") return skipped("agent_unknown");
  const taskLabel = agent.labels?.["folio.task_id"]?.trim();
  if (agent.id !== run.paseo_agent_id || (taskLabel && taskLabel !== task.id)) return skipped("agent_mismatch");

  // The host check awaited I/O. Recheck local eligibility without redirecting the notification.
  if (stopped()) return null;
  const currentTask = store.tasks.getTask(task.id);
  if (!currentTask || isTaskClosed(currentTask)) return skipped("task_closed");
  if (!store.collaboration.getComment(comment.id)) return skipped("target_changed");
  if (!sameEndpoint(run, store.connections.getConnection(connection.id))) return skipped("endpoint_changed");
  const eligible: BoundStage[] = [];
  const unbound: BoundStage[] = [];
  const changed: BoundStage[] = [];
  const unsupportedAfterCheck: BoundStage[] = [];
  for (const entry of group) {
    const stage = store.workflow.getTaskStage(entry.stage.id);
    const latest = stage?.archived_at === null && commentStageTarget(store, task.id, stage.id);
    if (latest === "unsupported") unsupportedAfterCheck.push(entry);
    else if (latest === null) unbound.push(entry);
    else if (latest && latest.id === entry.run.id && latest.paseo_agent_id === run.paseo_agent_id && sameEndpoint(latest, connection)) eligible.push(entry);
    else changed.push(entry);
  }
  if (unbound.length) publish(unbound, skipped("no_agent"));
  if (unsupportedAfterCheck.length) publish(unsupportedAfterCheck, skipped("driver_unsupported"));
  if (changed.length) publish(changed, skipped("target_changed"));
  if (!eligible.length) return skipped("target_changed");
  const current = currentTask.current_run_id ? store.runs.getStageRun(currentTask.current_run_id) : null;
  const guardedRun = current && current.paseo_agent_id === run.paseo_agent_id && sameEndpoint(current, connection) ? current : null;
  if (eligible.some((entry) => engine.hasPendingAgentArchive(entry.run.id))
    || (guardedRun && engine.hasPendingAgentArchive(guardedRun.id))) return skipped("archiving");

  const lines = [
    typeof comment.seq === "number" ? `Folio comment #C${comment.seq} (${comment.id})` : `Folio comment ${comment.id}`,
    `Task: ${task.title} (${task.id})`,
    `Stages: ${eligible.map(({ stage }) => `#${stage.position + 1} ${stage.name}`).join(", ")}`,
    `Kind: ${comment.kind ?? "note"}${comment.status != null ? ` (${comment.status})` : ""}`,
    `Comment by: ${comment.actor_name}`,
  ];
  if (comment.parent_comment_id) {
    const parent = store.collaboration.getComment(comment.parent_comment_id);
    const targetSuffix = comment.target_item_id ? `.${comment.target_item_id}` : "";
    if (parent && parent.task_id === task.id) {
      const parentRef = typeof parent.seq === "number" ? `#C${parent.seq}` : parent.id;
      lines.push(`Follows: ${parentRef}${targetSuffix} (${parent.id})`);
    } else {
      lines.push(`Follows: ${comment.parent_comment_id}${targetSuffix}`);
    }
  }
  if (comment.status === "open" || commentHasOpenItems(comment)) {
    const ref = comment.seq != null ? `#C${comment.seq}` : comment.id;
    lines.push(connection?.inject_folio_mcp !== 0
      ? `Action: Once addressed, reply and resolve ${ref} (${comment.id}) in Folio (using add_comment resolves or update_comment_status).`
      : `Action: Once addressed, reply and resolve ${ref} (${comment.id}) in Folio.`);
  }
  const attachmentIds = commentAttachmentIds(comment);
  if (attachmentIds.length > 0) {
    const shown = attachmentIds.slice(0, NOTIFY_MEDIA_MAX).map((id) => {
      const attachment = store.collaboration.getAttachment(id);
      return attachment && attachment.task_id === task.id
        ? `${id} (${singleLine(attachment.filename, NOTIFY_LABEL_MAX)})`
        : id;
    });
    const more = attachmentIds.length > NOTIFY_MEDIA_MAX ? ` (+${attachmentIds.length - NOTIFY_MEDIA_MAX} more)` : "";
    lines.push(`Attachments: ${shown.join(", ")}${more}`);
  }
  const artifactIds = commentArtifactIds(comment);
  if (artifactIds.length > 0) {
    const artifactsById = new Map(store.collaboration.listArtifacts(task.id).map((item) => [item.id, item]));
    const shown = artifactIds.slice(0, NOTIFY_MEDIA_MAX).map((id) => {
      const artifact = artifactsById.get(id);
      return artifact
        ? `${id} (${singleLine(artifact.label, NOTIFY_LABEL_MAX)}: ${singleLine(artifact.href, NOTIFY_HREF_MAX)})`
        : id;
    });
    const more = artifactIds.length > NOTIFY_MEDIA_MAX ? ` (+${artifactIds.length - NOTIFY_MEDIA_MAX} more)` : "";
    lines.push(`Artifacts: ${shown.join(", ")}${more}`);
  }
  const annotations = commentImageAnnotations(comment);
  if (annotations.length > 0) {
    const more = annotations.length > NOTIFY_MEDIA_MAX ? ` (+${annotations.length - NOTIFY_MEDIA_MAX} more)` : "";
    lines.push(`Image annotations:${more}`);
    for (const annotation of annotations.slice(0, NOTIFY_MEDIA_MAX)) {
      const attachment = store.collaboration.getAttachment(annotation.attachmentId);
      const target = attachment && attachment.task_id === task.id
        ? `${annotation.attachmentId} ${singleLine(attachment.filename, NOTIFY_LABEL_MAX)}`
        : annotation.attachmentId;
      const coords = `x=${annotation.x.toFixed(4)}, y=${annotation.y.toFixed(4)}, w=${annotation.width.toFixed(4)}, h=${annotation.height.toFixed(4)}`;
      const note = singleLine(annotation.note, NOTIFY_ANNOTATION_NOTE_MAX);
      lines.push(`- #${annotation.id} [${target}] region (${coords}): ${note}`);
    }
  }
  const refs = commentEntityRefs(comment);
  if (refs.length > 0) {
    const shown = refs.slice(0, NOTIFY_MEDIA_MAX).map((ref) => `${ref.kind} ${ref.id} (${singleLine(ref.label, NOTIFY_LABEL_MAX)})`);
    const more = refs.length > NOTIFY_MEDIA_MAX ? ` (+${refs.length - NOTIFY_MEDIA_MAX} more)` : "";
    lines.push(`References: ${shown.join(", ")}${more}`);
  }
  const text = redactSensitiveText(`${lines.join("\n")}\n\n${comment.body}`, bridge.knownSecrets());
  const messageId = `comment:${comment.id}:${eligible[0]!.stage.id}`;
  // Keep the send's identity independently of the visible comment (which can be deleted).
  // The host can publish a turn before it acknowledges the request, or after a restart.
  if (stopped()) return null;
  let blockedByResume = false;
  withRollback(eligible, () => {
    store.transaction(() => {
      if (store.resources.hasResumeIntentForAgent(connection.id, connection.endpoint_generation, run.paseo_agent_id)) {
        blockedByResume = true;
        return;
      }
      publish(eligible, { status: "pending", phase: "sending" });
      if (guardedRun) store.collaboration.recordCommentTurnDispatch(guardedRun, messageId);
    });
  });
  if (blockedByResume) return skipped("resume_pending");
  if (stopped()) return null;
  try {
    const receipt = await engine.driver(run.driver_type ?? "paseo").sendContinuation("mention", () =>
      bridge.send(connection.id, run.paseo_agent_id, text, { messageId, activeTurnBehavior: "steer" }, connection.endpoint_generation));
    if (receipt.kind === "unsupported") return skipped("driver_unsupported");
    if (stopped()) return null;
    return { status: "sent" };
  } catch (error) {
    if (stopped()) return null;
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
