import { legacyCliBaseUrl, legacyCliEnvWarning, legacyCliToken, type EnvSource } from "../shared/env-contract.js";

export type ToolEnv = {
  base: string;
  token: string;
  fetchImpl?: typeof fetch;
  warn?: (message: string) => void;
};

const discoveredServerTools = new Map<string, Set<string>>();
const toolDiscovery = new Map<string, "remote" | "legacy">();
const warnedProcess = new Set<string>();
const warnedEnv = new WeakMap<ToolEnv, Set<string>>();

const MODERN_ENTRY = "HTTP MCP POST /api/agent/v1/mcp";

const LEGACY_TOOL_WARNINGS: Record<string, string> = {
  list_my_tasks: `弃用警告（deprecated）：stdio MCP 旧工具 list_my_tasks 已弃用，将在至少一个版本周期后移除。请改用 ${MODERN_ENTRY} 的 list_tasks（或 GET /api/agent/v1/tasks）。`,
  post_progress: `弃用警告（deprecated）：stdio MCP 旧工具 post_progress 已弃用，将在至少一个版本周期后移除。请改用 ${MODERN_ENTRY} 的 add_comment（或 POST /api/agent/v1/tasks/:id/comments 与 PATCH /api/agent/v1/tasks/:id）。`,
  submit_for_review: `弃用警告（deprecated）：stdio MCP 旧工具 submit_for_review 已弃用，将在至少一个版本周期后移除。请改用 ${MODERN_ENTRY} 的工作流 deliver_stage（或 POST /api/agent/v1/tasks/:id/deliver）。`,
  add_artifact: `弃用警告（deprecated）：stdio MCP 通过旧 REST 回退调用 add_artifact 已弃用，将在至少一个版本周期后移除。请改用 ${MODERN_ENTRY} 的 add_artifact。`,
};

const LEGACY_DISCOVERY_WARNING = `弃用警告（deprecated）：stdio MCP 的 legacy 工具发现回退已弃用，将在至少一个版本周期后移除。请改用 ${MODERN_ENTRY}。`;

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
  const runToken = env.token.startsWith("folio_run_");
  try {
    const body = await api(env, "POST", "/api/agent/v1/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    }) as { result?: { tools?: Array<{ name: string; description?: string; inputSchema?: unknown }> } };
    const listed = body.result?.tools;
    if (Array.isArray(listed) && listed.length > 0 && listed.every((tool) => typeof tool?.name === "string")) {
      discoveredServerTools.set(env.token, new Set(listed.map((tool) => tool.name)));
      toolDiscovery.set(env.token, "remote");
      return listed;
    }
  } catch {
    discoveredServerTools.delete(env.token);
    if (runToken) throw new Error("阶段工具目录暂时不可用。");
    warnDeprecated(env, "discover:legacy", LEGACY_DISCOVERY_WARNING);
    toolDiscovery.set(env.token, "legacy");
    return legacy;
  }
  discoveredServerTools.delete(env.token);
  if (runToken) throw new Error("阶段工具目录暂时不可用。");
  warnDeprecated(env, "discover:legacy", LEGACY_DISCOVERY_WARNING);
  toolDiscovery.set(env.token, "legacy");
  return legacy;
}

export function toolEnvFromProcess(source: EnvSource = process.env): ToolEnv {
  const warning = legacyCliEnvWarning(source);
  if (warning) process.stderr.write(`${warning}\n`);
  return {
    base: legacyCliBaseUrl(source),
    token: legacyCliToken(source),
  };
}

export const tools = [
  {
    name: "list_my_tasks",
    description: "从旧版 REST 接口列出当前令牌可见的任务。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "post_progress",
    description: "为任务记下进度和下一步。不会把任务标成完成。",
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
    description: "为任务加上产物链接。",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string" }, label: { type: "string" }, href: { type: "string" } },
      required: ["taskId", "label", "href"],
    },
  },
  {
    name: "submit_for_review",
    description: "把无流程任务提交给人验收。这不是完成。",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string" }, note: { type: "string" } },
      required: ["taskId"],
    },
  },
] as const;

export async function callTool(name: string, args: Record<string, unknown>, env: ToolEnv): Promise<string> {
  if (!env.token) throw new Error("缺少 FOLIO_TOKEN 或 DESK_TOKEN。");
  if (name === "mark_done" || name === "accept_task") {
    throw new Error("代理不能把任务标成完成。");
  }
  if (env.token.startsWith("folio_run_")) return forwardMcpTool(name, args, env);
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
      await api(env, "POST", `/api/agent/v1/tasks/${need(args.taskId)}/submit`, { note: args.note ?? "提交验收。" }),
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
    throw new Error("参数不完整。");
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
  if (body.error) throw new Error(body.error.message ?? "调用失败");
  const text = body.result?.content?.[0]?.text ?? "";
  if (body.result?.isError) throw new Error(text || "调用失败");
  return text;
}

async function api(env: ToolEnv, method: string, pathname: string, body?: unknown): Promise<unknown> {
  let response: Response;
  try {
    response = await (env.fetchImpl ?? fetch)(`${env.base}${pathname}`, {
      method,
      headers: {
        authorization: `Bearer ${env.token}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (error) {
    throw httpFailure(error instanceof Error ? error.message : "网络错误", 0);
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
  if (typeof value !== "string" || !value.trim()) throw new Error("参数不完整。");
  return value.trim();
}

