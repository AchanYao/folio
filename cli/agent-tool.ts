import { homedir } from "node:os";
import {
  CONFIG_HELP_DETAILS,
  bearerToken,
  createGuardedDeps,
  dispatchSourceHeaders,
  httpError,
  loadConfig,
  redact,
  sink,
  stageContextHeaders,
  writeOut,
  type CliDeps,
  type Config,
} from "./agent-config.js";

export type ToolStdin = {
  isTTY?: boolean;
  readAll: () => Promise<string>;
};

export type ToolCliDeps = CliDeps & {
  stdin?: ToolStdin;
};

type ListedTool = {
  name: string;
  description?: string;
  inputSchema?: unknown;
};

type RpcResponse = {
  result?: {
    tools?: ListedTool[];
    content?: Array<{ type?: string; text?: string }>;
    isError?: boolean;
  };
  error?: { code?: number; message?: string };
};

const COMMAND_NAME = "folio tool";
const HELP = `用法:
  ${COMMAND_NAME} list [--json]
  ${COMMAND_NAME} info <toolName> [--json]
  ${COMMAND_NAME} call <toolName> [<jsonArgs>]
  ${COMMAND_NAME} --help

说明:
  无守护进程的单次 HTTP MCP 调用入口，直连 POST <baseUrl>/api/agent/v1/mcp。
  list 默认显示文字；--json 只输出 {"tools":[...]} JSON 对象，不含 RPC 外层。
  info 默认显示文字；--json 只输出所选工具的 JSON 对象，不含列表或 RPC 外层。
  call 省略 <jsonArgs> 时：非 TTY 从 stdin 读取 UTF-8 JSON 对象；TTY 默认 {}。
  call 每次现场读取 FOLIO_TASK_ID / FOLIO_STAGE_RUN_ID 并按非空值附带 x-folio-task-id / x-folio-stage-run-id 请求头；不会修改 args.taskId。
  服务端仅在成对阶段头校验通过时，为 16 个只读与强锚点阶段工具（patch_task_workflow/reject_stage/wait_for_task_events/dispatch_task 还须非空 expectedRunId）默认补齐省略的 taskId；add_comment、add_evidence 及其他写/管理/无锁工具仍须显式传 taskId。
  call（非 folio_run_ 令牌）还会现场读取合法 PASEO_AGENT_ID 并附带 x-folio-source-agent-id 请求头，供自动探测默认分发优先落位来源宿主机，以及供持有 session_watches:write 权限的客户端定位默认收件对话（显式目标优先；taskId 始终必填；代订可唤醒其他普通对话）。

${CONFIG_HELP_DETAILS}
`;

export async function runToolCli(argv: string[], deps: ToolCliDeps): Promise<number> {
  const { safe, secrets } = createGuardedDeps(deps);
  const safeDeps: ToolCliDeps = { ...safe, stdin: deps.stdin };
  try {
    return await dispatch(argv, safeDeps, secrets);
  } catch (error) {
    safeDeps.stderr.write(`${error instanceof Error ? error.message : "失败"}\n`);
    return 1;
  }
}

export function runToolCommand(argv: string[]): Promise<number> {
  return runToolCli(argv, {
    env: process.env,
    cwd: process.cwd(),
    homedir: homedir(),
    stdout: sink(process.stdout),
    stderr: sink(process.stderr),
    stdin: {
      isTTY: Boolean(process.stdin.isTTY),
      readAll: readProcessStdin,
    },
  });
}

async function dispatch(argv: string[], deps: ToolCliDeps, secrets: Set<string>): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    deps.stdout.write(HELP);
    return 0;
  }
  if (command !== "list" && command !== "info" && command !== "call") {
    deps.stderr.write(`不认识的命令：${command}\n${HELP}`);
    return 1;
  }
  const parsed = parseArgs(rest);
  if (!parsed) {
    deps.stdout.write(HELP);
    return 0;
  }

  if (command === "list") {
    if (parsed.positionals.length !== 0) {
      deps.stderr.write(`用法: ${COMMAND_NAME} list [--json]\n`);
      return 1;
    }
    const config = await loadConfig(deps, secrets);
    return listTools(deps, config, parsed.json);
  }

  if (command === "info") {
    const toolName = parsed.positionals[0]?.trim();
    if (!toolName || parsed.positionals.length !== 1) {
      deps.stderr.write(`用法: ${COMMAND_NAME} info <toolName> [--json]\n`);
      return 1;
    }
    const config = await loadConfig(deps, secrets);
    return showToolInfo(deps, config, toolName, parsed.json);
  }

  const toolName = parsed.positionals[0]?.trim();
  if (!toolName || parsed.positionals.length > 2 || parsed.json) {
    deps.stderr.write(`用法: ${COMMAND_NAME} call <toolName> [<jsonArgs>]\n`);
    return 1;
  }
  // Parse and validate arguments before loading config or issuing any network request.
  const args = await readCallArgs(parsed.positionals[1], deps.stdin);
  const config = await loadConfig(deps, secrets);
  return callRemoteTool(deps, config, toolName, args);
}

function parseArgs(argv: string[]): { positionals: string[]; json: boolean } | undefined {
  const positionals: string[] = [];
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const part = argv[index] ?? "";
    if (part === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (part === "--help" || part === "-h") return undefined;
    if (part === "--json") {
      json = true;
      continue;
    }
    if (part.startsWith("-")) throw new Error(`不认识的参数：${part}`);
    positionals.push(part);
  }
  return { positionals, json };
}

async function readCallArgs(inline: string | undefined, stdin: ToolStdin | undefined): Promise<Record<string, unknown>> {
  let raw: string;
  if (inline !== undefined) {
    raw = inline;
  } else if (stdin && !stdin.isTTY) {
    raw = await stdin.readAll();
    if (!raw.trim()) return {};
  } else {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error("工具参数不是合法的 JSON 对象。");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("工具参数必须是 JSON 对象。");
  }
  return parsed as Record<string, unknown>;
}

function isValidListedTool(item: unknown): item is ListedTool {
  return Boolean(item) && typeof item === "object" && !Array.isArray(item)
    && typeof (item as { name?: unknown }).name === "string"
    && (item as { name: string }).name.trim().length > 0;
}

async function listTools(deps: ToolCliDeps, config: Config, asJson: boolean): Promise<number> {
  const response = await rpcPost(deps, config, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  });
  if (!response.ok) {
    deps.stderr.write(`${response.error}\n`);
    return 1;
  }
  const tools = response.body.result?.tools;
  if (response.body.result?.isError || !Array.isArray(tools) || !tools.every(isValidListedTool)) {
    deps.stderr.write("工具列表响应格式不合法。\n");
    return 1;
  }
  if (asJson) {
    await writeOut(deps.stdout, `${JSON.stringify({ tools })}\n`);
    return 0;
  }
  const lines = tools.map((tool) => {
    const desc = typeof tool.description === "string" ? tool.description.split(/\r?\n/, 1)[0]?.trim() ?? "" : "";
    return desc ? `${tool.name}\t${desc}` : tool.name;
  });
  await writeOut(deps.stdout, lines.length ? `${lines.join("\n")}\n` : "");
  return 0;
}

async function showToolInfo(deps: ToolCliDeps, config: Config, toolName: string, asJson: boolean): Promise<number> {
  const response = await rpcPost(deps, config, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  });
  if (!response.ok) {
    deps.stderr.write(`${response.error}\n`);
    return 1;
  }
  const tools = response.body.result?.tools;
  if (!Array.isArray(tools)) {
    deps.stderr.write("工具列表响应格式不合法。\n");
    return 1;
  }
  const tool = tools.find((item) => item?.name === toolName);
  if (!tool) {
    deps.stderr.write(`未找到工具：${toolName}\n`);
    return 1;
  }
  if (asJson) {
    const schema = tool.inputSchema;
    if (response.body.result?.isError || typeof tool.description !== "string" || !schema || typeof schema !== "object"
      || !("type" in schema) || schema.type !== "object") {
      deps.stderr.write("工具详情响应格式不合法。\n");
      return 1;
    }
    await writeOut(deps.stdout, `${JSON.stringify(tool, null, 2)}\n`);
    return 0;
  }
  const output = [
    `Tool: ${tool.name}`,
    "",
    "Description:",
    `  ${typeof tool.description === "string" ? tool.description : ""}`,
    "",
    "Input Schema:",
    JSON.stringify(tool.inputSchema ?? { type: "object", properties: {} }, null, 2),
    "",
  ].join("\n");
  await writeOut(deps.stdout, output);
  return 0;
}

async function callRemoteTool(
  deps: ToolCliDeps,
  config: Config,
  toolName: string,
  args: Record<string, unknown>,
): Promise<number> {
  const contextHeaders = config.token.startsWith("folio_run_")
    ? {}
    : { ...stageContextHeaders(deps.env), ...dispatchSourceHeaders(deps.env) };
  const response = await rpcPost(deps, config, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: toolName, arguments: args },
  }, contextHeaders);
  if (!response.ok) {
    deps.stderr.write(`${response.error}\n`);
    return 1;
  }
  const text = response.body.result?.content?.[0]?.text ?? "";
  if (response.body.result?.isError) {
    deps.stderr.write(`${text || "Tool call failed."}\n`);
    return 1;
  }
  if (text) {
    await writeOut(deps.stdout, text.endsWith("\n") ? text : `${text}\n`);
  }
  return 0;
}

function mcpEndpoint(baseUrl: string): string {
  const url = new URL(baseUrl);
  const prefix = url.pathname.replace(/\/+$/, "");
  url.pathname = `${prefix}/api/agent/v1/mcp`;
  url.hash = "";
  return url.href;
}

async function rpcPost(
  deps: ToolCliDeps,
  config: Config,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ ok: true; raw: string; body: RpcResponse } | { ok: false; error: string }> {
  const init: RequestInit & { duplex?: "half" } = {
    method: "POST",
    redirect: "error",
    headers: {
      authorization: `Bearer ${config.token}`,
      "content-type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  };
  let response: Response;
  try {
    const fetchImpl = deps.fetchImpl ?? fetch;
    response = await fetchImpl(mcpEndpoint(config.baseUrl), init);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "网络错误";
    return { ok: false, error: `请求失败：${redact(detail, bearerToken(init))}` };
  }
  const raw = await response.text();
  if (!response.ok) {
    return { ok: false, error: httpError(response.status, raw, config.token) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return { ok: false, error: "服务端返回的不是合法 JSON。" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "服务端响应格式不合法。" };
  }
  const body = parsed as RpcResponse;
  if (body.error) {
    const message = typeof body.error.message === "string" && body.error.message.trim()
      ? body.error.message
      : "Tool call failed.";
    return { ok: false, error: redact(message, config.token) };
  }
  return { ok: true, raw, body };
}

function readProcessStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    process.stdin.on("error", reject);
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}
