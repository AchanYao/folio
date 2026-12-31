import type { Hono } from "hono";
import { COMMENT_BODY_MAX } from "@shared/comment-semantics.js";
import type { ProviderSwitchInputDto, RewindModeDto } from "@shared/dto/workspace-controls.js";
import {
  admitStageChatRun,
  httpErrorForAdmissionFailure,
  inspectAdmittedAgent,
  normalizeStageChatClientMessageId,
  recheckStageChatTarget,
} from "../../domain/stage-chat-admission.js";
import { findManagedOwnerForAgent } from "../../domain/workspace-guard.js";
import { httpError } from "../../errors.js";
import { optionalText, text } from "../../http/validate.js";
import { uploadAgentAttachment } from "../../paseo/agent-attachments.js";
import {
  applyFreeAgentConfig,
  cancelTargetAgent,
  createFreeWorkspaceAgent,
  forkTargetAgent,
  inspectFreeMessageStatus,
  listTargetAgentCommands,
  listTargetAgentQueue,
  promoteTargetQueueItem,
  restoreFreeAgent,
  rewindTargetAgent,
  sendFreeAgentMessage,
  withdrawTargetQueueItem,
} from "../../paseo/agent-controls.js";
import {
  listTargetAgentSubagents,
  openFreeAgentStream,
  readFreeAgentTimeline,
  readTargetSubagentTimeline,
} from "../../paseo/agent-subagents.js";
import { captureDaemonControl } from "../../paseo/workspace-ops.js";
import { requirePaseoConnection } from "./connection-guards.js";
import { booleanOrUndefined, readStrictBody, requireHuman, requireTask, type AppEnv, type FolioAppOptions } from "./context.js";
import { parseTimelineCursor, parseTimelineDirection, parseTimelineLimit, sseFrameStream } from "./sse-frame-stream.js";

type AgentControlsApiOptions = Pick<FolioAppOptions, "store" | "bridge" | "engine">;

function parseUploadIds(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw httpError(400, "bad_field", "field.wrong_type", { label: "uploadIds" });
  return value.map((item) => text(item, "uploadId", 1, 120));
}

function parseClientRequestId(value: unknown): string {
  const id = text(value, "clientRequestId", 1, 120);
  if (!/^[a-zA-Z0-9._:-]+$/.test(id)) throw httpError(400, "bad_field", "field.wrong_type", { label: "clientRequestId" });
  return id;
}

function parseTurnBehavior(value: unknown): "queue" | "steer" {
  if (value === undefined || value === null || value === "" || value === "queue") return "queue";
  if (value === "steer") return "steer";
  throw httpError(400, "bad_field", "field.wrong_type", { label: "activeTurnBehavior" });
}

function parseRewindMode(value: unknown): RewindModeDto {
  if (value === "conversation" || value === "files" || value === "both") return value;
  throw httpError(400, "bad_field", "field.wrong_type", { label: "mode" });
}

function parseProviderSwitch(value: unknown): ProviderSwitchInputDto | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "providerSwitch" });
  }
  const rec = value as Record<string, unknown>;
  const provider = text(rec.provider, "provider", 1, 160);
  return {
    provider,
    ...(Object.hasOwn(rec, "model") ? { model: rec.model === null ? null : optionalText(rec.model, "model", 160) ?? null } : {}),
    ...(Object.hasOwn(rec, "modeId") ? { modeId: rec.modeId === null ? null : optionalText(rec.modeId, "modeId", 120) ?? null } : {}),
    ...(Object.hasOwn(rec, "thinkingOptionId")
      ? { thinkingOptionId: rec.thinkingOptionId === null ? null : optionalText(rec.thinkingOptionId, "thinkingOptionId", 120) ?? null }
      : {}),
  };
}

function parseBoundaryCursor(value: unknown): { epoch: string; seq: number } | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "boundaryCursor" });
  }
  const rec = value as Record<string, unknown>;
  const epoch = text(rec.epoch, "epoch", 1, 200);
  if (typeof rec.seq !== "number" || !Number.isSafeInteger(rec.seq) || rec.seq < 0) {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "seq" });
  }
  return { epoch, seq: rec.seq };
}

/**
 * A2.3: Resolve an admitted task run target with full admission + inspect + recheck pipeline.
 * `allowPendingPermissions` is enabled ONLY for `cancel` (stopping is not approving permissions).
 */
async function admitTaskRunControlTarget(
  opts: AgentControlsApiOptions,
  taskId: string,
  runId: string,
  options?: { allowPendingPermissions?: boolean; skipInspect?: boolean; requireQueue?: boolean },
) {
  const task = requireTask(opts.store, taskId);
  const requireQueue = options?.requireQueue ?? false;
  const admitted = admitStageChatRun(opts, task, runId, { requireQueue });
  if (!admitted.ok) throw httpErrorForAdmissionFailure(admitted.reason);
  const { target, binding, chatSession } = admitted.value;
  if (!options?.skipInspect) {
    const inspected = await inspectAdmittedAgent(opts, task.id, target, chatSession, {
      allowPendingPermissions: options?.allowPendingPermissions,
    });
    const rechecked = recheckStageChatTarget(opts, task.id, target, chatSession, { requireQueue });
    if (!rechecked.ok) throw httpErrorForAdmissionFailure(rechecked.reason);
    if (!inspected.ok) throw inspected.httpStatus;
  }
  return { task, target, binding };
}

export function mountHumanAgentControlsApi(app: Hono<AppEnv>, opts: AgentControlsApiOptions): void {
  const managedOwnerChecker = (connectionId: string, generation: number) =>
    (agentId: string, labels?: Record<string, string> | null) =>
      findManagedOwnerForAgent(opts.store, connectionId, generation, agentId, labels);

  // --- Free-workspace Agent routes (A2 write-fenced) ---

  app.post("/api/connections/:id/workspaces/:workspaceId/agents", async (c) => {
    requireHuman(c, opts.store);
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const workspaceId = text(c.req.param("workspaceId"), "工作区", 1, 200);
    const body = await readStrictBody(c);
    const clientRequestId = parseClientRequestId(body.clientRequestId);
    const provider = text(body.provider, "provider", 1, 160);
    const result = await createFreeWorkspaceAgent({
      bridge: opts.bridge,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      workspaceId,
      clientRequestId,
      provider,
      ...(Object.hasOwn(body, "model") ? { model: body.model === null ? null : optionalText(body.model, "model", 160) ?? null } : {}),
      ...(Object.hasOwn(body, "modeId") ? { modeId: body.modeId === null ? null : optionalText(body.modeId, "modeId", 120) ?? null } : {}),
      ...(Object.hasOwn(body, "thinkingOptionId")
        ? { thinkingOptionId: body.thinkingOptionId === null ? null : optionalText(body.thinkingOptionId, "thinkingOptionId", 120) ?? null }
        : {}),
      ...(Object.hasOwn(body, "title") ? { title: body.title === null ? null : optionalText(body.title, "title", 180) ?? null } : {}),
      initialPrompt: optionalText(body.initialPrompt, "首条指令", COMMENT_BODY_MAX),
      uploadIds: parseUploadIds(body.uploadIds),
      managedOwnerOf: managedOwnerChecker(conn.id, conn.endpoint_generation),
    });
    return c.json(result.body, result.status);
  });

  app.post("/api/connections/:id/agents/:agentId/restore", async (c) => {
    requireHuman(c, opts.store);
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const agentId = text(c.req.param("agentId"), "Agent", 1, 200);
    const result = await restoreFreeAgent({
      bridge: opts.bridge,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      agentId,
      managedOwnerOf: managedOwnerChecker(conn.id, conn.endpoint_generation),
    });
    return c.json(result, 200);
  });

  app.get("/api/connections/:id/agents/:agentId/timeline", async (c) => {
    requireHuman(c, opts.store);
    c.header("Cache-Control", "no-store");
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const agentId = text(c.req.param("agentId"), "Agent", 1, 200);
    const direction = parseTimelineDirection(c.req.query("direction"));
    const limit = parseTimelineLimit(c.req.query("limit"));
    const cursor = parseTimelineCursor(c.req.query("epoch"), c.req.query("seq"), "epoch", "seq");
    if (direction !== "tail" && !cursor) throw httpError(400, "bad_field", "field.required", { label: "cursor" });
    const result = await readFreeAgentTimeline({
      bridge: opts.bridge,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      agentId,
      direction,
      limit,
      cursor,
      managedOwnerOf: managedOwnerChecker(conn.id, conn.endpoint_generation),
    });
    return c.json(result, 200);
  });

  app.get("/api/connections/:id/agents/:agentId/stream", (c) => {
    requireHuman(c, opts.store);
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const agentId = text(c.req.param("agentId"), "Agent", 1, 200);
    const after = parseTimelineCursor(c.req.query("afterEpoch"), c.req.query("afterSeq"), "afterEpoch", "afterSeq");
    const generation = conn.endpoint_generation;
    return sseFrameStream(opts.store, c.req.raw.signal, (signal) =>
      openFreeAgentStream({
        bridge: opts.bridge,
        connectionId: conn.id,
        endpointGeneration: generation,
        agentId,
        after,
        signal,
        isConnectionCurrent: () => opts.store.db.open && opts.store.connections.getConnection(conn.id)?.endpoint_generation === generation,
      }),
    );
  });

  app.post("/api/connections/:id/agents/:agentId/messages", async (c) => {
    requireHuman(c, opts.store);
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const agentId = text(c.req.param("agentId"), "Agent", 1, 200);
    const body = await readStrictBody(c);
    const messageText = text(body.text, "消息", 1, COMMENT_BODY_MAX);
    const clientMessageId = normalizeStageChatClientMessageId(body.clientMessageId);
    const activeTurnBehavior = parseTurnBehavior(body.activeTurnBehavior);
    const uploadIds = parseUploadIds(body.uploadIds);
    const providerSwitch = parseProviderSwitch(body.providerSwitch);
    const result = await sendFreeAgentMessage({
      bridge: opts.bridge,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      agentId,
      text: messageText,
      clientMessageId,
      activeTurnBehavior,
      uploadIds,
      providerSwitch,
      managedOwnerOf: managedOwnerChecker(conn.id, conn.endpoint_generation),
    });
    return c.json(result.body, result.status);
  });

  app.get("/api/connections/:id/agents/:agentId/messages/:messageId/status", async (c) => {
    requireHuman(c, opts.store);
    c.header("Cache-Control", "no-store");
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const agentId = text(c.req.param("agentId"), "Agent", 1, 200);
    const messageId = text(c.req.param("messageId"), "消息 ID", 1, 240);
    const result = await inspectFreeMessageStatus({
      bridge: opts.bridge,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      agentId,
      messageId,
    });
    return c.json(result, 200);
  });

  app.post("/api/connections/:id/agents/:agentId/cancel", async (c) => {
    requireHuman(c, opts.store);
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const agentId = text(c.req.param("agentId"), "Agent", 1, 200);
    const result = await cancelTargetAgent({
      bridge: opts.bridge,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      agentId,
      managedOwnerOf: managedOwnerChecker(conn.id, conn.endpoint_generation),
    });
    return c.json(result, 200);
  });

  app.get("/api/connections/:id/agents/:agentId/queue", async (c) => {
    requireHuman(c, opts.store);
    c.header("Cache-Control", "no-store");
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const agentId = text(c.req.param("agentId"), "Agent", 1, 200);
    return c.json(await listTargetAgentQueue({
      bridge: opts.bridge,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      agentId,
    }), 200);
  });

  app.delete("/api/connections/:id/agents/:agentId/queue/:messageId", async (c) => {
    requireHuman(c, opts.store);
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const agentId = text(c.req.param("agentId"), "Agent", 1, 200);
    const messageId = text(c.req.param("messageId"), "消息 ID", 1, 240);
    return c.json(await withdrawTargetQueueItem({
      bridge: opts.bridge,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      agentId,
      messageId,
      managedOwnerOf: managedOwnerChecker(conn.id, conn.endpoint_generation),
    }), 200);
  });

  app.post("/api/connections/:id/agents/:agentId/queue/:messageId/promote", async (c) => {
    requireHuman(c, opts.store);
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const agentId = text(c.req.param("agentId"), "Agent", 1, 200);
    const messageId = text(c.req.param("messageId"), "消息 ID", 1, 240);
    return c.json(await promoteTargetQueueItem({
      bridge: opts.bridge,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      agentId,
      messageId,
      managedOwnerOf: managedOwnerChecker(conn.id, conn.endpoint_generation),
    }), 200);
  });

  app.post("/api/connections/:id/agents/:agentId/config", async (c) => {
    requireHuman(c, opts.store);
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const agentId = text(c.req.param("agentId"), "Agent", 1, 200);
    const body = await readStrictBody(c);
    const result = await applyFreeAgentConfig({
      bridge: opts.bridge,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      agentId,
      provider: optionalText(body.provider, "provider", 160),
      ...(Object.hasOwn(body, "modelId") ? { modelId: body.modelId === null ? null : optionalText(body.modelId, "modelId", 160) ?? null } : {}),
      ...(Object.hasOwn(body, "modeId") ? { modeId: body.modeId === null ? null : optionalText(body.modeId, "modeId", 120) ?? null } : {}),
      ...(Object.hasOwn(body, "thinkingOptionId")
        ? { thinkingOptionId: body.thinkingOptionId === null ? null : optionalText(body.thinkingOptionId, "thinkingOptionId", 120) ?? null }
        : {}),
      managedOwnerOf: managedOwnerChecker(conn.id, conn.endpoint_generation),
    });
    return c.json(result, 200);
  });

  app.get("/api/connections/:id/agents/:agentId/commands", async (c) => {
    requireHuman(c, opts.store);
    c.header("Cache-Control", "no-store");
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const agentId = text(c.req.param("agentId"), "Agent", 1, 200);
    return c.json(await listTargetAgentCommands({
      bridge: opts.bridge,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      agentId,
    }), 200);
  });

  app.post("/api/connections/:id/uploads", async (c) => {
    requireHuman(c, opts.store);
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const session = captureDaemonControl(opts.bridge, conn.id, conn.endpoint_generation);
    const receipt = await uploadAgentAttachment({
      request: c.req.raw,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      access: session.access,
      isValid: session.isValid,
    });
    return c.json(receipt, 201);
  });

  app.post("/api/connections/:id/agents/:agentId/fork", async (c) => {
    requireHuman(c, opts.store);
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const agentId = text(c.req.param("agentId"), "Agent", 1, 200);
    const body = await readStrictBody(c);
    const result = await forkTargetAgent({
      bridge: opts.bridge,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      sourceAgentId: agentId,
      clientRequestId: parseClientRequestId(body.clientRequestId),
      boundaryMessageId: optionalText(body.boundaryMessageId, "boundaryMessageId", 240),
      boundaryCursor: parseBoundaryCursor(body.boundaryCursor),
      title: optionalText(body.title, "title", 180),
    });
    return c.json(result.body, result.status);
  });

  app.post("/api/connections/:id/agents/:agentId/rewind", async (c) => {
    requireHuman(c, opts.store);
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const agentId = text(c.req.param("agentId"), "Agent", 1, 200);
    const body = await readStrictBody(c);
    const result = await rewindTargetAgent({
      bridge: opts.bridge,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      agentId,
      messageId: text(body.messageId, "messageId", 1, 240),
      mode: parseRewindMode(body.mode),
      confirmFiles: booleanOrUndefined(body.confirmFiles, "confirmFiles"),
      managedOwnerOf: managedOwnerChecker(conn.id, conn.endpoint_generation),
    });
    return c.json(result, 200);
  });

  app.get("/api/connections/:id/agents/:agentId/subagents", async (c) => {
    requireHuman(c, opts.store);
    c.header("Cache-Control", "no-store");
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const agentId = text(c.req.param("agentId"), "Agent", 1, 200);
    return c.json(await listTargetAgentSubagents({
      bridge: opts.bridge,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      agentId,
    }), 200);
  });

  app.get("/api/connections/:id/agents/:agentId/subagents/:subagentId/timeline", async (c) => {
    requireHuman(c, opts.store);
    c.header("Cache-Control", "no-store");
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const agentId = text(c.req.param("agentId"), "Agent", 1, 200);
    const subagentId = text(c.req.param("subagentId"), "subagentId", 1, 200);
    const limit = parseTimelineLimit(c.req.query("limit"));
    return c.json(await readTargetSubagentTimeline({
      bridge: opts.bridge,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      parentAgentId: agentId,
      subagentId,
      limit,
    }), 200);
  });

  // --- Task run-scoped control routes (A2.3) ---

  app.post("/api/tasks/:id/runs/:runId/cancel", async (c) => {
    requireHuman(c, opts.store);
    const { binding } = await admitTaskRunControlTarget(
      opts,
      c.req.param("id"),
      text(c.req.param("runId"), "运行", 1, 120),
      { allowPendingPermissions: true },
    );
    return c.json(await cancelTargetAgent({
      bridge: opts.bridge,
      connectionId: binding.connectionId,
      endpointGeneration: binding.endpointGeneration,
      agentId: binding.agentId,
    }), 200);
  });

  app.get("/api/tasks/:id/runs/:runId/queue", async (c) => {
    requireHuman(c, opts.store);
    c.header("Cache-Control", "no-store");
    const { binding } = await admitTaskRunControlTarget(
      opts,
      c.req.param("id"),
      text(c.req.param("runId"), "运行", 1, 120),
      { skipInspect: true },
    );
    return c.json(await listTargetAgentQueue({
      bridge: opts.bridge,
      connectionId: binding.connectionId,
      endpointGeneration: binding.endpointGeneration,
      agentId: binding.agentId,
    }), 200);
  });

  app.delete("/api/tasks/:id/runs/:runId/queue/:messageId", async (c) => {
    requireHuman(c, opts.store);
    const { binding } = await admitTaskRunControlTarget(
      opts,
      c.req.param("id"),
      text(c.req.param("runId"), "运行", 1, 120),
    );
    const messageId = text(c.req.param("messageId"), "消息 ID", 1, 240);
    return c.json(await withdrawTargetQueueItem({
      bridge: opts.bridge,
      connectionId: binding.connectionId,
      endpointGeneration: binding.endpointGeneration,
      agentId: binding.agentId,
      messageId,
    }), 200);
  });

  app.post("/api/tasks/:id/runs/:runId/queue/:messageId/promote", async (c) => {
    requireHuman(c, opts.store);
    const runId = text(c.req.param("runId"), "运行", 1, 120);
    const messageId = text(c.req.param("messageId"), "消息 ID", 1, 240);
    const { binding } = await admitTaskRunControlTarget(opts, c.req.param("id"), runId, { requireQueue: true });
    return c.json(await promoteTargetQueueItem({
      bridge: opts.bridge,
      connectionId: binding.connectionId,
      endpointGeneration: binding.endpointGeneration,
      agentId: binding.agentId,
      messageId,
    }), 200);
  });

  app.post("/api/tasks/:id/runs/:runId/rewind", async (c) => {
    requireHuman(c, opts.store);
    const runId = text(c.req.param("runId"), "运行", 1, 120);
    const body = await readStrictBody(c);
    const messageId = text(body.messageId, "messageId", 1, 240);
    const mode = parseRewindMode(body.mode);
    const confirmFiles = booleanOrUndefined(body.confirmFiles, "confirmFiles");
    const { binding } = await admitTaskRunControlTarget(opts, c.req.param("id"), runId);
    const result = await rewindTargetAgent({
      bridge: opts.bridge,
      connectionId: binding.connectionId,
      endpointGeneration: binding.endpointGeneration,
      agentId: binding.agentId,
      messageId,
      mode,
      confirmFiles,
    });
    return c.json(result, 200);
  });

  app.post("/api/tasks/:id/runs/:runId/fork", async (c) => {
    requireHuman(c, opts.store);
    const runId = text(c.req.param("runId"), "运行", 1, 120);
    const body = await readStrictBody(c);
    const clientRequestId = parseClientRequestId(body.clientRequestId);
    const boundaryMessageId = optionalText(body.boundaryMessageId, "boundaryMessageId", 240);
    const boundaryCursor = parseBoundaryCursor(body.boundaryCursor);
    const title = optionalText(body.title, "title", 180);
    // B2.2: Always run inspectAdmittedAgent + recheckStageChatTarget (allowPendingPermissions so non-mutating fork stays available while label + generation are strictly verified).
    const { binding } = await admitTaskRunControlTarget(opts, c.req.param("id"), runId, { allowPendingPermissions: true });
    const result = await forkTargetAgent({
      bridge: opts.bridge,
      connectionId: binding.connectionId,
      endpointGeneration: binding.endpointGeneration,
      sourceAgentId: binding.agentId,
      clientRequestId,
      boundaryMessageId,
      boundaryCursor,
      title,
    });
    return c.json(result.body, result.status);
  });

  app.get("/api/tasks/:id/runs/:runId/commands", async (c) => {
    requireHuman(c, opts.store);
    c.header("Cache-Control", "no-store");
    const { binding } = await admitTaskRunControlTarget(
      opts,
      c.req.param("id"),
      text(c.req.param("runId"), "运行", 1, 120),
      { skipInspect: true },
    );
    return c.json(await listTargetAgentCommands({
      bridge: opts.bridge,
      connectionId: binding.connectionId,
      endpointGeneration: binding.endpointGeneration,
      agentId: binding.agentId,
    }), 200);
  });

  app.get("/api/tasks/:id/runs/:runId/subagents", async (c) => {
    requireHuman(c, opts.store);
    c.header("Cache-Control", "no-store");
    const { binding } = await admitTaskRunControlTarget(
      opts,
      c.req.param("id"),
      text(c.req.param("runId"), "运行", 1, 120),
      { skipInspect: true },
    );
    return c.json(await listTargetAgentSubagents({
      bridge: opts.bridge,
      connectionId: binding.connectionId,
      endpointGeneration: binding.endpointGeneration,
      agentId: binding.agentId,
    }), 200);
  });

  app.get("/api/tasks/:id/runs/:runId/subagents/:subagentId/timeline", async (c) => {
    requireHuman(c, opts.store);
    c.header("Cache-Control", "no-store");
    const { binding } = await admitTaskRunControlTarget(
      opts,
      c.req.param("id"),
      text(c.req.param("runId"), "运行", 1, 120),
      { skipInspect: true },
    );
    const subagentId = text(c.req.param("subagentId"), "subagentId", 1, 200);
    const limit = parseTimelineLimit(c.req.query("limit"));
    return c.json(await readTargetSubagentTimeline({
      bridge: opts.bridge,
      connectionId: binding.connectionId,
      endpointGeneration: binding.endpointGeneration,
      parentAgentId: binding.agentId,
      subagentId,
      limit,
    }), 200);
  });
}
