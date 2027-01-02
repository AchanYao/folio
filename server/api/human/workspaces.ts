import type { Hono } from "hono";
import { isDefaultChatCwdAlias } from "@shared/default-project.js";
import type { ConversationalPromptOutcomeDto, ManagedTaskSummaryDto, WorkspaceAgentItemDto, WorkspaceDetailResponseDto } from "@shared/dto/workspace-controls.js";
import {
  assertNoClientSystemPrompt,
  parseWorkspaceIntakeMode,
  resolveConversationalDispatchPrompt,
  resolveFallbackAgentProvider,
} from "../../domain/conversational-dispatch.js";
import { buildConnectionManagedIndex, canonicalDirKey, findBoundTaskForAgent, findManagedOwnerForAgent, findManagedOwnerForWorkspace } from "../../domain/workspace-guard.js";
import { httpError } from "../../errors.js";
import { optionalText, text } from "../../http/validate.js";
import {
  archiveHostWorkspaceSafely,
  captureDaemonControl,
  createHostWorkspace,
  inspectHostWorkspaceRecovery,
  listHostWorkspaces,
  listRecentWorkspacesAcrossHosts,
  parseProviderAndModel,
  presentWorkspaceEntry,
  queryHostDirectories,
  redactHostControlFeatures,
  renameHostWorkspace,
  restoreHostWorkspace,
  undoHostWorkspaceArchive,
} from "../../paseo/workspace-ops.js";
import { resolveServerId } from "../../paseo/current-workspace.js";
import { buildPaseoAgentUrl, buildPaseoWorkspaceUrl } from "../../paseo/web-url.js";
import { requirePaseoConnection } from "./connection-guards.js";
import { parseBooleanQuery, readStrictBody, requireHuman, type AppEnv, type FolioAppOptions } from "./context.js";

type WorkspaceApiOptions = Pick<FolioAppOptions, "store" | "bridge" | "engine" | "paseoWebBaseUrl">;

function parsePositiveInt(raw: string | undefined, fallback: number, min: number, max: number, label: string): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^\d+$/.test(raw.trim())) throw httpError(400, "bad_field", "field.wrong_type", { label });
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw httpError(400, "bad_field", "field.wrong_type", { label });
  }
  return parsed;
}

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

function mergeManagedTasks(
  index: ReturnType<typeof buildConnectionManagedIndex>,
  workspaceId: string,
  rootPath: string | null,
): ManagedTaskSummaryDto[] {
  const out: ManagedTaskSummaryDto[] = [];
  const seen = new Set<string>();
  const add = (items: ManagedTaskSummaryDto[] | undefined) => {
    for (const item of items ?? []) {
      if (seen.has(item.taskId)) continue;
      seen.add(item.taskId);
      out.push(item);
    }
  };
  add(index.byWorkspaceId.get(workspaceId));
  const rootKey = canonicalDirKey(rootPath);
  if (rootKey) add(index.byNormalizedCwd.get(rootKey));
  return out;
}

export function mountHumanWorkspacesApi(app: Hono<AppEnv>, opts: WorkspaceApiOptions): void {
  app.get("/api/workspaces/recent", async (c) => {
    requireHuman(c, opts.store);
    c.header("Cache-Control", "no-store");
    const limit = parsePositiveInt(c.req.query("limit"), 4, 1, 20, "limit");
    const paseoConns = opts.store.connections
      .listConnections()
      .filter((conn) => conn.driver_type === "paseo")
      .map((conn) => ({ id: conn.id, name: conn.name, endpointGeneration: conn.endpoint_generation }));
    const indices = new Map(
      paseoConns.map((conn) => [
        `${conn.id}:${conn.endpointGeneration}`,
        buildConnectionManagedIndex(opts.store, conn.id, conn.endpointGeneration),
      ]),
    );
    const result = await listRecentWorkspacesAcrossHosts({
      bridge: opts.bridge,
      connections: paseoConns,
      limit,
      managedTasksForWorkspace: (connectionId, endpointGeneration, workspaceId, rootPath) => {
        const idx = indices.get(`${connectionId}:${endpointGeneration}`);
        return idx ? mergeManagedTasks(idx, workspaceId, rootPath) : [];
      },
    });
    return c.json(result, 200);
  });

  app.get("/api/connections/:id/workspaces", async (c) => {
    requireHuman(c, opts.store);
    c.header("Cache-Control", "no-store");
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const query = c.req.query("query")?.trim() || undefined;
    const limit = parsePositiveInt(c.req.query("limit"), 40, 1, 100, "limit");
    const includeBackground = parseBooleanQuery(c.req.query("includeBackground"), "includeBackground");
    const index = buildConnectionManagedIndex(opts.store, conn.id, conn.endpoint_generation);
    const result = await listHostWorkspaces({
      bridge: opts.bridge,
      connectionId: conn.id,
      connectionName: conn.name,
      endpointGeneration: conn.endpoint_generation,
      query,
      limit,
      includeBackground,
      managedTasksForWorkspace: (workspaceId, rootPath) => mergeManagedTasks(index, workspaceId, rootPath),
    });
    return c.json({
      connectionId: conn.id,
      connectionName: conn.name,
      ...result,
    }, 200);
  });

  app.get("/api/connections/:id/workspaces/:workspaceId", async (c) => {
    requireHuman(c, opts.store);
    c.header("Cache-Control", "no-store");
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const workspaceId = text(c.req.param("workspaceId"), "工作区", 1, 200);
    const session = captureDaemonControl(opts.bridge, conn.id, conn.endpoint_generation);
    const entry = await session.access.findWorkspace(workspaceId);
    if (!entry) throw httpError(404, "not_found", "workspace.not_found");

    // Include archived agents in workspace detail so users can view & restore archived sessions (AC2)
    const liveAgents = opts.bridge.cachedAgents(conn.id);
    let allAgents = liveAgents;
    try {
      const archived = await opts.bridge.listArchivedAgents(conn.id, conn.endpoint_generation);
      const merged = new Map(liveAgents.map((agent) => [agent.id, agent]));
      for (const agent of archived) {
        if (!merged.has(agent.id)) merged.set(agent.id, agent);
      }
      allAgents = [...merged.values()];
    } catch {
      /* Older hosts without archived directory filter fall back to cached active agents. */
    }
    const serverId = resolveServerId(conn);
    const wsAgents: WorkspaceAgentItemDto[] = allAgents
      .filter((agent) => agent.workspaceId === workspaceId)
      .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
      .map((agent) => ({
        ...agent,
        paseoUrl: buildPaseoAgentUrl({ webBaseUrl: opts.paseoWebBaseUrl, serverId, agentId: agent.id }),
        managedTask: findManagedOwnerForAgent(opts.store, conn.id, conn.endpoint_generation, agent.id, agent.labels),
        boundTask: findBoundTaskForAgent(opts.store, conn.id, conn.endpoint_generation, agent.id),
      }));

    const rootPath = entry.workspaceDirectory ?? entry.projectRootPath ?? null;
    const managedTaskOwner = findManagedOwnerForWorkspace(
      opts.store,
      conn.id,
      conn.endpoint_generation,
      workspaceId,
      rootPath,
      wsAgents,
    );
    const index = buildConnectionManagedIndex(opts.store, conn.id, conn.endpoint_generation);
    const workspace = {
      ...presentWorkspaceEntry({
        entry,
        connectionId: conn.id,
        connectionName: conn.name,
        agents: wsAgents,
        managedTasks: mergeManagedTasks(index, workspaceId, rootPath),
        redact: session.redact,
      }),
      paseoUrl: buildPaseoWorkspaceUrl({ webBaseUrl: opts.paseoWebBaseUrl, serverId, workspaceId: entry.id }),
    };
    const payload: WorkspaceDetailResponseDto = {
      connectionId: conn.id,
      connectionName: conn.name,
      endpointGeneration: conn.endpoint_generation,
      workspace,
      agents: wsAgents,
      managedTaskOwner,
      hostFeatures: redactHostControlFeatures(session.access.getServerInfoFeatures(), session.redact),
    };
    return c.json(payload, 200);
  });

  app.post("/api/connections/:id/workspaces", async (c) => {
    requireHuman(c, opts.store);
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const body = await readStrictBody(c);
    assertNoClientSystemPrompt(body);
    const intakeMode = parseWorkspaceIntakeMode(body.intakeMode);
    const clientRequestId = parseClientRequestId(body.clientRequestId);
    const rawMode = body.mode === undefined || body.mode === null || body.mode === "" ? "directory" : body.mode;
    if (rawMode !== "directory" && rawMode !== "worktree") {
      throw httpError(400, "bad_field", "field.wrong_type", { label: "mode" });
    }
    const mode = rawMode;
    const title = optionalText(body.title, "工作区标题", 180);
    const rawCwdInput = typeof body.cwd === "string" ? body.cwd.trim() : body.cwd;
    let cwd = mode === "worktree"
      ? text(body.cwd, "工作区目录", 1, 1000)
      : (optionalText(rawCwdInput, "工作区目录", 1000) ?? "");
    if (mode === "directory") {
      const hostCustomCwd = conn.default_chat_cwd.trim();
      if (!cwd && hostCustomCwd && !isDefaultChatCwdAlias(hostCustomCwd)) {
        cwd = hostCustomCwd;
      } else if (!cwd || isDefaultChatCwdAlias(cwd)) {
        const live = captureDaemonControl(opts.bridge, conn.id, conn.endpoint_generation);
        const ensured = await opts.bridge.ensureDefaultTaskDirectory(conn.id);
        if (!live.isValid()) throw httpError(409, "not_live", "workspace.host_offline");
        if (!ensured) {
          throw httpError(409, "workspace_create_failed", "workspace.create_failed", undefined, {
            details: { reason: "Failed to initialize default directory ~/.folio/tasks on host." },
          });
        }
        cwd = ensured;
      }
    }
    const baseBranch = optionalText(body.baseBranch, "基础分支", 200);
    const branchName = optionalText(body.branchName, "分支名", 200);
    const projectId = optionalText(body.projectId, "项目 ID", 200);

    let agentInput:
      | {
          provider?: string;
          model?: string | null;
          modeId?: string | null;
          thinkingOptionId?: string | null;
          title?: string | null;
          initialPrompt?: string;
          systemPrompt?: string;
          uploadIds?: string[];
        }
      | undefined;
    let conversationalPrompt: ConversationalPromptOutcomeDto | undefined;
    if (body.agent !== undefined && body.agent !== null) {
      if (typeof body.agent !== "object" || Array.isArray(body.agent)) {
        throw httpError(400, "bad_field", "field.wrong_type", { label: "agent" });
      }
      const rawAgent = body.agent as Record<string, unknown>;
      assertNoClientSystemPrompt(body, rawAgent);
      let provider = optionalText(rawAgent.provider, "provider", 160);
      let model = Object.hasOwn(rawAgent, "model")
        ? (rawAgent.model === null ? null : optionalText(rawAgent.model, "model", 160) ?? null)
        : undefined;
      let modeId = Object.hasOwn(rawAgent, "modeId")
        ? (rawAgent.modeId === null ? null : optionalText(rawAgent.modeId, "modeId", 120) ?? null)
        : undefined;
      let thinkingOptionId = Object.hasOwn(rawAgent, "thinkingOptionId")
        ? (rawAgent.thinkingOptionId === null ? null : optionalText(rawAgent.thinkingOptionId, "thinkingOptionId", 120) ?? null)
        : undefined;
      const parsedInitial = parseProviderAndModel(provider, model);
      if (!parsedInitial.provider) {
        const fallback = resolveFallbackAgentProvider(
          opts.store.connections.getModelCatalog(conn.id),
          intakeMode === "conversational_dispatch",
        );
        if (!fallback) {
          throw httpError(400, "bad_field", "field.required", { label: "provider" });
        }
        provider = fallback.provider;
        if (model === undefined && fallback.model) model = fallback.model;
        if (modeId === undefined && fallback.modeId) modeId = fallback.modeId;
        if (thinkingOptionId === undefined && fallback.thinkingOptionId) thinkingOptionId = fallback.thinkingOptionId;
      }
      const effectiveProvider = parseProviderAndModel(provider, model).provider;
      const resolvedPrompt = resolveConversationalDispatchPrompt({
        store: opts.store,
        connection: conn,
        serverId: opts.bridge.liveServerId(conn.id)?.trim() || resolveServerId(conn) || null,
        intakeMode,
        effectiveProvider,
      });
      conversationalPrompt = resolvedPrompt.outcome;
      agentInput = {
        provider,
        ...(model !== undefined ? { model } : {}),
        ...(modeId !== undefined ? { modeId } : {}),
        ...(thinkingOptionId !== undefined ? { thinkingOptionId } : {}),
        ...(Object.hasOwn(rawAgent, "title") ? { title: rawAgent.title === null ? null : optionalText(rawAgent.title, "title", 180) ?? null } : {}),
        initialPrompt: optionalText(rawAgent.initialPrompt, "首条指令", 20_000),
        ...(resolvedPrompt.systemPrompt ? { systemPrompt: resolvedPrompt.systemPrompt } : {}),
        uploadIds: parseUploadIds(rawAgent.uploadIds),
      };
    }

    const result = await createHostWorkspace({
      bridge: opts.bridge,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      clientRequestId,
      source: mode === "worktree"
        ? { kind: "worktree", cwd, ...(baseBranch ? { baseBranch } : {}), ...(branchName ? { branchName } : {}) }
        : { kind: "directory", path: cwd, ...(projectId ? { projectId } : {}) },
      title,
      agent: agentInput,
      conversationalPrompt,
    });
    return c.json(result.body, result.status);
  });

  app.patch("/api/connections/:id/workspaces/:workspaceId", async (c) => {
    requireHuman(c, opts.store);
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const workspaceId = text(c.req.param("workspaceId"), "工作区", 1, 200);
    const body = await readStrictBody(c);
    const title = body.title === null ? null : text(body.title, "工作区标题", 1, 180);
    const result = await renameHostWorkspace({
      bridge: opts.bridge,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      workspaceId,
      title,
    });
    return c.json(result, 200);
  });

  app.post("/api/connections/:id/workspaces/:workspaceId/archive", async (c) => {
    requireHuman(c, opts.store);
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const workspaceId = text(c.req.param("workspaceId"), "工作区", 1, 200);
    const generation = conn.endpoint_generation;
    const result = await archiveHostWorkspaceSafely({
      bridge: opts.bridge,
      connectionId: conn.id,
      endpointGeneration: generation,
      workspaceId,
      findManagedOwner: (rootPath, liveWorkspaceAgents) =>
        findManagedOwnerForWorkspace(opts.store, conn.id, generation, workspaceId, rootPath, liveWorkspaceAgents),
      checkEndpointStillCurrent: () => opts.store.connections.getConnection(conn.id)?.endpoint_generation === generation,
      runUnderLocks: (agentIds, fn) => opts.engine.runUnderAgentLocks(conn.id, agentIds, fn),
    });
    return c.json(result.body, result.status);
  });

  app.post("/api/connections/:id/workspaces/:workspaceId/undo-archive", async (c) => {
    requireHuman(c, opts.store);
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const workspaceId = text(c.req.param("workspaceId"), "工作区", 1, 200);
    const result = await undoHostWorkspaceArchive({
      bridge: opts.bridge,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      workspaceId,
    });
    return c.json(result, 200);
  });

  app.get("/api/connections/:id/workspaces/:workspaceId/recovery", async (c) => {
    requireHuman(c, opts.store);
    c.header("Cache-Control", "no-store");
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const workspaceId = text(c.req.param("workspaceId"), "工作区", 1, 200);
    const result = await inspectHostWorkspaceRecovery({
      bridge: opts.bridge,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      workspaceId,
    });
    return c.json(result, 200);
  });

  app.post("/api/connections/:id/workspaces/:workspaceId/restore", async (c) => {
    requireHuman(c, opts.store);
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const workspaceId = text(c.req.param("workspaceId"), "工作区", 1, 200);
    const result = await restoreHostWorkspace({
      bridge: opts.bridge,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      workspaceId,
    });
    return c.json(result, 200);
  });

  app.get("/api/connections/:id/directories", async (c) => {
    requireHuman(c, opts.store);
    c.header("Cache-Control", "no-store");
    const conn = requirePaseoConnection(opts.store, c.req.param("id"));
    const query = (c.req.query("query") ?? "").slice(0, 500);
    const cwd = c.req.query("cwd")?.trim() || undefined;
    const workspaceId = c.req.query("workspaceId")?.trim() || undefined;
    const includeFiles = parseBooleanQuery(c.req.query("includeFiles"), "includeFiles");
    const includeDirectories = parseBooleanQuery(c.req.query("includeDirectories"), "includeDirectories");
    const limit = parsePositiveInt(c.req.query("limit"), 20, 1, 50, "limit");
    const result = await queryHostDirectories({
      bridge: opts.bridge,
      connectionId: conn.id,
      endpointGeneration: conn.endpoint_generation,
      query,
      cwd,
      workspaceId,
      includeFiles,
      includeDirectories,
      limit,
    });
    return c.json(result, 200);
  });
}
