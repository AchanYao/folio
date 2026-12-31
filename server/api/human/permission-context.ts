import type { NormalizedAgent } from "@shared/dto/connection.js";
import {
  projectHumanPermissionRequest,
  type HumanPermissionContextDto,
  type HumanPermissionTargetDto,
  type PermissionContextBlockReason,
} from "@shared/permission-proxy.js";
import type { PaseoBridge } from "../../paseo/bridge.js";
import { resolveServerId } from "../../paseo/current-workspace.js";
import { buildPaseoAgentUrl } from "../../paseo/web-url.js";
import { ownerHashKey } from "../../site-passphrase.js";
import type { FolioStore } from "../../store/index.js";
import type { ConnectionRow } from "../../store/connections.js";

const OPEN_STAGE_RUN_STATUSES = new Set(["starting", "running", "awaiting_delivery", "waiting_human"]);

export type PermissionContextDeps = {
  store: FolioStore;
  bridge: PaseoBridge;
  demo: boolean;
  paseoWebBaseUrl: string;
};

function readStoredObservationAgent(store: FolioStore, connectionId: string, agentId: string): NormalizedAgent | null {
  const row = store.connections.getObservation(connectionId, agentId);
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.payload_json) as NormalizedAgent;
    return parsed && typeof parsed === "object" && Array.isArray(parsed.pendingPermissions) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Builds human-only in-app permission context for a task (stage run or unstaged dispatch).
 * Never exposed to Agent REST, MCP, or read-only share routes.
 */
export function buildTaskPermissionContext(
  deps: PermissionContextDeps,
  taskId: string,
): HumanPermissionContextDto | null {
  const task = deps.store.tasks.getTask(taskId);
  if (!task || task.status === "closed" || task.workflow_state === "closed" || task.status === "done" || task.workflow_state === "completed") {
    return null;
  }

  let connection: ConnectionRow | null = null;
  let agentId: string | null = null;
  let endpointGeneration = 0;
  let target: HumanPermissionTargetDto | null = null;
  let driverUnsupported = false;

  if (deps.store.workflow.taskHasStages(task.id)) {
    const run = task.current_run_id ? deps.store.runs.getStageRun(task.current_run_id) : null;
    if (!run || !OPEN_STAGE_RUN_STATUSES.has(run.status)) return null;
    if (run.paseo_unreachable_at && (run.status === "starting" || run.status === "running")) return null;
    if (run.driver_type !== "paseo") {
      if (task.workflow_state !== "blocked") return null;
      driverUnsupported = true;
    } else {
      connection = run.connection_id ? deps.store.connections.getConnection(run.connection_id) : null;
      agentId = run.paseo_agent_id;
      endpointGeneration = run.paseo_endpoint_generation ?? connection?.endpoint_generation ?? 0;
      if (connection && agentId && run.paseo_endpoint_generation != null) {
        target = {
          bindingKind: "stage_run",
          bindingId: run.id,
          connectionId: connection.id,
          endpointGeneration: run.paseo_endpoint_generation,
          agentId,
        };
      }
      const observedCheck = connection && agentId
        ? deps.bridge.observeBoundAgent(connection.id, agentId, endpointGeneration)
        : null;
      const storedCheck = !observedCheck?.liveAgent && connection && agentId
        ? readStoredObservationAgent(deps.store, connection.id, agentId)
        : null;
      const checkAgent = observedCheck?.liveAgent ?? storedCheck;
      const hasObservedPermissions = (checkAgent?.pendingPermissions.length ?? 0) > 0;
      if (task.workflow_state !== "blocked" && !hasObservedPermissions) return null;
    }
  } else {
    const latest = deps.store.tasks.listDispatches(task.id)[0];
    if (!latest || latest.state !== "permission") return null;
    connection = deps.store.connections.getConnection(latest.connection_id);
    agentId = latest.agent_id;
    endpointGeneration = connection?.endpoint_generation ?? 0;
    if (connection && connection.driver_type === "paseo") {
      target = {
        bindingKind: "dispatch",
        bindingId: latest.id,
        connectionId: connection.id,
        endpointGeneration: connection.endpoint_generation,
        agentId,
      };
    } else {
      driverUnsupported = true;
    }
  }

  const observed = !driverUnsupported && connection && agentId
    ? deps.bridge.observeBoundAgent(connection.id, agentId, endpointGeneration)
    : null;
  const isLiveSnapshot = Boolean(
    observed
    && observed.connection === "connected"
    && observed.snapshotReady
    && observed.endpointMatched
    && observed.liveAgent,
  );
  const displayAgent = observed?.liveAgent
    ?? (!driverUnsupported && connection && agentId ? readStoredObservationAgent(deps.store, connection.id, agentId) : null);
  const requests = (displayAgent?.pendingPermissions ?? []).map((item) =>
    projectHumanPermissionRequest(item, displayAgent?.provider),
  );
  const paseoUrl = connection && agentId
    ? buildPaseoAgentUrl({
        webBaseUrl: deps.paseoWebBaseUrl,
        serverId: resolveServerId(connection),
        agentId,
      })
    : null;

  let blockReason: PermissionContextBlockReason | null = null;
  if (deps.demo) {
    blockReason = "demo_mode";
  } else if (!deps.store.settings.getSetting(ownerHashKey)) {
    blockReason = "passphrase_required";
  } else if (driverUnsupported || !connection || connection.driver_type !== "paseo") {
    blockReason = "unsupported_driver";
  } else if (connection.allow_human_permission_proxy !== 1) {
    blockReason = "host_disabled";
  } else if (!deps.bridge.isLive(connection.id)) {
    blockReason = "host_offline";
  } else if (!isLiveSnapshot) {
    blockReason = "snapshot_stale";
  }

  return {
    target,
    hostName: connection?.name ?? null,
    paseoUrl,
    canRespond: blockReason === null && target !== null && requests.length > 0,
    blockReason,
    requests,
  };
}
