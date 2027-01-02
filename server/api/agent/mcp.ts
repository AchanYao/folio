import type { Hono } from "hono";
import { ADMIN_TOOLS, DISPATCH_TOOLS, SETUP_TOOLS, STAGE_TOOLS } from "@shared/agent-tools.js";
import { MAX_JSON_BYTES } from "@shared/dto/common.js";
import { renderError } from "@shared/errors.js";
import type { FolioActor, FolioVariables } from "../../actors.js";
import type { AdminOptions } from "./admin.js";
import { callTool } from "./mcp-handlers.js";
import { extractDispatchSourceHeaders } from "../../domain/dispatch-env.js";
import { extractStageContextHeaders } from "./stage-attribution.js";
import { resolveAgentToolTaskId } from "./stage-task-context.js";
import { adminDispatchAllowed, runDispatchAllowed } from "./dispatch-access.js";
import { assertMcpToolEntryAuthorized, canListMcpTool } from "./permissions.js";
import { toolHasTaskIdProp, toolSchema } from "./mcp-schemas.js";
import { SESSION_WATCH_TOOLS } from "@shared/dto/session-watches.js";
import { callSessionWatchTool, isSessionWatchTool, sessionWatchToolSchema } from "./mcp-session-watch-schemas.js";
import { ExternalHttpError, HttpError, httpError } from "../../errors.js";
import { AGENT_LANGUAGE, errorBody } from "../../i18n.js";
import { responseFinished } from "../../response-finished.js";
import { readBoundedBody } from "../../http-body.js";
import type { ConnectionSecrets } from "../../secrets.js";
import type { FolioStore } from "../../store/index.js";
import { readAppVersion } from "../../version.js";

const STAGE_SET: Record<string, true> = Object.fromEntries(STAGE_TOOLS.map((name) => [name, true]));
const ADMIN_SET: Record<string, true> = Object.fromEntries(ADMIN_TOOLS.map((name) => [name, true]));
const SETUP_SET: Record<string, true> = Object.fromEntries(SETUP_TOOLS.map((name) => [name, true]));
const DISPATCH_SET: Record<string, true> = Object.fromEntries(DISPATCH_TOOLS.map((name) => [name, true]));

function runSpawnListed(store: FolioStore, actor: FolioActor): boolean {
  if (actor.kind !== "run") return false;
  const run = store.runs.getStageRun(actor.stageRunId);
  const stage = run ? store.workflow.getTaskStage(run.task_stage_id) : null;
  return stage?.allow_agent_spawn_tasks === 1 && stage.task_id === actor.taskId;
}

function runRejectListed(store: FolioStore, actor: FolioActor): boolean {
  if (actor.kind !== "run") return false;
  const task = store.tasks.getTask(actor.taskId);
  const run = store.runs.getStageRun(actor.stageRunId);
  if (!task || !run || run.task_id !== task.id || task.current_run_id !== run.id) return false;
  const open = run.status === "starting" || run.status === "running" || run.status === "waiting_human" || run.status === "waiting_timer" || run.status === "awaiting_delivery";
  if (!open) return false;
  const stage = store.workflow.getTaskStage(run.task_stage_id);
  if (!stage) return false;
  return store.workflow.listTaskStages(task.id).some((item) => item.position < stage.position && item.allow_agent_dispatch !== 1);
}

function runEditTaskAllowed(store: FolioStore, actor: FolioActor): boolean {
  if (actor.kind !== "run") return false;
  const task = store.tasks.getTask(actor.taskId);
  const run = store.runs.getStageRun(actor.stageRunId);
  if (!task || !run || run.task_id !== task.id || task.current_run_id !== run.id) return false;
  const open = run.status === "starting" || run.status === "running" || run.status === "waiting_human" || run.status === "waiting_timer" || run.status === "awaiting_delivery";
  if (!open) return false;
  if (task.status === "done" || task.workflow_state === "completed") return false;
  const stage = store.workflow.getTaskStage(run.task_stage_id);
  return Boolean(stage && stage.task_id === task.id && stage.allow_agent_edit_task === 1);
}

function runFutureStagesAllowed(store: FolioStore, actor: FolioActor): boolean {
  if (actor.kind !== "run") return false;
  const task = store.tasks.getTask(actor.taskId);
  const run = store.runs.getStageRun(actor.stageRunId);
  if (!task || !run || run.task_id !== task.id || task.current_run_id !== run.id) return false;
  const open = run.status === "starting" || run.status === "running" || run.status === "waiting_human" || run.status === "waiting_timer" || run.status === "awaiting_delivery";
  if (!open) return false;
  const stage = store.workflow.getTaskStage(run.task_stage_id);
  return Boolean(stage && stage.task_id === task.id && stage.allow_agent_edit_future_stages === 1);
}

function runSetupProposalAllowed(store: FolioStore, actor: FolioActor): boolean {
  if (actor.kind !== "run") return false;
  const task = store.tasks.getTask(actor.taskId);
  const run = store.runs.getStageRun(actor.stageRunId);
  if (!task || !run || run.task_id !== task.id || task.current_run_id !== run.id) return false;
  const open = run.status === "starting" || run.status === "running" || run.status === "waiting_human" || run.status === "waiting_timer" || run.status === "awaiting_delivery";
  if (!open) return false;
  const stage = store.workflow.getTaskStage(run.task_stage_id);
  return Boolean(stage && stage.task_id === task.id && stage.allow_agent_submit_setup_proposal === 1);
}

export function mountAgentMcp<E extends { Variables: FolioVariables }>(
  app: Hono<E>,
  opts: AdminOptions & { secrets: ConnectionSecrets },
): void {
  app.post("/api/agent/v1/mcp", async (c) => {
    const actor = c.get("folioActor");
    let message: JsonRpcRequest;
    try {
      const raw = await readBoundedBody(c.req.raw, MAX_JSON_BYTES, httpError(413, "too_large", "body.json_too_large"));
      message = JSON.parse(raw.length === 0 ? "" : raw.toString("utf8")) as JsonRpcRequest;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: renderError("body.invalid_json", "en") } }, 400);
    }
    if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return c.json({ jsonrpc: "2.0", id: message?.id ?? null, error: { code: -32600, message: renderError("agent.mcp_invalid_jsonrpc", "en") } }, 400);
    }
    if (message.id === undefined) return c.body(null, 202);
    const id = message.id ?? null;
    try {
      if (message.method === "initialize") {
        const params = asRecord(message.params);
        const requested = params?.protocolVersion;
        const protocolVersion = requested === "2025-03-26" || requested === "2024-11-05" ? requested : "2025-03-26";
        return c.json({
          jsonrpc: "2.0",
          id,
          result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "folio", version: readAppVersion() } },
        });
      }
      if (message.method === "ping" || message.method === "notifications/initialized") {
        return c.json({ jsonrpc: "2.0", id, result: {} });
      }
      if (message.method === "tools/list") {
        const runReject = runRejectListed(opts.store, actor);
        const runEdit = runEditTaskAllowed(opts.store, actor);
        const runSpawn = runSpawnListed(opts.store, actor);
        const runFuture = runFutureStagesAllowed(opts.store, actor);
        const runSetup = runSetupProposalAllowed(opts.store, actor);
        const runDispatch = runDispatchAllowed(opts.store, actor);
        const names = actor.kind === "agent"
          ? [...STAGE_TOOLS, "spawn_child_tasks", ...SETUP_TOOLS, ...DISPATCH_TOOLS, ...SESSION_WATCH_TOOLS, ...ADMIN_TOOLS].filter((toolName) => canListMcpTool(actor, toolName))
          : [
              ...STAGE_TOOLS,
              ...(runSpawn ? ["spawn_child_tasks" as const] : []),
              ...(runSetup ? [...SETUP_TOOLS] : []),
              ...(runDispatch ? [...DISPATCH_TOOLS] : []),
              ...(runReject ? ["reject_stage" as const] : []),
              ...(runEdit ? ["update_task" as const] : []),
              ...(runFuture ? ["patch_task_workflow" as const] : []),
            ];
        const requireTaskId = actor.kind !== "run";
        return c.json({
          jsonrpc: "2.0",
          id,
          result: {
            tools: names.map((name) => (
              isSessionWatchTool(name)
                ? sessionWatchToolSchema(name)
                : toolSchema(
                  name,
                  requireTaskId,
                  runReject && name === "reject_stage" ? "run-reject" : runEdit && name === "update_task" ? "run-edit" : "default",
                )
            )),
          },
        });
      }
      if (message.method === "tools/call") {
        const params = asRecord(message.params);
        const name = typeof params?.name === "string" ? params.name : "";
        const rawArgs = params?.arguments;
        const parsedArgs = rawArgs === undefined ? {} : asRecord(rawArgs);
        const args = parsedArgs ?? {};
        const metricTool = STAGE_SET[name] === true || ADMIN_SET[name] === true || SETUP_SET[name] === true || DISPATCH_SET[name] === true || name === "spawn_child_tasks" || isSessionWatchTool(name)
          ? name
          : "unknown";
        const started = performance.now();
        let outcome: "ok" | "error" | "denied" = "error";
        try {
          if (!name) return c.json({ jsonrpc: "2.0", id, error: { code: -32602, message: renderError("agent.mcp_tool_name_required", "en") } });
          if (isSessionWatchTool(name)) {
            if (actor.kind !== "agent") {
              outcome = "denied";
              return c.json({ jsonrpc: "2.0", id, result: toolError(403, "forbidden", renderError("agent.tool_forbidden", "en")) });
            }
            try {
              assertMcpToolEntryAuthorized(actor, name);
              if (parsedArgs === null) {
                throw httpError(400, "bad_field", "body.not_object");
              }
              const contextHeaders = extractStageContextHeaders((headerName) => c.req.header(headerName));
              const resolved = resolveAgentToolTaskId(opts.store, name, args, contextHeaders, name !== "list_task_subscriptions");
              const rawAgentHeader = c.req.header("x-folio-source-agent-id");
              const rawServerHeader = c.req.header("x-folio-source-server-id");
              const headers = {
                ...(rawAgentHeader !== undefined ? { agentId: rawAgentHeader } : {}),
                ...(rawServerHeader !== undefined ? { serverId: rawServerHeader } : {}),
              };
              const payload = await callSessionWatchTool(opts.sessionWatches, actor, name, resolved.args, headers);
              outcome = "ok";
              return c.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } });
            } catch (error) {
              if (error instanceof HttpError && error.status === 403) outcome = "denied";
              throw error;
            }
          }
          if (name === "spawn_child_tasks" && actor.kind === "run" && !runSpawnListed(opts.store, actor)) {
            outcome = "denied";
            return c.json({ jsonrpc: "2.0", id, result: toolError(403, "agent_spawn_disabled", renderError("workflow.child_spawn_disabled", "en")) });
          }
          if (SETUP_SET[name] && actor.kind === "run" && !runSetupProposalAllowed(opts.store, actor)) {
            outcome = "denied";
            return c.json({ jsonrpc: "2.0", id, result: toolError(403, "setup_proposal_disabled", renderError("agent.setup_stage_disabled", "en")) });
          }
          if (DISPATCH_SET[name] && actor.kind === "run" && !runDispatchAllowed(opts.store, actor)) {
            outcome = "denied";
            return c.json({ jsonrpc: "2.0", id, result: toolError(403, "dispatch_disabled", renderError("agent.dispatch_stage_disabled", "en")) });
          }
          const runRejectCall = name === "reject_stage" && actor.kind === "run";
          const runEditCall = name === "update_task" && actor.kind === "run";
          const runFutureCall = name === "patch_task_workflow" && actor.kind === "run" && runFutureStagesAllowed(opts.store, actor);
          const known = STAGE_SET[name] === true || ADMIN_SET[name] === true || SETUP_SET[name] === true || DISPATCH_SET[name] === true || name === "spawn_child_tasks";
          const allowed = STAGE_SET[name] === true
            || (actor.kind === "agent" && (ADMIN_SET[name] === true || SETUP_SET[name] === true || DISPATCH_SET[name] === true || name === "spawn_child_tasks"))
            || runRejectCall || runEditCall || (name === "spawn_child_tasks" && actor.kind === "run") || runFutureCall
            || (DISPATCH_SET[name] === true && actor.kind === "run" && runDispatchAllowed(opts.store, actor))
            || (SETUP_SET[name] === true && actor.kind === "run" && runSetupProposalAllowed(opts.store, actor));
          if (!known) {
            return c.json({ jsonrpc: "2.0", id, error: { code: -32602, message: renderError("agent.mcp_unknown_tool", "en", { name }) } });
          }
          if (!allowed) {
            outcome = "denied";
            return c.json({ jsonrpc: "2.0", id, result: toolError(403, "forbidden", renderError("agent.tool_forbidden", "en")) });
          }
          if (actor.kind === "agent") {
            try {
              assertMcpToolEntryAuthorized(actor, name);
            } catch (error) {
              outcome = "denied";
              throw error;
            }
          }
          if (parsedArgs === null) {
            return c.json({ jsonrpc: "2.0", id, result: toolError(400, "bad_field", renderError("body.not_object", "en")) });
          }
          const contextHeaders = extractStageContextHeaders((headerName) => c.req.header(headerName));
          const resolved = actor.kind === "agent"
            ? resolveAgentToolTaskId(opts.store, name, args, contextHeaders, toolHasTaskIdProp(name))
            : { args, defaultedStageRun: null };
          const effectiveArgs = resolved.args;
          if (actor.kind === "agent" && DISPATCH_SET[name]) {
            const hasTaskId = effectiveArgs.taskId !== undefined;
            const taskId = typeof effectiveArgs.taskId === "string" ? effectiveArgs.taskId.trim() : "";
            if ((name !== "get_dispatch_context" || hasTaskId) && taskId && !adminDispatchAllowed(opts.store, taskId)) {
              outcome = "denied";
              return c.json({ jsonrpc: "2.0", id, result: toolError(403, "dispatch_disabled", renderError("agent.dispatch_stage_disabled", "en")) });
            }
          }
          const dispatchSource = actor.kind === "agent" ? extractDispatchSourceHeaders((headerName) => c.req.header(headerName)) : undefined;
          const rawAgentHeader = c.req.header("x-folio-source-agent-id");
          const rawServerHeader = c.req.header("x-folio-source-server-id");
          const sessionSourceHeaders = actor.kind === "agent" && name === "dispatch_from_session"
            ? {
                ...(rawAgentHeader !== undefined ? { agentId: rawAgentHeader } : {}),
                ...(rawServerHeader !== undefined ? { serverId: rawServerHeader } : {}),
              }
            : undefined;
          try {
            const payload = await callTool(
              opts,
              actor,
              name,
              effectiveArgs,
              name === "deliver_stage" || name === "dispatch_task" || name === "dispatch_from_session" ? responseFinished(c.env) : undefined,
              contextHeaders,
              dispatchSource,
              resolved.defaultedStageRun,
              sessionSourceHeaders,
            );
            outcome = "ok";
            return c.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } });
          } catch (error) {
            if (error instanceof HttpError && error.status === 403) outcome = "denied";
            throw error;
          }
        } finally {
          opts.store.observability.observeMcpToolCall(metricTool, outcome, performance.now() - started);
        }
      }
      return c.json({ jsonrpc: "2.0", id, error: { code: -32601, message: renderError("agent.mcp_method_not_found", "en") } });
    } catch (error) {
      if (error instanceof HttpError) {
        const body = errorBody(error, AGENT_LANGUAGE, error instanceof ExternalHttpError);
        return c.json({ jsonrpc: "2.0", id, result: toolError(error.status, error.code, body.message, body.hint, body.details) });
      }
      console.error("[folio]", error instanceof Error ? error.name : "error");
      return c.json({ jsonrpc: "2.0", id, result: toolError(500, "internal", renderError("http.internal", "en")) });
    }
  });
}

function toolError(status: number, code: string, message: string, hint?: string, details?: Record<string, unknown>) {
  const body = { status, code, message, hint, details };
  return { content: [{ type: "text", text: JSON.stringify(body) }], isError: true };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

type JsonRpcRequest = { jsonrpc?: string; id?: number | string | null; method?: string; params?: unknown };
