import {
  FOLIO_CONTEXT_RUN_HEADER,
  FOLIO_CONTEXT_TASK_HEADER,
  FOLIO_SOURCE_AGENT_HEADER,
  normalizeSourceHeader,
} from "../shared/dto/common.js";
import { legacyCliBaseUrl, legacyCliEnvWarning, legacyCliToken, trimmedEnv, type EnvSource } from "../shared/env-contract.js";

export type ToolEnv = {
  base: string;
  token: string;
  stageTaskId?: string;
  stageRunId?: string;
  sourceAgentId?: string;
  fetchImpl?: typeof fetch;
  warn?: (message: string) => void;
};

const discoveredServerTools = new Map<string, Set<string>>();
const toolDiscovery = new Map<string, "remote" | "legacy">();
const warnedProcess = new Set<string>();
const warnedEnv = new WeakMap<ToolEnv, Set<string>>();

const MODERN_ENTRY = "HTTP MCP POST /api/agent/v1/mcp";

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

export async function discoverTools(env: ToolEnv): Promise<Array<{ name: string; description?: string; inputSchema?: unknown }>> {
  const legacy = tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }));
  const runToken = env.token.startsWith("folio_run_") || env.token.startsWith("folio_watch_");
  try {
    const body = await api(env, "POST", "/api/agent/v1/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    }) as { result?: { tools?: Array<{ name: string; description?: string; inputSchema?: unknown }> }; error?: { code?: number; message?: string } };
    if (body.error) {
      if (!runToken && body.error.code === -32601) {
        discoveredServerTools.delete(env.token);
        warnDeprecated(env, "discover:legacy", LEGACY_DISCOVERY_WARNING);
        toolDiscovery.set(env.token, "legacy");
        return legacy;
      }
      throw new Error(body.error.message ?? "Tool discovery failed.");
    }
    const listed = body.result?.tools;
    if (Array.isArray(listed) && listed.every((tool) => typeof tool?.name === "string")) {
      discoveredServerTools.set(env.token, new Set(listed.map((tool) => tool.name)));
      toolDiscovery.set(env.token, "remote");
      return listed;
    }
    discoveredServerTools.delete(env.token);
    throw new Error(runToken ? "The stage tool catalog is temporarily unavailable." : "The tool catalog is unavailable.");
  } catch (error) {
    discoveredServerTools.delete(env.token);
    if (!runToken && isLegacyMcpUnsupported(error)) {
      warnDeprecated(env, "discover:legacy", LEGACY_DISCOVERY_WARNING);
      toolDiscovery.set(env.token, "legacy");
      return legacy;
    }
    if (runToken) throw new Error("The stage tool catalog is temporarily unavailable.", { cause: error });
    throw error instanceof Error ? error : new Error("Tool discovery failed.", { cause: error });
  }
}

function isLegacyMcpUnsupported(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("status" in error)) return false;
  const status = error.status;
  return status === 404 || status === 405 || status === 501;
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
  if (!env.token) throw new Error("Missing FOLIO_TOKEN or DESK_TOKEN.");
  if (name === "mark_done" || name === "accept_task") {
    throw new Error("Agents cannot mark a task as done.");
  }
  if (env.token.startsWith("folio_run_") || env.token.startsWith("folio_watch_")) return forwardMcpTool(name, args, env);
  if (name === "list_my_tasks") {
    warnDeprecated(env, `tool:${name}`, LEGACY_TOOL_WARNINGS[name]);
    return JSON.stringify(await api(env, "GET", "/api/agent/v1/tasks"), null, 2);
  }
  if (name === "post_progress") {
    warnDeprecated(env, `tool:${name}`, LEGACY_TOOL_WARNINGS[name]);
    return JSON.stringify(
      await api(env, "POST", `/api/agent/v1/tasks/${need(args.taskId)}/progress`, {
        note: need(args.note),
        nextAction: args.nextAction,
      }),
      null,
      2,
    );
  }
  if (name === "submit_for_review") {
    warnDeprecated(env, `tool:${name}`, LEGACY_TOOL_WARNINGS[name]);
    return JSON.stringify(
      await api(env, "POST", `/api/agent/v1/tasks/${need(args.taskId)}/submit`, { note: args.note ?? "Submitted for review." }),
      null,
      2,
    );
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
  return JSON.stringify(await api(env, "POST", `/api/agent/v1/tasks/${taskId}/artifacts`, {
    label: args.label,
    href: args.href,
  }), null, 2);
}

async function forwardMcpTool(name: string, args: Record<string, unknown>, env: ToolEnv): Promise<string> {
  const body = await api(env, "POST", "/api/agent/v1/mcp", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  }) as { result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: { message?: string } };
  if (body.error) throw new Error(body.error.message ?? "Tool call failed.");
  const text = body.result?.content?.[0]?.text ?? "";
  if (body.result?.isError) throw new Error(text || "Tool call failed.");
  return text;
}

async function api(env: ToolEnv, method: string, pathname: string, body?: unknown): Promise<unknown> {
  const stageHeaders: Record<string, string> = {};
  if (pathname === "/api/agent/v1/mcp" && !env.token.startsWith("folio_run_") && !env.token.startsWith("folio_watch_")) {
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
      headers: {
        authorization: `Bearer ${env.token}`,
        ...(body ? { "content-type": "application/json" } : {}),
        ...stageHeaders,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (error) {
    throw httpFailure(error instanceof Error ? error.message : "Network error.", 0);
  }
  const data = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
  if (!response.ok) throw httpFailure(data.error?.message ?? `HTTP ${response.status}`, response.status);
  return data;
}

function httpFailure(message: string, status: number): Error {
  const error = new Error(message) as Error & { status: number };
  error.status = status;
  return error;
}

function mcpNotExecuted(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("status" in error)) return false;
  const status = error.status;
  return status === 404 || status === 501;
}

function need(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("Incomplete arguments.");
  return value.trim();
}

