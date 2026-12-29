import {
  FOLIO_CONTEXT_RUN_HEADER,
  FOLIO_CONTEXT_TASK_HEADER,
  FOLIO_SOURCE_AGENT_HEADER,
  normalizeSourceHeader,
} from "../shared/dto/common.js";
import { legacyCliBaseUrl, legacyCliEnvWarning, legacyCliToken, trimmedEnv, type EnvSource } from "../shared/env-contract.js";
import { redact } from "./agent-config.js";

export type ToolEnv = {
  base: string;
  token: string;
  stageTaskId?: string;
  stageRunId?: string;
  sourceAgentId?: string;
  fetchImpl?: typeof fetch;
  warn?: (message: string) => void;
};

const toolDiscovery = new Map<string, "remote" | "legacy">();
const warnedProcess = new Set<string>();
const warnedEnv = new WeakMap<ToolEnv, Set<string>>();

const MCP_PATH = "/api/agent/v1/mcp";
const MODERN_ENTRY = `HTTP MCP POST ${MCP_PATH}`;
const STAGE_CATALOG_UNAVAILABLE = "The stage tool catalog is temporarily unavailable.";

type ListedTool = { name: string; description?: string; inputSchema?: unknown };
type FailureKind = "transport" | "body_read" | "invalid_json_2xx" | "http_status" | "rpc_error" | "mcp_tool_error" | "invalid_mcp_2xx" | "mcp_status_conflict";

class McpFailure extends Error {
  constructor(readonly kind: FailureKind, readonly status: number, message: string, readonly rpcCode?: number) {
    super(message);
  }
}

function isScopedToken(token: string): boolean {
  const trimmed = token.trim();
  return trimmed.startsWith("folio_run_") || trimmed.startsWith("folio_watch_");
}

function sanitizeErrorText(text: string, token: string): string {
  const clean = redact(text, token);
  const trimmed = token.trim();
  return trimmed && trimmed !== token ? redact(clean, trimmed) : clean;
}

function publicFailure(error: unknown, token: string, detail: string): Error {
  const message = sanitizeErrorText(detail, token);
  if (error instanceof McpFailure) {
    return message === error.message ? error : new McpFailure(error.kind, error.status, message, error.rpcCode);
  }
  return new Error(message);
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === "string" ? error : "";
}

const LEGACY_TOOL_WARNINGS: Record<string, string> = {
  list_my_tasks: `Deprecation warning (deprecated): the stdio MCP legacy tool list_my_tasks is deprecated and will be removed after at least one release cycle. Use list_tasks on ${MODERN_ENTRY} (or GET /api/agent/v1/tasks) instead.`,
  post_progress: `Deprecation warning (deprecated): the stdio MCP legacy tool post_progress is deprecated and will be removed after at least one release cycle. Use add_comment on ${MODERN_ENTRY} (or POST /api/agent/v1/tasks/:id/comments and PATCH /api/agent/v1/tasks/:id) instead.`,
  submit_for_review: `Deprecation warning (deprecated): the stdio MCP legacy tool submit_for_review is deprecated and will be removed after at least one release cycle. Use deliver_stage on ${MODERN_ENTRY} (or POST /api/agent/v1/tasks/:id/deliver) instead.`,
  add_artifact: `Deprecation warning (deprecated): calling add_artifact via the legacy REST fallback in stdio MCP is deprecated and will be removed after at least one release cycle. Use add_artifact on ${MODERN_ENTRY} instead.`,
};

const LEGACY_DISCOVERY_WARNING = `Deprecation warning (deprecated): the legacy tool discovery fallback in stdio MCP is deprecated and will be removed after at least one release cycle. Use ${MODERN_ENTRY} instead.`;

function warnDeprecated(env: ToolEnv, key: string, message: string): void {
  if (env.warn) {
    const seen = warnedEnv.get(env) ?? new Set<string>();
    warnedEnv.set(env, seen);
    if (seen.has(key)) return;
    seen.add(key);
    env.warn(message);
    return;
  }
  const dedupe = `${env.token}\u0000${key}`;
  if (warnedProcess.has(dedupe)) return;
  warnedProcess.add(dedupe);
  process.stderr.write(`${message}\n`);
}

export async function discoverTools(env: ToolEnv): Promise<ListedTool[]> {
  const scoped = isScopedToken(env.token);
  try {
    return await discoverCatalog(env, scoped);
  } catch (error) {
    throw publicFailure(error, env.token, scoped ? STAGE_CATALOG_UNAVAILABLE : errorDetail(error) || "Tool discovery failed.");
  }
}

async function discoverCatalog(env: ToolEnv, scoped: boolean): Promise<ListedTool[]> {
  try {
    const { data, status } = await api(env, "POST", MCP_PATH, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });
    const listed = record(data.result)?.tools;
    if (!Array.isArray(listed) || !listed.every((tool): tool is ListedTool => typeof record(tool)?.name === "string")) {
      throw new McpFailure("invalid_mcp_2xx", status, "The tool catalog is unavailable.");
    }
    toolDiscovery.set(env.token, "remote");
    return listed;
  } catch (error) {
    if (scoped || !(isLegacyMcpUnsupported(error) || isMcpMethodMissing(error))) throw error;
  }
  warnDeprecated(env, "discover:legacy", LEGACY_DISCOVERY_WARNING);
  toolDiscovery.set(env.token, "legacy");
  return tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}

function isLegacyMcpUnsupported(error: unknown): boolean {
  return error instanceof McpFailure && error.kind === "http_status" && (error.status === 404 || error.status === 405 || error.status === 501);
}

function isMcpMethodMissing(error: unknown): boolean {
  return error instanceof McpFailure && error.kind === "rpc_error" && error.status >= 200 && error.status < 300 && error.rpcCode === -32601;
}

export function toolEnvFromProcess(source: EnvSource = process.env): ToolEnv {
  const warning = legacyCliEnvWarning(source);
  if (warning) process.stderr.write(`${warning}\n`);
  return {
    base: legacyCliBaseUrl(source),
    token: legacyCliToken(source),
    stageTaskId: trimmedEnv(source, ["FOLIO_TASK_ID"]),
    stageRunId: trimmedEnv(source, ["FOLIO_STAGE_RUN_ID"]),
    sourceAgentId: normalizeSourceHeader(source.PASEO_AGENT_ID),
  };
}

export const tools = [
  {
    name: "list_my_tasks",
    description: "List tasks visible to the current token via the legacy REST endpoint.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "post_progress",
    description: "Record progress and next action for a task. Does not mark the task done.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        note: { type: "string" },
        nextAction: { type: "string" },
      },
      required: ["taskId", "note"],
    },
  },
  {
    name: "add_artifact",
    description: "Add an external artifact link to a task.",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string" }, label: { type: "string" }, href: { type: "string" } },
      required: ["taskId", "label", "href"],
    },
  },
  {
    name: "submit_for_review",
    description: "Submit an unstaged task for human acceptance. This does not mark the task done.",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string" }, note: { type: "string" } },
      required: ["taskId"],
    },
  },
] as const;

export async function callTool(name: string, args: Record<string, unknown>, env: ToolEnv): Promise<string> {
  try {
    return await routeTool(name, args, env);
  } catch (error) {
    throw publicFailure(error, env.token, errorDetail(error) || "Tool call failed.");
  }
}

async function routeTool(name: string, args: Record<string, unknown>, env: ToolEnv): Promise<string> {
  if (!env.token) throw new Error("Missing FOLIO_TOKEN or DESK_TOKEN.");
  if (name === "mark_done" || name === "accept_task") {
    throw new Error("Agents cannot mark a task as done.");
  }
  if (isScopedToken(env.token)) return forwardMcpTool(name, args, env);
  if (name === "list_my_tasks") {
    warnDeprecated(env, `tool:${name}`, LEGACY_TOOL_WARNINGS[name]);
    const { data } = await api(env, "GET", "/api/agent/v1/tasks");
    return JSON.stringify(data, null, 2);
  }
  if (name === "post_progress") {
    warnDeprecated(env, `tool:${name}`, LEGACY_TOOL_WARNINGS[name]);
    const { data } = await api(env, "POST", `/api/agent/v1/tasks/${need(args.taskId)}/progress`, {
      note: need(args.note),
      nextAction: args.nextAction,
    });
    return JSON.stringify(data, null, 2);
  }
  if (name === "submit_for_review") {
    warnDeprecated(env, `tool:${name}`, LEGACY_TOOL_WARNINGS[name]);
    const { data } = await api(env, "POST", `/api/agent/v1/tasks/${need(args.taskId)}/submit`, { note: args.note ?? "Submitted for review." });
    return JSON.stringify(data, null, 2);
  }
  if (name === "add_artifact") return callDeskRecord(args, env);
  return forwardMcpTool(name, args, env);
}

async function callDeskRecord(args: Record<string, unknown>, env: ToolEnv): Promise<string> {
  const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
  const legacy = toolDiscovery.get(env.token) === "legacy";
  if (!legacy) {
    try {
      return await forwardMcpTool("add_artifact", args, env);
    } catch (error) {
      if (!taskId || !mcpNotExecuted(error)) throw error;
    }
  } else if (!taskId) {
    throw new Error("Incomplete arguments.");
  }
  warnDeprecated(env, "tool:add_artifact", LEGACY_TOOL_WARNINGS.add_artifact);
  const { data } = await api(env, "POST", `/api/agent/v1/tasks/${taskId}/artifacts`, {
    label: args.label,
    href: args.href,
  });
  return JSON.stringify(data, null, 2);
}

async function forwardMcpTool(name: string, args: Record<string, unknown>, env: ToolEnv): Promise<string> {
  const { data, status } = await api(env, "POST", MCP_PATH, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  const result = record(data.result);
  const first = firstContent(result);
  if (result?.isError || first?.type !== "text" || typeof first.text !== "string") {
    throw new McpFailure("invalid_mcp_2xx", status, "Invalid MCP response from server.");
  }
  return first.text;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function firstContent(result: Record<string, unknown> | undefined) {
  const content = result?.content;
  return Array.isArray(content) ? record(content[0]) : undefined;
}

async function api(env: ToolEnv, method: string, pathname: string, body?: unknown) {
  const mcp = pathname === MCP_PATH;
  const stageHeaders: Record<string, string> = {};
  if (mcp && !isScopedToken(env.token)) {
    const taskId = env.stageTaskId?.trim();
    const runId = env.stageRunId?.trim();
    const sourceAgentId = normalizeSourceHeader(env.sourceAgentId);
    if (taskId) stageHeaders[FOLIO_CONTEXT_TASK_HEADER] = taskId;
    if (runId) stageHeaders[FOLIO_CONTEXT_RUN_HEADER] = runId;
    if (sourceAgentId) stageHeaders[FOLIO_SOURCE_AGENT_HEADER] = sourceAgentId;
  }
  let response: Response;
  try {
    response = await (env.fetchImpl ?? fetch)(`${env.base}${pathname}`, {
      method,
      redirect: "error",
      headers: {
        authorization: `Bearer ${env.token.trim()}`,
        ...(body ? { "content-type": "application/json" } : {}),
        ...stageHeaders,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (error) {
    throw new McpFailure("transport", 0, errorDetail(error) || "Network error.");
  }

  const { status, ok } = response;
  let raw: string;
  try {
    raw = await response.text();
  } catch (error) {
    throw new McpFailure("body_read", status, errorDetail(error) || "Network error.");
  }
  let data: Record<string, unknown> | undefined;
  try {
    data = record(JSON.parse(raw));
  } catch {
    // A fully read non-JSON error body can still carry a meaningful HTTP status.
  }
  const error = record(data?.error);
  const message = typeof error?.message === "string" ? error.message : "";
  const rpcCode = typeof error?.code === "number" ? error.code : undefined;
  const result = record(data?.result);
  if (result?.isError === true) {
    const text = firstContent(result)?.text;
    throw new McpFailure("mcp_tool_error", status, (typeof text === "string" && text) || "Tool call failed.");
  }
  if ((ok && mcp && data && Object.hasOwn(data, "error")) || (!ok && error && (data?.jsonrpc === "2.0" || rpcCode !== undefined))
    || (ok && !mcp && data?.jsonrpc === "2.0" && rpcCode !== undefined && Number.isFinite(rpcCode))) {
    throw new McpFailure("rpc_error", status, message, rpcCode);
  }
  // A recognizable result conflicts with a non-2xx status; it cannot prove that the tool did not run.
  if (!ok && mcp && result && (data?.jsonrpc === "2.0" || Array.isArray(result.content) || Array.isArray(result.tools))) {
    throw new McpFailure("mcp_status_conflict", status, `HTTP ${status} conflicts with the MCP result.`);
  }
  if (!ok) throw new McpFailure("http_status", status, message || `HTTP ${status}`);
  if (!data) throw new McpFailure("invalid_json_2xx", status, "Invalid JSON response from server.");
  return { data, status };
}

function mcpNotExecuted(error: unknown): boolean {
  return error instanceof McpFailure && error.kind === "http_status" && (error.status === 404 || error.status === 501);
}

function need(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("Incomplete arguments.");
  return value.trim();
}

