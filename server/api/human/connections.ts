import type { Hono } from "hono";
import { SUGGESTED_DAEMON_URL } from "@shared/dto/common.js";
import type { AgentLinkedTaskDto, AgentViewDto, ConnectionDto, ConnectionFleetSummaryDto } from "@shared/dto/connection.js";
import { capabilitiesForDriver, isExecutionDriverType } from "@shared/dto/execution-driver.js";
import { buildFleetForest, flattenFleetForest, isCriticalFleetAttention } from "@shared/fleet-tree.js";
import { newId } from "../../crypto.js";
import { ExternalHttpError, HttpError, httpError } from "../../errors.js";
import { text } from "../../http/validate.js";
import { explainedErrorBody, LEGACY_LANGUAGE, type RequestLanguage } from "../../i18n.js";
import type { PaseoBridge } from "../../paseo/bridge.js";
import { notifyConnectionRetarget } from "../../paseo/live-timeline.js";
import { explainedToHttpError, readExplained } from "../../paseo/explain.js";
import { resolveServerId } from "../../paseo/current-workspace.js";
import { buildRelayPairingLink, relayPlace, resolveConnectionTarget, type ResolvedConnection } from "../../paseo/target.js";
import { buildPaseoAgentUrl } from "../../paseo/web-url.js";
import { readHostControlFeatures } from "../../paseo/workspace-ops.js";
import type { FolioStore } from "../../store/index.js";
import { reconcileInboxNotificationTasks } from "../../domain/inbox-reconcile.js";
import { handleConnectionDeletedInTx } from "../../domain/resource-pools/settings.js";
import { ownerHashKey } from "../../site-passphrase.js";
import { booleanOrUndefined, parseBooleanQuery, readBody, requireHuman, requireStrictHumanSession, type AppEnv, type FolioAppOptions } from "./context.js";
import { requireConnection, requirePaseoConnection } from "./connection-guards.js";

type ConnectionOptions = Pick<FolioAppOptions, "bridge" | "store" | "engine" | "paseoWebBaseUrl" | "secrets" | "webhookDrivers" | "demo"> & {
  onConnectionInvalidated?: (connectionId: string) => void;
};

function buildConnectionFleetSummary(agents: readonly AgentViewDto[]): ConnectionFleetSummaryDto {
  const forest = buildFleetForest(agents, { scope: "active" });
  const treeCount = forest.roots.filter((root) => root.children.length > 0).length;
  const hasCriticalAttention = forest.counts.attentionCount > 0
    && flattenFleetForest(forest.roots).some((node) => isCriticalFleetAttention(node.agent));
  return {
    total: agents.length,
    active: forest.counts.totalNodes,
    running: forest.counts.runningCount,
    attention: forest.counts.attentionCount,
    hasCriticalAttention,
    treeCount,
  };
}

function presentConnection(opts: { bridge: PaseoBridge; store: FolioStore; paseoWebBaseUrl: string }, id: string) {
  const connection = opts.bridge.viewOne(id);
  const row = opts.store.connections.getConnection(id);
  return {
    ...connection,
    allowHumanPermissionProxy: row?.allow_human_permission_proxy === 1,
    driverType: "paseo" as const,
    capabilities: capabilitiesForDriver("paseo"),
    agents: withStageBindings(opts.store, opts.paseoWebBaseUrl, id, connection.agents),
    fleetSummary: buildConnectionFleetSummary(connection.agents),
    ...(row ? { hostFeatures: readHostControlFeatures(opts.bridge, row.id, row.endpoint_generation) } : {}),
    modelCatalog: opts.store.connections.getModelCatalog(id),
  };
}

function withStageBindings(store: FolioStore, paseoWebBaseUrl: string, connectionId: string, agents: AgentViewDto[]): AgentViewDto[] {
  const row = store.connections.getConnection(connectionId);
  const generation = row?.endpoint_generation;
  const bindings = generation === undefined ? [] : store.runs.openStageBindings(connectionId, generation);
  const serverId = row ? resolveServerId(row) : null;
  const byAgent = new Map(bindings.map((binding) => [binding.agentId, {
    taskId: binding.taskId,
    taskTitle: binding.taskTitle,
    stageId: binding.stageId,
    stageName: binding.stageName,
    runId: binding.runId,
  }]));
  const assocByAgent = new Map<string, AgentLinkedTaskDto>();
  for (const assoc of store.tasks.listConnectionAssociations(connectionId)) {
    if (!assocByAgent.has(assoc.agentId)) {
      assocByAgent.set(assoc.agentId, { taskId: assoc.taskId, taskTitle: assoc.taskTitle, kind: "association" });
    }
  }
  return agents.map((agent) => {
    const activeStageBinding = byAgent.get(agent.id) ?? null;
    const linkedTask: AgentLinkedTaskDto | null = activeStageBinding
      ? {
          taskId: activeStageBinding.taskId,
          taskTitle: activeStageBinding.taskTitle,
          kind: "stage",
          stageId: activeStageBinding.stageId,
          stageName: activeStageBinding.stageName,
          runId: activeStageBinding.runId,
        }
      : assocByAgent.get(agent.id) ?? null;
    return {
      ...agent,
      paseoUrl: buildPaseoAgentUrl({ webBaseUrl: paseoWebBaseUrl, serverId, agentId: agent.id }),
      activeStageBinding,
      linkedTask,
    };
  });
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error) || typeof error.code !== "string") return undefined;
  return error.code;
}

const MAX_SYSTEM_PROMPT_LENGTH = 20_000;
const MAX_DEFAULT_CHAT_CWD_LENGTH = 2_000;

function optionalSystemPrompt(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (value === null) return "";
  return text(value, "系统提示词", 0, MAX_SYSTEM_PROMPT_LENGTH);
}

function optionalDefaultChatCwd(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (value === null) return "";
  if (typeof value !== "string") {
    throw httpError(400, "bad_field", "field.must_be_text", { label: "defaultChatCwd" });
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      throw httpError(400, "bad_field", "field.wrong_type", { label: "defaultChatCwd" });
    }
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_DEFAULT_CHAT_CWD_LENGTH) {
    throw httpError(400, "bad_field", "field.too_long", { label: "defaultChatCwd" });
  }
  return trimmed;
}

function optionalSecret(value: unknown): string | null {
  if (value == null || value === "") return null;
  return text(value, "密码", 1, 500);
}

function explicitPassword(body: Record<string, unknown>): string | null | undefined {
  if (!Object.hasOwn(body, "password")) return undefined;
  return optionalSecret(body.password);
}

function chosenPassword(
  body: Record<string, unknown>,
  target: Exclude<ResolvedConnection, { ok: false }>,
): string | null | undefined {
  const explicit = explicitPassword(body);
  const linkPassword = target.transport === "relay" ? target.password ?? null : null;
  if (typeof explicit === "string") return explicit;
  if (linkPassword) return linkPassword;
  if (explicit === null) return null;
  return undefined;
}

function listConnectionViews(
  opts: ConnectionOptions,
  request: RequestLanguage | undefined,
  options: { includeAgents: boolean; includeClosedAgents: boolean; includeModelCatalog: boolean },
) {
  // Snapshots ride the connection list so both pages share one read and never
  // hit the host until someone explicitly fetches. Liveness stays on the view.
  const hosts = new Map(opts.bridge.view().map((connection) => [connection.id, connection]));
  const rows = opts.store.connections.listConnections();
  const connections = rows.flatMap<ConnectionDto>((row) => {
    if (row.driver_type === "webhook") return [opts.webhookDrivers.view(row)];
    const connection = hosts.get(row.id);
    if (!connection) return [];
    const fleetSummary = buildConnectionFleetSummary(connection.agents);
    const agents = options.includeAgents
      ? withStageBindings(
          opts.store,
          opts.paseoWebBaseUrl,
          connection.id,
          options.includeClosedAgents ? connection.agents : connection.agents.filter((agent) => agent.status !== "closed"),
        )
      : [];
    return [{
      ...connection,
      allowHumanPermissionProxy: row.allow_human_permission_proxy === 1,
      driverType: "paseo",
      capabilities: capabilitiesForDriver("paseo"),
      agents,
      fleetSummary,
      hostFeatures: readHostControlFeatures(opts.bridge, row.id, row.endpoint_generation),
      modelCatalog: options.includeModelCatalog ? opts.store.connections.getModelCatalog(connection.id) : null,
    }];
  });
  if (!request?.explicit) return connections;
  const relayUrls = new Map(rows.filter((row) => row.transport === "relay").map((row) => [row.id, row.url]));
  return connections.map((connection) => {
    const relayUrl = relayUrls.get(connection.id);
    const localizedError = connection.lastError ? explainedErrorBody(connection.lastError, request) : null;
    return {
      ...connection,
      placeText: { "zh-CN": connection.place, en: relayUrl ? relayPlace(relayUrl, "en") : connection.place },
      lastError: localizedError,
      overviewText: {
        "zh-CN": localizedError?.translations?.["zh-CN"].message ?? localizedError?.message ?? connection.place,
        en: localizedError?.translations?.en.message ?? localizedError?.message ?? (relayUrl ? relayPlace(relayUrl, "en") : connection.place),
      },
    };
  });
}

export function mountHumanConnectionsApi(
  app: Hono<AppEnv>,
  opts: ConnectionOptions,
): void {
  app.get("/api/connections", (c) => {
    requireHuman(c, opts.store);
    const includeAgents = parseBooleanQuery(c.req.query("includeAgents"), "includeAgents") ?? true;
    const includeClosedAgents = parseBooleanQuery(c.req.query("includeClosedAgents"), "includeClosedAgents") ?? true;
    const includeModelCatalog = parseBooleanQuery(c.req.query("includeModelCatalog"), "includeModelCatalog") ?? true;
    const connections = listConnectionViews(opts, c.get("requestLanguage"), {
      includeAgents,
      includeClosedAgents,
      includeModelCatalog,
    });
    return c.json({ connections, suggestedUrl: SUGGESTED_DAEMON_URL });
  });

  app.put("/api/connections/order", async (c) => {
    requireHuman(c, opts.store);
    const body = await readBody(c);
    if (!Array.isArray(body.connectionIds)) {
      throw httpError(400, "bad_field", "connection.reorder_invalid");
    }
    opts.store.connections.reorderConnections(body.connectionIds as string[], new Date().toISOString());
    const connections = listConnectionViews(opts, c.get("requestLanguage"), {
      includeAgents: true,
      includeClosedAgents: true,
      includeModelCatalog: true,
    });
    return c.json({ connections });
  });

  app.post("/api/connections", async (c) => {
    requireHuman(c, opts.store);
    const body = await readBody(c);
    if (body.driverType !== undefined && !isExecutionDriverType(body.driverType)) {
      throw httpError(400, "bad_field", "connection.invalid_webhook_field", { field: "driverType" });
    }
    if (body.driverType === "webhook") {
      if (body.allowHumanPermissionProxy !== undefined || body.defaultChatCwd !== undefined) {
        throw httpError(400, "unsupported_driver_capability", "connection.unsupported_driver_capability");
      }
      c.header("Cache-Control", "no-store");
      return c.json(opts.webhookDrivers.write(body), 201);
    }
    const allowHumanPermissionProxy = booleanOrUndefined(body.allowHumanPermissionProxy, "allowHumanPermissionProxy");
    if (allowHumanPermissionProxy === true) {
      throw httpError(400, "bad_field", "permission.create_host_optin_forbidden");
    }
    const injectFolioMcp = booleanOrUndefined(body.injectFolioMcp, "injectFolioMcp");
    const systemPrompt = optionalSystemPrompt(body.systemPrompt);
    const defaultChatCwd = optionalDefaultChatCwd(body.defaultChatCwd);
    const target = resolveConnectionTarget(text(body.url, "端点", 1, 8000));
    if (!target.ok) throw httpError(400, "bad_url", target.errorKey, target.errorParams);
    const now = new Date().toISOString();
    const row = {
      id: newId("con"),
      name: text(body.name, "连接名", 1, 40),
      url: target.url,
      transport: target.transport,
      relay_security: target.transport === "relay" ? target.minimumSecurityMode : null,
      watch_enabled: 0,
      inject_folio_mcp: injectFolioMcp === false ? 0 : 1,
      system_prompt: systemPrompt ?? "",
      default_chat_cwd: defaultChatCwd ?? "",
      server_id: target.transport === "relay" ? target.serverId : null,
      endpoint_generation: 0,
      created_at: now,
      updated_at: now,
    };
    opts.store.connections.insertConnection(row);
    const password = chosenPassword(body, target);
    if (password) opts.secrets.set(row.id, password);
    if (target.transport === "relay") opts.secrets.setDaemonKey(row.id, target.daemonPublicKeyB64);
    return c.json({ connection: presentConnection(opts, row.id) }, 201);
  });

  app.patch("/api/connections/:id", async (c) => {
    const actor = requireHuman(c, opts.store);
    const id = c.req.param("id");
    const body = await readBody(c);
    const stored = requireConnection(opts.store, id);
    if (body.driverType !== undefined && body.driverType !== stored.driver_type) {
      throw httpError(400, "bad_field", "connection.invalid_webhook_field", { field: "driverType" });
    }
    if ((body.allowHumanPermissionProxy !== undefined || body.defaultChatCwd !== undefined) && stored.driver_type === "webhook") {
      throw httpError(400, "unsupported_driver_capability", "connection.unsupported_driver_capability");
    }
    if (stored.driver_type === "webhook") {
      c.header("Cache-Control", "no-store");
      const updated = opts.webhookDrivers.write(body, stored);
      await opts.engine.noteSchedulingChanged();
      return c.json(updated);
    }
    const allowHumanPermissionProxy = booleanOrUndefined(body.allowHumanPermissionProxy, "allowHumanPermissionProxy");
    if (allowHumanPermissionProxy !== undefined) {
      requireStrictHumanSession(c, opts.store);
      if (allowHumanPermissionProxy === true && (opts.demo || !opts.store.settings.getSetting(ownerHashKey))) {
        throw httpError(403, "permission_proxy_passphrase_required", "permission.passphrase_required");
      }
    }
    const injectFolioMcp = booleanOrUndefined(body.injectFolioMcp, "injectFolioMcp");
    const systemPrompt = optionalSystemPrompt(body.systemPrompt);
    const defaultChatCwd = optionalDefaultChatCwd(body.defaultChatCwd);
    const name = body.name === undefined ? undefined : text(body.name, "连接名", 1, 40);
    let target: Exclude<ResolvedConnection, { ok: false }> | null = null;
    if (body.url !== undefined) {
      const resolved = resolveConnectionTarget(text(body.url, "端点", 1, 8000));
      if (!resolved.ok) throw httpError(400, "bad_url", resolved.errorKey, resolved.errorParams);
      target = resolved;
    }
    const current = opts.store.connections.getConnection(id);
    if (!current) throw httpError(404, "not_found", "connection.not_found");
    const nextKey = target == null ? undefined : target.transport === "relay" ? target.daemonPublicKeyB64 : null;
    const previousKey = opts.secrets.getDaemonKey(id) ?? null;
    const keyChanged = nextKey !== undefined && nextKey !== previousKey;
    const urlChanged = target !== null && target.url !== current.url;
    const transportChanged = target !== null && target.transport !== (current.transport === "relay" ? "relay" : "direct");
    const resetServerId = urlChanged || transportChanged || keyChanged;
    if (resetServerId && allowHumanPermissionProxy === true) {
      throw httpError(400, "bad_field", "permission.retarget_optin_forbidden");
    }
    if (resetServerId) {
      await opts.bridge.unwatch(id);
      opts.store.connections.clearObservations(id);
    }
    let retargeted = false;
    let invalidateProxy = false;
    // Re-read at commit. Two overlapping retargets must not both add 1 to the same generation.
    opts.store.transaction(() => {
      const latest = opts.store.connections.getConnection(id);
      if (!latest) throw httpError(404, "not_found", "connection.not_found");
      const latestKey = opts.secrets.getDaemonKey(id) ?? null;
      const keyChangedNow = nextKey !== undefined && nextKey !== latestKey;
      const urlChangedNow = target !== null && target.url !== latest.url;
      const transportChangedNow = target !== null && target.transport !== (latest.transport === "relay" ? "relay" : "direct");
      const resetNow = urlChangedNow || transportChangedNow || keyChangedNow;
      if (resetNow && allowHumanPermissionProxy === true) {
        throw httpError(400, "bad_field", "permission.retarget_optin_forbidden");
      }
      if (!resetNow && allowHumanPermissionProxy === true && (opts.demo || !opts.store.settings.getSetting(ownerHashKey))) {
        throw httpError(403, "permission_proxy_passphrase_required", "permission.passphrase_required");
      }
      const patch: {
        name?: string;
        url?: string;
        transport?: string;
        relay_security?: string | null;
        inject_folio_mcp?: number;
        allow_human_permission_proxy?: number;
        system_prompt?: string;
        default_chat_cwd?: string;
        server_id?: string | null;
        endpoint_generation?: number;
        updated_at: string;
      } = { updated_at: new Date().toISOString() };
      if (name !== undefined) patch.name = name;
      if (target) {
        patch.url = target.url;
        patch.transport = target.transport;
        patch.relay_security = target.transport === "relay" ? target.minimumSecurityMode : null;
        if (resetNow) {
          patch.server_id = target.transport === "relay" ? target.serverId : null;
          patch.endpoint_generation = latest.endpoint_generation + 1;
          patch.allow_human_permission_proxy = 0;
          retargeted = true;
          invalidateProxy = true;
          opts.store.connections.clearModelCatalog(id);
        }
      }
      if (injectFolioMcp !== undefined) patch.inject_folio_mcp = injectFolioMcp ? 1 : 0;
      if (systemPrompt !== undefined) patch.system_prompt = systemPrompt;
      if (defaultChatCwd !== undefined) patch.default_chat_cwd = defaultChatCwd;
      if (!resetNow && allowHumanPermissionProxy !== undefined) {
        patch.allow_human_permission_proxy = allowHumanPermissionProxy ? 1 : 0;
      }
      opts.store.connections.updateConnection(id, patch);
      if (resetNow && latest.allow_human_permission_proxy === 1) {
        opts.store.audit.insert(
          "connection.permission_proxy_reset_on_retarget",
          { id: latest.id, name: patch.name ?? latest.name },
          { actorType: "human", actorName: actor.name, actorTokenId: null, entry: "human_rest" },
          { before: true, after: false, endpointGeneration: latest.endpoint_generation + 1 },
          patch.updated_at,
        );
      } else if (!resetNow && allowHumanPermissionProxy !== undefined) {
        const nextFlag = allowHumanPermissionProxy ? 1 : 0;
        if (nextFlag !== latest.allow_human_permission_proxy) {
          opts.store.audit.insert(
            "connection.permission_proxy_updated",
            { id: latest.id, name: patch.name ?? latest.name },
            { actorType: "human", actorName: actor.name, actorTokenId: null, entry: "human_rest" },
            { before: latest.allow_human_permission_proxy === 1, after: nextFlag === 1, endpointGeneration: latest.endpoint_generation },
            patch.updated_at,
          );
          if (nextFlag === 0) invalidateProxy = true;
        }
      }
      if (resetNow) {
        const affected = opts.store.outboundWebhooks.listOpenRunTaskIdsForConnection(id);
        if (affected.length > 0) reconcileInboxNotificationTasks(opts.store, affected, { now: patch.updated_at });
      }
    });
    if (retargeted) notifyConnectionRetarget(id);
    if (invalidateProxy) opts.onConnectionInvalidated?.(id);
    const password = target ? chosenPassword(body, target) : explicitPassword(body);
    if (password !== undefined) opts.secrets.set(id, password);
    if (nextKey !== undefined) opts.secrets.setDaemonKey(id, nextKey);
    if (resetServerId) {
      await opts.engine.drainWaitingSlots(undefined, { deferRemote: true }).catch((error: unknown) => {
        console.error("[folio] slot", error instanceof Error ? error.name : "error");
      });
    }
    return c.json({ connection: presentConnection(opts, id) });
  });

  app.delete("/api/connections/:id", async (c) => {
    requireHuman(c, opts.store);
    const id = c.req.param("id");
    const now = new Date().toISOString();
    const driverType = opts.store.transaction(() => {
      const current = requireConnection(opts.store, id);
      handleConnectionDeletedInTx(opts.store, current.id, now);
      opts.store.connections.deleteConnection(current.id);
      return current.driver_type;
    });
    notifyConnectionRetarget(id);
    opts.onConnectionInvalidated?.(id);
    opts.secrets.delete(id);
    if (driverType === "paseo") await opts.bridge.unwatch(id, false);
    else opts.webhookDrivers.collect();
    await opts.engine.noteSchedulingChanged();
    return c.json({ ok: true });
  });

  app.post("/api/connections/:id/test", async (c) => {
    requireHuman(c, opts.store);
    const row = requireConnection(opts.store, c.req.param("id"));
    const result = await opts.engine.driver(row.driver_type).testConnection(row.id);
    if (result.ok || "httpStatus" in result) return c.json(result);
    return c.json({ ok: false, error: explainedErrorBody(result.error, c.get("requestLanguage") ?? LEGACY_LANGUAGE) });
  });

  app.post("/api/connections/:id/watch", async (c) => {
    requireHuman(c, opts.store);
    requirePaseoConnection(opts.store, c.req.param("id"));
    try {
      await opts.bridge.watch(c.req.param("id"));
    } catch (error) {
      const explained = readExplained(error);
      if (explained) throw explainedToHttpError(502, explained);
      throw error;
    }
    return c.json({ connection: presentConnection(opts, c.req.param("id")) });
  });

  app.get("/api/connections/:id/agents/:agentId/activity", async (c) => {
    requireHuman(c, opts.store);
    c.header("Cache-Control", "no-store");
    const id = c.req.param("id");
    const agentId = c.req.param("agentId");
    requirePaseoConnection(opts.store, id);
    const rawLimit = c.req.query("limit")?.trim();
    const parsedLimit = rawLimit ? Number(rawLimit) : 8;
    const limit = Number.isFinite(parsedLimit) ? Math.min(20, Math.max(1, Math.floor(parsedLimit))) : 8;
    try {
      return c.json(await opts.bridge.readAgentActivityPreview(id, agentId, limit));
    } catch (error) {
      if (error instanceof HttpError) throw error;
      const code = errorCode(error);
      if (code === "not_live") throw httpError(409, "not_live", "connection.not_live");
      if (code === "not_found") throw httpError(404, "agent_missing", "connection.agent_not_found");
      throw httpError(502, "paseo_unavailable", "connection.activity_unavailable");
    }
  });

  app.post("/api/connections/:id/agents/:agentId/archive", async (c) => {
    const actor = requireHuman(c, opts.store);
    requirePaseoConnection(opts.store, c.req.param("id"));
    const result = await opts.engine.archiveUnmanagedAgent(c.req.param("id"), c.req.param("agentId"), actor);
    return c.json(result);
  });

  app.post("/api/connections/:id/unwatch", async (c) => {
    requireHuman(c, opts.store);
    requirePaseoConnection(opts.store, c.req.param("id"));
    await opts.bridge.unwatch(c.req.param("id"));
    return c.json({ connection: presentConnection(opts, c.req.param("id")) });
  });

  app.post("/api/connections/:id/pairing-link", (c) => {
    requireHuman(c, opts.store);
    c.header("Cache-Control", "no-store");
    const id = c.req.param("id");
    const row = requirePaseoConnection(opts.store, id);
    if (row.transport !== "relay") {
      throw httpError(409, "relay_only", "connection.pairing_link_relay_only");
    }
    const daemonPublicKeyB64 = opts.secrets.getDaemonKey(id);
    if (!daemonPublicKeyB64) {
      throw httpError(409, "relay_key_missing", "host.relay_key_missing");
    }
    const pairingLink = buildRelayPairingLink({
      webBaseUrl: opts.paseoWebBaseUrl,
      url: row.url,
      serverId: resolveServerId(row),
      daemonPublicKeyB64,
      minimumSecurityMode: row.relay_security,
    });
    if (!pairingLink) {
      throw httpError(409, "pairing_link_unavailable", "connection.pairing_link_unavailable");
    }
    return c.json({ pairingLink, hasPassword: opts.secrets.has(id) });
  });

  app.get("/api/connections/:id/branches", async (c) => {
    requireHuman(c, opts.store);
    const id = c.req.param("id");
    requirePaseoConnection(opts.store, id);
    const cwd = c.req.query("cwd") ?? "";
    if (!cwd.trim()) throw httpError(400, "bad_field", "connection.cwd_empty");
    if (!opts.bridge.isLive(id)) throw httpError(409, "not_live", "connection.not_live");
    let result;
    try {
      result = await opts.bridge.getBranchSuggestions(id, cwd);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (errorCode(error) === "not_live") throw httpError(409, "not_live", "connection.not_live");
      if (error instanceof Error && error.message) throw new ExternalHttpError(502, "paseo_unavailable", error.message);
      throw httpError(502, "paseo_unavailable", "connection.branches_unavailable");
    }
    if (result.error) throw new ExternalHttpError(502, "paseo_error", result.error);
    return c.json({
      branches: result.branches,
      ...(result.branchDetails !== undefined ? { branchDetails: result.branchDetails } : {}),
    });
  });

  app.get("/api/connections/:id/catalog", async (c) => {
    requireHuman(c, opts.store);
    const id = c.req.param("id");
    requirePaseoConnection(opts.store, id);
    try {
      return c.json(await opts.bridge.listCatalog(id));
    } catch (error) {
      const explained = readExplained(error);
      if (explained) throw explainedToHttpError(502, explained);
      throw httpError(502, "paseo_unavailable", "paseo.directory_unavailable");
    }
  });

  app.get("/api/connections/:id/catalog/fast", async (c) => {
    requireHuman(c, opts.store);
    const id = c.req.param("id");
    requirePaseoConnection(opts.store, id);
    const provider = c.req.query("provider")?.trim() ?? "";
    const slash = provider.indexOf("/");
    if (provider.length > 200 || slash <= 0 || !provider.slice(slash + 1).trim()) throw httpError(400, "bad_models", "patch.model_format");
    const modeId = c.req.query("modeId")?.trim() || null;
    const thinkingOptionId = c.req.query("thinkingOptionId")?.trim() || null;
    const cwd = c.req.query("cwd")?.trim() || undefined;
    if ([modeId, thinkingOptionId, cwd].some((value) => value && value.length > 2000)) throw httpError(400, "bad_models", "patch.candidate_malformed");
    const capability = await opts.bridge.candidateFastCapability(id, { provider, modeId, thinkingOptionId }, cwd).catch(() => "unavailable");
    return c.json({ fast: capability === "unavailable" ? null : capability !== "unsupported" });
  });
}