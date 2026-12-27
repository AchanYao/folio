import type { NormalizedAgent } from "@shared/dto/connection.js";
import type { ErrorKey } from "@shared/errors.js";
import { classifyExecution } from "@shared/liveness.js";
import { httpError } from "../errors.js";
import type { FolioStore } from "../store/index.js";
import type { ObservationAnswer, WorkflowPaseoPort } from "./ports/paseo.js";
import { commandFailureKind } from "./ports/paseo-helpers.js";
import type { WorkflowActor } from "./workflow/rules.js";

export type ArchiveUnmanagedAgentResult = {
  ok: true;
  connectionId: string;
  agentId: string;
  archivedAt: string;
  alreadyArchived: boolean;
};

/**
 * Archive one unmanaged Paseo session after verifying its live state.
 * Runs under the engine's per-agent attach lock; never touches workspaces or tasks.
 */
export async function performArchiveUnmanagedAgent(input: {
  store: FolioStore;
  bridge: Pick<WorkflowPaseoPort, "archiveAgent" | "markAgentArchived" | "acceptWorkflowObservation">;
  actor: WorkflowActor;
  connectionId: string;
  agentId: string;
  ready(connectionId: string): boolean;
  inspect(connectionId: string, agentId: string): Promise<ObservationAnswer<NormalizedAgent | null>>;
  onArchived?(connectionId: string, agentId: string, endpointGeneration: number): void;
}): Promise<ArchiveUnmanagedAgentResult> {
  const { store, bridge, actor, connectionId, agentId } = input;
  if (actor.kind !== "human") {
    throw httpError(403, "forbidden", "session.archive_human_only");
  }
  const connection = store.connections.getConnection(connectionId);
  if (!connection) throw httpError(404, "not_found", "connection.not_found");
  const endpointGeneration = connection.endpoint_generation;
  if (!input.ready(connectionId)) {
    throw httpError(409, "paseo_unreachable", "session.archive_host_offline");
  }
  const inspected = await input.inspect(connectionId, agentId);
  if (!inspected.ok) {
    throw httpError(409, "paseo_unreachable", "session.archive_unreachable");
  }
  const agent = inspected.value;
  if (!agent || agent.id !== agentId) {
    throw httpError(404, "agent_missing", "session.agent_missing");
  }
  const bound = () => store.runs.openStageBindings(connectionId, endpointGeneration).some((binding) => binding.agentId === agentId);
  const reject = (status: number, code: string, key: ErrorKey): never => {
    if (store.connections.getConnection(connectionId)?.endpoint_generation === endpointGeneration) {
      bridge.acceptWorkflowObservation(connectionId, agent);
    }
    throw httpError(status, code, key);
  };
  if (agent.labels?.["folio.task_id"]?.trim()) {
    reject(409, "session_owned_by_folio", "session.archive_owned_by_folio");
  }
  if (bound()) {
    reject(409, "session_already_bound", "session.already_bound");
  }
  if (agent.archivedAt !== null) {
    bridge.markAgentArchived(connectionId, agentId, agent.archivedAt, endpointGeneration);
    input.onArchived?.(connectionId, agentId, endpointGeneration);
    return { ok: true, connectionId, agentId, archivedAt: agent.archivedAt, alreadyArchived: true };
  }
  const execution = classifyExecution(agent);
  if (execution === "permission") {
    reject(409, "session_has_permissions", "session.archive_has_permissions");
  }
  if (execution !== "idle" && execution !== "finished_turn") {
    reject(409, "session_not_archivable", "session.archive_not_archivable");
  }
  if (store.connections.getConnection(connectionId)?.endpoint_generation !== endpointGeneration) {
    throw httpError(409, "paseo_unreachable", "session.endpoint_changed");
  }
  if (bound()) {
    reject(409, "session_already_bound", "session.already_bound");
  }
  let result: { archivedAt: string };
  try {
    result = await bridge.archiveAgent(connectionId, agentId, endpointGeneration);
  } catch (error) {
    throw commandFailureKind(error) === "rejected"
      ? httpError(502, "paseo_unavailable", "session.archive_failed")
      : httpError(409, "paseo_unreachable", "session.archive_unreachable");
  }
  const archivedAt = result?.archivedAt?.trim();
  if (!archivedAt) throw httpError(502, "paseo_error", "session.archive_failed");
  bridge.markAgentArchived(connectionId, agentId, archivedAt, endpointGeneration);
  input.onArchived?.(connectionId, agentId, endpointGeneration);
  return { ok: true, connectionId, agentId, archivedAt, alreadyArchived: false };
}
