import type { NormalizedAgent } from "@shared/dto/connection.js";
import { isRunWorkTurnMessageId, parseStageChatMessageRunId } from "@shared/dto/stage-chat.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { WorkflowObservations } from "../workflow-observations.js";

export function needsParkedChatTurnProof(store: FolioStore, run: StageRunRow, agent: NormalizedAgent): boolean {
  if ((run.status !== "awaiting_delivery" && run.status !== "waiting_human") || agent.archivedAt || agent.status === "closed"
    || (agent.status === "idle" && agent.pendingPermissions.length === 0 && (agent.waitingOn ?? 0) === 0)) return false;
  if (store.collaboration.hasCommentTurnDispatch(run)) return true;
  // A reuse may have accepted an earlier run's queue before the current run acquired the agent.
  return !!run.connection_id && !!run.paseo_agent_id && store.runs.listStageRuns(run.task_id).some((other) =>
    other.id !== run.id && other.connection_id === run.connection_id && other.paseo_agent_id === run.paseo_agent_id
    && (other.paseo_endpoint_generation ?? 0) === (run.paseo_endpoint_generation ?? 0));
}

function classifyParkedTurn(
  store: FolioStore, run: StageRunRow, openerMessageId: string | null, humanMessageIds: readonly string[],
): "work" | "notice" | "unconfirmed" {
  // A projected work_turn for this run inside the same turn wins over an @ opener in that turn.
  if (humanMessageIds.some((id) => isRunWorkTurnMessageId(id, run.id))) return "work";
  if (!openerMessageId) return "unconfirmed";
  const owner = parseStageChatMessageRunId(openerMessageId);
  if (owner !== null && owner !== run.id) return "notice";
  return store.collaboration.hasCommentTurnDispatch(run, openerMessageId) ? "notice" : "work";
}

/** The opener alone cannot prove which human messages entered a coalesced turn. */
export async function verifyParkedChatTurn(
  store: FolioStore, observations: WorkflowObservations, run: StageRunRow, agent: NormalizedAgent,
  connectionId: string, isCurrent: () => boolean,
): Promise<"work" | "notice" | "unconfirmed"> {
  const endpoint = run.paseo_endpoint_generation ?? 0;
  const inspection = observations.parkedTurnHumanMessages(connectionId, agent, endpoint);
  if (inspection !== undefined) {
    const turn = await inspection;
    if (!isCurrent() || !turn.ok || !turn.value) return "unconfirmed";
    return classifyParkedTurn(store, run, turn.value.openerMessageId, turn.value.humanMessageIds);
  }
  // Legacy adapters that lack the bounded multi-page read keep the single-page opener proof.
  const proof = await observations.openingPrompt(connectionId, agent, endpoint);
  const opener = proof.ok ? proof.value?.messageId : null;
  if (!opener || !isCurrent()) return "unconfirmed";
  return classifyParkedTurn(store, run, opener, []);
}
