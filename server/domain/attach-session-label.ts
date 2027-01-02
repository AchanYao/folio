import { newId } from "../crypto.js";
import { HttpError, httpError } from "../errors.js";
import { redactSensitiveText } from "../redact.js";
import type { FolioStore } from "../store/index.js";
import { aliasEndpointsForAttach } from "./attach-session-workspace.js";

const LABEL_SYNC_TIMEOUT_MS = 5_000;

export type AttachLabelSyncResult =
  | { synced: true }
  | { synced: false; error: string };

export type SessionLabelSyncContext = {
  store: FolioStore;
  stamp(): string;
  liveServerId?(connectionId: string): string | null;
  updateAgentLabels?(connectionId: string, agentId: string, labels: Record<string, string>, expectedEndpointGeneration: number): Promise<void>;
  knownSecrets?(): string[];
  labelSyncTimeoutMs?: number;
};

export async function syncAttachedSessionLabel(
  ctx: SessionLabelSyncContext,
  taskId: string,
  connectionId: string,
  endpointGeneration: number,
  agentId: string,
): Promise<AttachLabelSyncResult> {
  if (!ctx.updateAgentLabels) return { synced: true };
  const current = ctx.store.connections.getConnection(connectionId);
  if (!current || current.endpoint_generation !== endpointGeneration) {
    return recordLabelSyncFailure(ctx, taskId, "Host endpoint changed before session label sync.");
  }
  const timeoutMs = Math.max(10, ctx.labelSyncTimeoutMs ?? LABEL_SYNC_TIMEOUT_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = ctx.updateAgentLabels(connectionId, agentId, { "folio.task_id": taskId }, endpointGeneration);
  void work.catch(() => undefined);
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("Session label sync timed out.")), timeoutMs);
    timer.unref?.();
  });
  try {
    await Promise.race([work, deadline]);
    return { synced: true };
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
    const raw = code === "not_live"
      ? "Paseo connection is not ready to update session labels."
      : error instanceof Error ? error.message : "Session label sync failed.";
    return recordLabelSyncFailure(ctx, taskId, raw);
  } finally {
    clearTimeout(timer);
  }
}

export function recordLabelSyncFailure(ctx: SessionLabelSyncContext, taskId: string, rawError: string): AttachLabelSyncResult {
  const safe = redactSensitiveText(rawError, ctx.knownSecrets?.() ?? [])
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "[redacted-url]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240) || "Session label sync failed.";
  try {
    if (ctx.store.isOpen() && ctx.store.tasks.getTask(taskId)) {
      ctx.store.collaboration.insertActivity({
        id: newId("act"),
        task_id: taskId,
        actor_type: "system",
        actor_name: "Folio",
        kind: "session_label_sync_failed",
        body: `未能为已关联会话补打 folio.task_id 标签（不影响核心关联）：${safe}`,
        created_at: ctx.stamp(),
      });
    }
  } catch {
    // Label sync is strictly best-effort and must never fail the core attach.
  }
  return { synced: false, error: safe };
}

export function findBoundTaskIdForAgent(
  store: FolioStore,
  agentId: string,
  endpoints: ReadonlyArray<{ connectionId: string; endpointGeneration: number | null }>,
  excludeTaskId: string | null = null,
): string | null {
  return store.sessionDispatchOps.findBoundTaskIdForAgent(agentId, endpoints, excludeTaskId);
}

export function assertSessionUnbound(
  ctx: Pick<SessionLabelSyncContext, "store" | "liveServerId">,
  taskId: string | null,
  connectionId: string,
  endpointGeneration: number,
  serverId: string | null,
  agentId: string,
  options?: { includeBoundTaskId?: boolean },
): void {
  const connection = ctx.store.connections.getConnection(connectionId);
  const endpoints = connection
    ? aliasEndpointsForAttach(ctx.store, connection, serverId, ctx.liveServerId)
    : [{ connectionId, endpointGeneration, verifiedHost: false }];
  for (const endpoint of endpoints) {
    const open = ctx.store.runs
      .openStageBindings(endpoint.connectionId, endpoint.endpointGeneration)
      .find((binding) => binding.agentId === agentId);
    if (open) {
      throw sessionBoundError(options?.includeBoundTaskId ? open.taskId : undefined);
    }
  }
  const normalizedEndpoints = endpoints.map((endpoint) => ({
    connectionId: endpoint.connectionId,
    endpointGeneration: endpoint.verifiedHost ? null : endpoint.endpointGeneration,
  }));
  if (ctx.store.runs.agentBoundToOtherTask({
    taskId,
    agentId,
    endpoints: normalizedEndpoints,
  })) {
    const boundTaskId = options?.includeBoundTaskId
      ? findBoundTaskIdForAgent(ctx.store, agentId, normalizedEndpoints, taskId) ?? undefined
      : undefined;
    throw sessionBoundError(boundTaskId);
  }
}

function sessionBoundError(taskId?: string): HttpError {
  return httpError(
    409,
    "session_already_bound",
    "session.already_bound",
    undefined,
    taskId ? { details: { taskId } } : undefined,
  );
}
