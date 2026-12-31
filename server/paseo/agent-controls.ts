import type { NormalizedAgent } from "@shared/dto/connection.js";
import { freeChatMessageId, type ChatDelivery, type StageChatDeliveryStatusResponse } from "@shared/dto/stage-chat.js";
import type {
  AgentCommandsResponseDto,
  AgentQueueResponseDto,
  CreateFreeAgentResultDto,
  ForkAgentResultDto,
  FreeChatSendResponseDto,
  ManagedTaskSummaryDto,
  ProviderSwitchInputDto,
  RestoreAgentResultDto,
  RewindAgentResultDto,
  RewindModeDto,
  WorkspaceAgentItemDto,
} from "@shared/dto/workspace-controls.js";
import { commandFailureKind } from "../domain/ports/paseo-helpers.js";
import { HttpError, httpError } from "../errors.js";
import { resolveUploadReceipts } from "./agent-attachments.js";
import type { PaseoBridge } from "./bridge.js";
import { normalizeAgent } from "./normalize.js";
import { redactAgentSnapshot } from "./observation-sync.js";
import { captureDaemonControl, parseProviderAndModel } from "./workspace-ops.js";

export type ManagedAgentChecker = (
  agentId: string,
  labels?: Record<string, string> | null,
) => ManagedTaskSummaryDto | null;

function throwOwnedByTask(owner: ManagedTaskSummaryDto): never {
  throw httpError(
    409,
    "agent_owned_by_task",
    "agent_control.owned_by_task",
    { taskTitle: owner.taskTitle },
    { details: { taskId: owner.taskId, taskTitle: owner.taskTitle, runId: owner.runId ?? null } },
  );
}

export async function createFreeWorkspaceAgent(input: {
  bridge: PaseoBridge;
  connectionId: string;
  endpointGeneration: number;
  workspaceId: string;
  clientRequestId: string;
  provider: string;
  model?: string | null;
  modeId?: string | null;
  thinkingOptionId?: string | null;
  title?: string | null;
  initialPrompt?: string;
  uploadIds?: string[];
  managedOwnerOf: ManagedAgentChecker;
}): Promise<{ status: 200 | 202; body: CreateFreeAgentResultDto }> {
  const session = captureDaemonControl(input.bridge, input.connectionId, input.endpointGeneration);
  const ws = await session.access.findWorkspace(input.workspaceId);
  const cwd = (ws?.workspaceDirectory ?? ws?.projectRootPath ?? "").trim();
  if (!cwd) throw httpError(404, "not_found", "workspace.not_found");
  const idempotencyKey = `folio-agent-create:${input.clientRequestId}`;
  const attachments = input.uploadIds?.length
    ? resolveUploadReceipts(input.connectionId, input.endpointGeneration, input.uploadIds)
    : undefined;
  const parsed = parseProviderAndModel(input.provider, input.model);
  if (!parsed.provider) throw httpError(400, "bad_field", "field.required", { label: "provider" });
  if (!session.isValid()) throw httpError(409, "not_live", "workspace.host_offline");
  try {
    // A2.5 / INV-2: Never inject folio.task_id, connections.system_prompt, MCP, or tokens.
    const raw = await session.access.createAgent({
      provider: parsed.provider as never,
      cwd,
      workspaceId: input.workspaceId,
      ...(parsed.model ? { model: parsed.model } : {}),
      ...(input.modeId ? { modeId: input.modeId } : {}),
      ...(input.thinkingOptionId ? { thinkingOptionId: input.thinkingOptionId } : {}),
      ...(input.title ? { title: input.title } : {}),
      ...(input.initialPrompt?.trim() ? { initialPrompt: session.redact(input.initialPrompt.trim()) } : {}),
      ...(attachments?.length ? { attachments } : {}),
      idempotencyKey,
    });
    const normalized = redactAgentSnapshot(normalizeAgent(raw), input.bridge.knownSecrets());
    if (session.isValid()) input.bridge.acceptWorkflowObservation(input.connectionId, normalized);
    return {
      status: 200,
      body: {
        status: "created",
        agent: { ...normalized, managedTask: input.managedOwnerOf(normalized.id, normalized.labels) },
      },
    };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    return { status: 202, body: { status: "unknown", reason: "unconfirmed", idempotencyKey } };
  }
}

/**
 * A3 (INV-5): Pre-fetch before restore; if already active return 200 without calling refreshAgent.
 * Prefer unarchiveAgent when features.unarchiveAgent === true; else fallback to refreshAgent.
 * Always re-fetch after restore to verify archivedAt === null before returning 200.
 */
export async function restoreFreeAgent(input: {
  bridge: PaseoBridge;
  connectionId: string;
  endpointGeneration: number;
  agentId: string;
  managedOwnerOf: ManagedAgentChecker;
}): Promise<RestoreAgentResultDto> {
  const session = captureDaemonControl(input.bridge, input.connectionId, input.endpointGeneration);
  const before = await session.access.fetchAgent(input.agentId);
  if (!before?.agent) throw httpError(404, "agent_missing", "connection.agent_not_found");
  const beforeNormalized = redactAgentSnapshot(normalizeAgent(before.agent, before.project), input.bridge.knownSecrets());
  const owner = input.managedOwnerOf(input.agentId, beforeNormalized.labels);
  if (owner) throwOwnedByTask(owner);

  if (beforeNormalized.archivedAt === null) {
    if (session.isValid()) input.bridge.acceptWorkflowObservation(input.connectionId, beforeNormalized);
    return {
      ok: true,
      agentId: input.agentId,
      alreadyActive: true,
      usedLegacyRefresh: false,
      agent: { ...beforeNormalized, managedTask: null },
    };
  }

  const features = session.access.getServerInfoFeatures();
  const useNative = features.unarchiveAgent === true && typeof session.access.unarchiveAgent === "function";
  try {
    if (useNative) {
      await session.access.unarchiveAgent!(input.agentId);
    } else {
      await session.access.refreshAgent(input.agentId);
    }
  } catch {
    throw httpError(409, "agent_restore_unsupported", "agent_control.restore_unsupported");
  }

  const after = await session.access.fetchAgent(input.agentId);
  if (!after?.agent) throw httpError(409, "agent_restore_unsupported", "agent_control.restore_unsupported");
  const afterNormalized = redactAgentSnapshot(normalizeAgent(after.agent, after.project), input.bridge.knownSecrets());
  if (afterNormalized.archivedAt !== null) {
    throw httpError(409, "agent_restore_unsupported", "agent_control.restore_unsupported");
  }
  if (session.isValid()) input.bridge.acceptWorkflowObservation(input.connectionId, afterNormalized);
  return {
    ok: true,
    agentId: input.agentId,
    alreadyActive: false,
    usedLegacyRefresh: !useNative,
    agent: { ...afterNormalized, managedTask: null },
  };
}

export async function sendFreeAgentMessage(input: {
  bridge: PaseoBridge;
  connectionId: string;
  endpointGeneration: number;
  agentId: string;
  text: string;
  clientMessageId: string;
  activeTurnBehavior: "queue" | "steer";
  uploadIds?: string[];
  providerSwitch?: ProviderSwitchInputDto;
  managedOwnerOf: ManagedAgentChecker;
}): Promise<{ status: 200 | 202; body: FreeChatSendResponseDto }> {
  const session = captureDaemonControl(input.bridge, input.connectionId, input.endpointGeneration);
  const live = await session.access.fetchAgent(input.agentId);
  if (!live?.agent) throw httpError(404, "agent_missing", "connection.agent_not_found");
  const normalized = redactAgentSnapshot(normalizeAgent(live.agent, live.project), input.bridge.knownSecrets());
  const owner = input.managedOwnerOf(input.agentId, normalized.labels);
  if (owner) throwOwnedByTask(owner);
  if (normalized.archivedAt !== null) throw httpError(409, "agent_archived", "agent_control.archived");

  const attachments = input.uploadIds?.length
    ? resolveUploadReceipts(input.connectionId, input.endpointGeneration, input.uploadIds)
    : undefined;
  const messageId = freeChatMessageId(input.agentId, input.clientMessageId);
  const delivery: ChatDelivery = {
    connectionId: input.connectionId,
    endpointGeneration: input.endpointGeneration,
    agentId: input.agentId,
    messageId,
  };
  const redactedText = session.redact(input.text);

  if (input.providerSwitch) {
    // INV-6 / A5: providerSwitch strictly queue only
    if (input.activeTurnBehavior !== "queue") {
      throw httpError(400, "provider_switch_queue_only", "agent_control.provider_switch_queue_only");
    }
    const features = session.access.getServerInfoFeatures();
    if (!features.providerSwitching) {
      throw httpError(409, "provider_switch_unsupported", "agent_control.provider_switch_unsupported");
    }
    if (!features.nonAgentMessageQueue) {
      throw httpError(409, "stage_chat.queue_unsupported", "stage_chat.queue_unsupported");
    }
    const parsed = parseProviderAndModel(input.providerSwitch.provider, input.providerSwitch.model);
    if (!parsed.provider) throw httpError(400, "bad_field", "field.required", { label: "provider" });
    if (!session.isValid()) throw httpError(409, "not_live", "workspace.host_offline");
    try {
      const res = await session.access.switchAgentProvider(input.agentId, {
        provider: parsed.provider as never,
        ...(parsed.model !== undefined ? { model: parsed.model } : {}),
        ...(input.providerSwitch.modeId !== undefined ? { modeId: input.providerSwitch.modeId } : {}),
        ...(input.providerSwitch.thinkingOptionId !== undefined ? { thinkingOptionId: input.providerSwitch.thinkingOptionId } : {}),
        text: redactedText,
        messageId,
        ...(attachments?.length ? { attachments } : {}),
        activeTurnBehavior: "queue",
      });
      if (res.agent && session.isValid()) {
        input.bridge.acceptWorkflowObservation(input.connectionId, redactAgentSnapshot(normalizeAgent(res.agent), input.bridge.knownSecrets()));
      }
      return {
        status: 200,
        body: { status: "accepted", deliveryStatus: res.deliveryStatus === "queued" ? "queued" : "sent", ...delivery },
      };
    } catch (error) {
      const kind = commandFailureKind(error);
      if (kind === "not_sent") throw httpError(409, "not_live", "workspace.host_offline");
      if (kind === "rejected") {
        const reason = error instanceof Error ? session.redact(error.message) : undefined;
        throw httpError(409, "provider_switch_rejected", "agent_control.config_apply_failed", undefined, {
          ...(reason ? { details: { reason } } : {}),
        });
      }
      return { status: 202, body: { status: "unknown", reason: "unconfirmed", ...delivery } };
    }
  }

  // B6: Check nonAgentMessageQueue before queuing so unsupported hosts fail honestly with 409 instead of 202 unknown.
  if (input.activeTurnBehavior === "queue") {
    const features = session.access.getServerInfoFeatures();
    if (!features.nonAgentMessageQueue) {
      throw httpError(409, "stage_chat.queue_unsupported", "stage_chat.queue_unsupported");
    }
  }
  if (!session.isValid()) throw httpError(409, "not_live", "workspace.host_offline");
  try {
    // A5: Always pass explicit `queue` or `steer`, never omitted / never `interrupt`.
    const receipt = await session.access.sendMessage(input.agentId, redactedText, {
      messageId,
      activeTurnBehavior: input.activeTurnBehavior,
      ...(attachments?.length ? { attachments } : {}),
    });
    const deliveryStatus = receipt?.deliveryStatus === "queued"
      ? "queued"
      : input.activeTurnBehavior === "steer" ? "steered" : "sent";
    return { status: 200, body: { status: "accepted", deliveryStatus, ...delivery } };
  } catch (error) {
    const kind = commandFailureKind(error);
    if (kind === "not_sent") throw httpError(409, "not_live", "workspace.host_offline");
    if (kind === "rejected") {
      const reason = error instanceof Error ? session.redact(error.message) : undefined;
      throw httpError(409, "message_rejected", "stage_chat.agent_unavailable", undefined, {
        ...(reason ? { details: { reason } } : {}),
      });
    }
    return { status: 202, body: { status: "unknown", reason: "unconfirmed", ...delivery } };
  }
}

export async function inspectFreeMessageStatus(input: {
  bridge: PaseoBridge;
  connectionId: string;
  endpointGeneration: number;
  agentId: string;
  messageId: string;
}): Promise<StageChatDeliveryStatusResponse> {
  const delivery: ChatDelivery = {
    connectionId: input.connectionId,
    endpointGeneration: input.endpointGeneration,
    agentId: input.agentId,
    messageId: input.messageId,
  };
  const captured = input.bridge.captureChatSession(input.connectionId, input.endpointGeneration);
  if (!captured || !captured.isValid()) return { ...delivery, status: "offline" };
  try {
    const check = await captured.inspectMessageDelivery(input.agentId, { messageId: input.messageId });
    if (check.status === "confirmed") {
      return check.source === "queue"
        ? { ...delivery, status: "confirmed_queued", source: "queue" }
        : { ...delivery, status: "confirmed_timeline", source: "timeline" };
    }
    if (check.status === "not_found") return { ...delivery, status: "not_sent" };
    if (check.status === "absent_in_window") return { ...delivery, status: "absent_in_window" };
    if (check.status === "conflict") return { ...delivery, status: "conflict" };
    return { ...delivery, status: "unknown" };
  } catch {
    return { ...delivery, status: "unknown" };
  }
}

export async function cancelTargetAgent(input: {
  bridge: PaseoBridge;
  connectionId: string;
  endpointGeneration: number;
  agentId: string;
  managedOwnerOf?: ManagedAgentChecker;
}): Promise<{ ok: true; agentId: string }> {
  const session = captureDaemonControl(input.bridge, input.connectionId, input.endpointGeneration);
  if (input.managedOwnerOf) {
    const live = await session.access.fetchAgent(input.agentId);
    if (!live?.agent) throw httpError(404, "agent_missing", "connection.agent_not_found");
    const owner = input.managedOwnerOf(input.agentId, live.agent.labels);
    if (owner) throwOwnedByTask(owner);
  }
  if (!session.isValid()) throw httpError(409, "not_live", "workspace.host_offline");
  try {
    await session.access.cancelAgent(input.agentId);
    return { ok: true, agentId: input.agentId };
  } catch {
    throw httpError(502, "cancel_failed", "agent_control.cancel_failed");
  }
}

export async function listTargetAgentQueue(input: {
  bridge: PaseoBridge;
  connectionId: string;
  endpointGeneration: number;
  agentId: string;
}): Promise<AgentQueueResponseDto> {
  const session = captureDaemonControl(input.bridge, input.connectionId, input.endpointGeneration);
  const features = session.access.getServerInfoFeatures();
  if (!features.nonAgentMessageQueue) return { held: false, items: [] };
  try {
    const result = await session.access.listAgentQueue(input.agentId);
    return {
      held: Boolean(result.held),
      items: (result.items ?? []).map((item) => ({
        id: item.id,
        seq: item.seq,
        enqueuedAt: item.enqueuedAt,
        text: session.redact(item.text),
        attachmentCount: Array.isArray(item.attachments) ? item.attachments.length : 0,
      })),
    };
  } catch {
    return { held: false, items: [] };
  }
}

export async function withdrawTargetQueueItem(input: {
  bridge: PaseoBridge;
  connectionId: string;
  endpointGeneration: number;
  agentId: string;
  messageId: string;
  managedOwnerOf?: ManagedAgentChecker;
}): Promise<{ ok: true; withdrawn: boolean; reason?: string }> {
  const session = captureDaemonControl(input.bridge, input.connectionId, input.endpointGeneration);
  if (input.managedOwnerOf) {
    const live = await session.access.fetchAgent(input.agentId);
    if (!live?.agent) throw httpError(404, "agent_missing", "connection.agent_not_found");
    const owner = input.managedOwnerOf(input.agentId, live.agent.labels);
    if (owner) throwOwnedByTask(owner);
  }
  if (!session.isValid()) throw httpError(409, "not_live", "workspace.host_offline");
  try {
    const res = await session.access.withdrawAgentQueueItem(input.agentId, input.messageId);
    return res.withdrawn ? { ok: true, withdrawn: true } : { ok: true, withdrawn: false, reason: res.reason };
  } catch {
    throw httpError(409, "queue_action_failed", "agent_control.queue_action_failed");
  }
}

export async function promoteTargetQueueItem(input: {
  bridge: PaseoBridge;
  connectionId: string;
  endpointGeneration: number;
  agentId: string;
  messageId: string;
  managedOwnerOf?: ManagedAgentChecker;
}): Promise<{ ok: true; promoted: boolean; reason?: string }> {
  const session = captureDaemonControl(input.bridge, input.connectionId, input.endpointGeneration);
  if (input.managedOwnerOf) {
    const live = await session.access.fetchAgent(input.agentId);
    if (!live?.agent) throw httpError(404, "agent_missing", "connection.agent_not_found");
    const owner = input.managedOwnerOf(input.agentId, live.agent.labels);
    if (owner) throwOwnedByTask(owner);
  }
  if (!session.isValid()) throw httpError(409, "not_live", "workspace.host_offline");
  try {
    const res = await session.access.promoteAgentQueueItem(input.agentId, input.messageId, "steer");
    return res.promoted ? { ok: true, promoted: true } : { ok: true, promoted: false, reason: res.reason };
  } catch {
    throw httpError(409, "queue_action_failed", "agent_control.queue_action_failed");
  }
}

export async function applyFreeAgentConfig(input: {
  bridge: PaseoBridge;
  connectionId: string;
  endpointGeneration: number;
  agentId: string;
  provider?: string;
  modelId?: string | null;
  modeId?: string | null;
  thinkingOptionId?: string | null;
  managedOwnerOf: ManagedAgentChecker;
}): Promise<{ ok: true; agent: WorkspaceAgentItemDto | null }> {
  const session = captureDaemonControl(input.bridge, input.connectionId, input.endpointGeneration);
  const live = await session.access.fetchAgent(input.agentId);
  if (!live?.agent) throw httpError(404, "agent_missing", "connection.agent_not_found");
  const current = redactAgentSnapshot(normalizeAgent(live.agent, live.project), input.bridge.knownSecrets());
  const owner = input.managedOwnerOf(input.agentId, current.labels);
  if (owner) throwOwnedByTask(owner);
  if (current.archivedAt !== null) throw httpError(409, "agent_archived", "agent_control.archived");

  const requestedProvider = input.provider?.trim();
  const requestedBaseProvider = requestedProvider ? parseProviderAndModel(requestedProvider).provider : undefined;
  if (requestedBaseProvider && requestedBaseProvider !== current.provider) {
    throw httpError(400, "cross_provider_requires_message", "agent_control.cross_provider_requires_message");
  }

  const features = session.access.getServerInfoFeatures();
  const configPatch: { modelId?: string | null; modeId?: string; thinkingOptionId?: string | null } = {};
  if (input.modelId !== undefined) configPatch.modelId = input.modelId;
  if (typeof input.modeId === "string" && input.modeId.trim()) configPatch.modeId = input.modeId.trim();
  if (input.thinkingOptionId !== undefined) configPatch.thinkingOptionId = input.thinkingOptionId;

  if (!session.isValid()) throw httpError(409, "not_live", "workspace.host_offline");
  const expectedProvider = current.provider as never;
  try {
    if (features.agentConfigApply) {
      await session.access.applyAgentConfig(input.agentId, configPatch, { expectedProvider });
    } else {
      if (configPatch.modelId !== undefined) {
        await session.access.setAgentModel(input.agentId, configPatch.modelId, { expectedProvider });
      }
      if (configPatch.modeId !== undefined) {
        await session.access.setAgentMode(input.agentId, configPatch.modeId, { expectedProvider });
      }
      if (configPatch.thinkingOptionId !== undefined) {
        await session.access.setAgentThinkingOption(input.agentId, configPatch.thinkingOptionId, { expectedProvider });
      }
    }
  } catch {
    throw httpError(502, "config_apply_failed", "agent_control.config_apply_failed");
  }

  const after = await session.access.fetchAgent(input.agentId).catch(() => null);
  const updated: NormalizedAgent | null = after?.agent
    ? redactAgentSnapshot(normalizeAgent(after.agent, after.project), input.bridge.knownSecrets())
    : null;
  if (updated && session.isValid()) input.bridge.acceptWorkflowObservation(input.connectionId, updated);
  return { ok: true, agent: updated ? { ...updated, managedTask: null } : null };
}

export async function listTargetAgentCommands(input: {
  bridge: PaseoBridge;
  connectionId: string;
  endpointGeneration: number;
  agentId: string;
}): Promise<AgentCommandsResponseDto> {
  const session = captureDaemonControl(input.bridge, input.connectionId, input.endpointGeneration);
  try {
    const payload = await session.access.listCommands(input.agentId);
    return {
      commands: (payload.commands ?? []).map((cmd) => ({
        name: cmd.name,
        description: session.redact(cmd.description ?? ""),
        argumentHint: session.redact(cmd.argumentHint ?? ""),
        kind: cmd.kind === "skill" ? "skill" : "command",
      })),
      error: payload.error ? session.redact(payload.error) : null,
    };
  } catch {
    return { commands: [], error: null };
  }
}

export async function forkTargetAgent(input: {
  bridge: PaseoBridge;
  connectionId: string;
  endpointGeneration: number;
  sourceAgentId: string;
  clientRequestId: string;
  boundaryMessageId?: string;
  boundaryCursor?: { epoch: string; seq: number };
  title?: string;
}): Promise<{ status: 200 | 202; body: ForkAgentResultDto }> {
  const session = captureDaemonControl(input.bridge, input.connectionId, input.endpointGeneration);
  const features = session.access.getServerInfoFeatures();
  if (!features.agentForkContext) {
    throw httpError(409, "fork_unsupported", "agent_control.fork_unsupported");
  }
  const source = await session.access.fetchAgent(input.sourceAgentId);
  if (!source?.agent) throw httpError(404, "agent_missing", "connection.agent_not_found");
  const sourceNormalized = redactAgentSnapshot(normalizeAgent(source.agent, source.project), input.bridge.knownSecrets());
  if (!session.isValid()) throw httpError(409, "not_live", "workspace.host_offline");
  let forkPayload;
  try {
    forkPayload = await session.access.buildAgentForkContext(input.sourceAgentId, {
      ...(input.boundaryMessageId ? { boundaryMessageId: input.boundaryMessageId } : {}),
      ...(input.boundaryCursor ? { boundaryCursor: input.boundaryCursor } : {}),
    });
  } catch (error) {
    const kind = commandFailureKind(error);
    if (kind === "not_sent") throw httpError(409, "not_live", "workspace.host_offline");
    if (kind === "unknown") throw httpError(503, "fork_failed", "agent_control.fork_failed");
    const reason = error instanceof Error ? session.redact(error.message) : undefined;
    throw httpError(409, "fork_failed", "agent_control.fork_failed", undefined, {
      ...(reason ? { details: { reason } } : {}),
    });
  }
  if (forkPayload.error || !forkPayload.attachment) {
    throw httpError(409, "fork_failed", "agent_control.fork_failed", undefined, {
      details: forkPayload.error ? { reason: session.redact(forkPayload.error) } : undefined,
    });
  }
  const idempotencyKey = `folio-fork:${input.clientRequestId}`;
  if (!session.isValid()) throw httpError(409, "not_live", "workspace.host_offline");
  try {
    // A2.2 + A2.5: Fork creates a brand-new FREE agent in the same workspace, zero folio.task_id / systemPrompt / MCP.
    const created = await session.access.createAgent({
      provider: sourceNormalized.provider as never,
      cwd: sourceNormalized.cwd,
      ...(sourceNormalized.workspaceId ? { workspaceId: sourceNormalized.workspaceId } : {}),
      ...(sourceNormalized.model ? { model: sourceNormalized.model } : {}),
      ...(sourceNormalized.modeId ? { modeId: sourceNormalized.modeId } : {}),
      ...(sourceNormalized.thinkingOptionId ? { thinkingOptionId: sourceNormalized.thinkingOptionId } : {}),
      title: input.title?.trim() || `${sourceNormalized.title || sourceNormalized.id} (fork)`,
      attachments: [forkPayload.attachment],
      idempotencyKey,
    });
    const normalized = redactAgentSnapshot(normalizeAgent(created), input.bridge.knownSecrets());
    if (session.isValid()) input.bridge.acceptWorkflowObservation(input.connectionId, normalized);
    return {
      status: 200,
      body: {
        status: "created",
        connectionId: input.connectionId,
        workspaceId: normalized.workspaceId,
        agent: { ...normalized, managedTask: null },
      },
    };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    return { status: 202, body: { status: "unknown", reason: "unconfirmed", idempotencyKey } };
  }
}

/**
 * INV-6: Rewind safety gate — non-archived, non-running/initializing, non-empty messageId,
 * live capabilities declare corresponding supportsRewind*, and files/both requires confirmFiles: true.
 */
export async function rewindTargetAgent(input: {
  bridge: PaseoBridge;
  connectionId: string;
  endpointGeneration: number;
  agentId: string;
  messageId: string;
  mode: RewindModeDto;
  confirmFiles?: boolean;
  managedOwnerOf?: ManagedAgentChecker;
}): Promise<RewindAgentResultDto> {
  const messageId = input.messageId.trim();
  if (!messageId) {
    throw httpError(400, "bad_field", "field.required", { label: "messageId" });
  }
  if ((input.mode === "files" || input.mode === "both") && input.confirmFiles !== true) {
    throw httpError(400, "rewind_confirm_required", "agent_control.rewind_confirm_required");
  }
  const session = captureDaemonControl(input.bridge, input.connectionId, input.endpointGeneration);
  const live = await session.access.fetchAgent(input.agentId);
  if (!live?.agent) throw httpError(404, "agent_missing", "connection.agent_not_found");
  const agent = redactAgentSnapshot(normalizeAgent(live.agent, live.project), input.bridge.knownSecrets());
  if (input.managedOwnerOf) {
    const owner = input.managedOwnerOf(input.agentId, agent.labels);
    if (owner) throwOwnedByTask(owner);
  }
  if (agent.archivedAt !== null) throw httpError(409, "agent_archived", "agent_control.archived");
  if (agent.status === "running" || agent.status === "initializing") {
    throw httpError(409, "rewind_busy", "agent_control.rewind_busy");
  }
  const caps = agent.capabilities;
  const supported = input.mode === "conversation"
    ? caps?.supportsRewindConversation === true
    : input.mode === "files"
      ? caps?.supportsRewindFiles === true
      : caps?.supportsRewindBoth === true;
  if (!supported) {
    throw httpError(409, "rewind_unsupported", "agent_control.rewind_unsupported");
  }
  if (!session.isValid()) throw httpError(409, "not_live", "workspace.host_offline");
  let res;
  try {
    res = await session.access.rewindAgent(input.agentId, messageId, input.mode);
  } catch (error) {
    const kind = commandFailureKind(error);
    if (kind === "not_sent") throw httpError(409, "not_live", "workspace.host_offline");
    if (kind === "unknown") throw httpError(503, "rewind_failed", "agent_control.rewind_failed");
    const reason = error instanceof Error ? session.redact(error.message) : undefined;
    throw httpError(409, "rewind_failed", "agent_control.rewind_failed", undefined, {
      ...(reason ? { details: { reason } } : {}),
    });
  }
  if (!res.ok) {
    throw httpError(409, "rewind_failed", "agent_control.rewind_failed", undefined, {
      details: res.error ? { reason: session.redact(res.error) } : undefined,
    });
  }
  const features = session.access.getServerInfoFeatures();
  return { ok: true, appliesLive: features.timelineRewindOperations };
}
