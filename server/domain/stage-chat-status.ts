import { sameChatBinding, stageChatCommentMessageId, stageChatSubmissionIdFromRef, type ChatDelivery, type StageChatDeliveryStatusResponse } from "@shared/dto/stage-chat.js";
import { capabilitiesForDriver } from "@shared/dto/execution-driver.js";
import { httpError } from "../errors.js";
import type { StoredCommentNotification } from "../store/collaboration.js";
import type { StageRunRow } from "../store/stage-runs.js";
import type { StageChatDeps } from "./stage-chat-admission.js";

export async function inspectStageChatDeliveryStatus(
  deps: StageChatDeps,
  taskId: string,
  runId: string,
  delivery: ChatDelivery,
): Promise<StageChatDeliveryStatusResponse> {
  const run = deps.store.runs.getStageRun(runId);
  if (!run || run.task_id !== taskId) throw httpError(404, "not_found", "stage_chat.run_not_found");
  const driverType = run.driver_type ?? "paseo";
  if (run.kind !== "agent" || !capabilitiesForDriver(driverType).interactiveChat) {
    throw httpError(400, "unsupported_driver_capability", "stage_chat.unsupported_driver");
  }
  const matchesRunBinding = (row: StageRunRow | null) =>
    Boolean(row
      && row.task_id === taskId
      && row.connection_id === delivery.connectionId
      && (row.paseo_endpoint_generation ?? 0) === delivery.endpointGeneration
      && row.paseo_agent_id === delivery.agentId);

  if (!matchesRunBinding(run)) return { status: "target_changed", ...delivery };
  const connection = deps.store.connections.getConnection(delivery.connectionId);
  if (!connection || connection.endpoint_generation !== delivery.endpointGeneration) {
    return { status: "endpoint_changed", ...delivery };
  }
  const submissionId = stageChatSubmissionIdFromRef(runId, delivery.messageId);
  if (submissionId) {
    const saved = deps.store.collaboration.getCommentBySubmission(taskId, submissionId);
    if (!saved?.notification_json) return { status: "unknown", ...delivery };
    const receipt = (JSON.parse(saved.notification_json) as StoredCommentNotification[]).find((candidate) =>
      candidate.delivery?.messageId === stageChatCommentMessageId(runId, saved.id) && sameChatBinding(candidate.delivery, delivery));
    if (!receipt?.delivery) return { status: "target_changed", ...delivery };
    delivery = receipt.delivery;
    if (receipt.status === "skipped" || receipt.status === "failed") return { status: "not_sent", ...delivery };
    if (receipt.status === "pending" && receipt.phase === "checking") return { status: "unknown", ...delivery };
  }
  const chatSession = deps.bridge.captureChatSession(delivery.connectionId, delivery.endpointGeneration);
  if (!chatSession || !chatSession.isValid()) return { status: "offline", ...delivery };

  let check;
  try {
    check = await chatSession.inspectMessageDelivery(delivery.agentId, { messageId: delivery.messageId });
  } catch {
    check = { status: "unknown" as const };
  }
  // Post-await revalidation: never report stale results after rebind/retarget/reconnect.
  if (!matchesRunBinding(deps.store.runs.getStageRun(runId))) return { status: "target_changed", ...delivery };
  const freshConnection = deps.store.connections.getConnection(delivery.connectionId);
  if (!freshConnection || freshConnection.endpoint_generation !== delivery.endpointGeneration) {
    return { status: "endpoint_changed", ...delivery };
  }
  if (!chatSession.isValid()) return { status: "unavailable", ...delivery };

  if (check.status === "confirmed") {
    if (check.source === "queue") return { status: "confirmed_queued", source: "queue", ...delivery };
    if (check.source === "timeline") return { status: "confirmed_timeline", source: "timeline", ...delivery };
    return { status: "unknown", ...delivery };
  }
  if (check.status === "absent_in_window") return { status: "absent_in_window", ...delivery };
  if (check.status === "conflict") return { status: "conflict", ...delivery };
  return { status: "unknown", ...delivery };
}
