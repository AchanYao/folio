import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { extendedTools } from "../cli/mcp-tools.js";
import type { OpenedDesk } from "../server/open.js";
import { authed, boot, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const FIELD_GUIDE = "面向人类阅读，用简洁人话写清背景、目标、边界与可见验收结果；代码路径、行号、内部 ID、原始日志和测试夹具细节写入 add_comment。";
const DESCRIPTION_FIELD = `说明，0 到 20000 字。${FIELD_GUIDE}`;
const ACCEPTANCE_FIELD = `验收标准，0 到 4000 字。${FIELD_GUIDE}`;
const TOOL_GUIDE = "任务说明与验收标准面向人类阅读，用简洁人话写清背景、目标、边界与可见验收结果；代码定位、日志证据、技术方案与实现细节写入 add_comment。";
const COMMENT_GUIDE = "用于记录代码定位、日志证据、技术方案与实现细节。";
const RUN_EDIT_LIMIT = "仅可更新当前任务的需求正文（title、description、acceptanceCriteria）。必须提供 reason，且至少修改其中一个字段。不可改状态或流转字段。taskId 可省略，传入必须等于本任务。";

type Field = { type?: string | string[]; description?: string };
type Tool = {
  name: string;
  description?: string;
  inputSchema: { type?: string; properties?: Record<string, Field>; required?: string[] };
};

let desk: OpenedDesk & { root: string };
let auth: { cookie: string; csrf: string };
let session: FakeSession;
let adminToken: string;
let runToken: string;

beforeEach(async () => {
  session = new FakeSession();
  session.holdWaits = true;
  const opened = await boot({ session });
  desk = opened;
  auth = await login(desk.app, opened.passphrase);
  adminToken = (await (await human("POST", "/api/tokens", { name: "文案管家" })).json()).secret as string;
  const connectionId = await connect();
  const projectId = await makeProject(connectionId);
  const templateId = await makeTemplate();
  const taskId = await makeTask(projectId, templateId);
  const started = await human("POST", `/api/tasks/${taskId}/start`, {});
  expect(started.status).toBe(200);
  runToken = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
  expect(runToken.startsWith("folio_run_")).toBe(true);
});

afterEach(async () => {
  if (!desk) return;
  await desk.close();
  await cleanup(desk.root);
});

describe("MCP task card copy", () => {
  it("tells admins to write the task card for humans and keep technical detail in comments", async () => {
    const listed = await listTools(adminToken);
    const create = requireTool(listed, "create_task");
    const update = requireTool(listed, "update_task");
    const comment = requireTool(listed, "add_comment");

    expect(create.description).toContain("创建任务。仅 admin。流程快照在启动时绑定。");
    expect(create.description).toContain(TOOL_GUIDE);
    expect(create.inputSchema.required).toEqual(["projectId", "title"]);
    expect(create.inputSchema.properties?.description).toEqual({ type: "string", description: DESCRIPTION_FIELD });
    expect(create.inputSchema.properties?.acceptanceCriteria).toEqual({ type: "string", description: ACCEPTANCE_FIELD });
    expect(create.inputSchema.properties?.templateId?.type).toEqual(["string", "null"]);
    expect(create.inputSchema.properties?.autoStart?.type).toBe("boolean");
    expect(create.inputSchema.properties?.worktreeEnabled?.type).toEqual(["boolean", "null"]);

    expect(update.description).toContain("更新任务。仅 admin。");
    expect(update.description).toContain(TOOL_GUIDE);
    expect(update.inputSchema.required).toEqual(["taskId"]);
    expect(update.inputSchema.properties?.description).toEqual({ type: "string", description: DESCRIPTION_FIELD });
    expect(update.inputSchema.properties?.acceptanceCriteria).toEqual({ type: "string", description: ACCEPTANCE_FIELD });
    expect(update.inputSchema.properties?.status?.type).toBe("string");
    expect(update.inputSchema.properties?.projectId?.type).toBe("string");
    expect(update.inputSchema.properties?.worktreeBase?.type).toEqual(["string", "null"]);

    expect(comment.description).toBe(`给任务追加评论。${COMMENT_GUIDE}`);
    expect(comment.inputSchema.required).toEqual(["body", "taskId"]);
    expect(comment.inputSchema.properties?.body).toEqual({ type: "string", description: `评论正文。${COMMENT_GUIDE}` });
    expect(comment.inputSchema.properties?.taskId?.type).toBe("string");

    for (const tool of [create, update, comment]) assertFlat(tool.inputSchema);
    expectCliMatches();
  });

  it("tells an editing stage agent the same split without widening update_task", async () => {
    const listed = await listTools(runToken);
    const update = requireTool(listed, "update_task");
    expect(update.description).toContain(RUN_EDIT_LIMIT);
    expect(update.description).toContain(TOOL_GUIDE);
    expect(Object.keys(update.inputSchema.properties ?? {}).sort()).toEqual([
      "acceptanceCriteria", "description", "reason", "taskId", "title",
    ]);
    expect(update.inputSchema.required).toEqual(["reason"]);
    expect(update.inputSchema.properties?.description).toEqual({ type: "string", description: DESCRIPTION_FIELD });
    expect(update.inputSchema.properties?.acceptanceCriteria).toEqual({ type: "string", description: ACCEPTANCE_FIELD });
    expect(update.inputSchema.properties?.title?.description).toBe("标题，1 到 160 字");
    expect(update.inputSchema.properties?.reason?.description).toBe("变更原因，1 到 2000 字");
    assertFlat(update.inputSchema);

    const context = await callTool(runToken, "get_task_context", { mode: "stage" });
    expect(context.rules?.editGuidance).toMatch(/update_task.*reason is required.*recorded automatically/);
    expect(context.rules?.canEditTask).toBe(true);
    expect(context.rules?.editableFields).toEqual(["title", "description", "acceptanceCriteria"]);
  });
});

function expectCliMatches(): void {
  const create = cliTool("create_task");
  const update = cliTool("update_task");
  const comment = cliTool("add_comment");
  expect(create.description).toContain("创建任务，启动时才绑定模板。仅 admin 令牌。");
  expect(create.description).toContain(TOOL_GUIDE);
  expect(create.inputSchema.required).toEqual(["projectId", "title"]);
  expect(fields(create).description).toEqual({ type: "string", description: DESCRIPTION_FIELD });
  expect(fields(create).acceptanceCriteria).toEqual({ type: "string", description: ACCEPTANCE_FIELD });
  expect(fields(create).templateId?.type).toEqual(["string", "null"]);
  expect(fields(create).priority?.description).toBe("任务优先级：urgent、high、medium、low 或 none。省略为 none");

  expect(update.description).toContain("更新任务。未绑定时可修改模板偏好。仅 admin 令牌。");
  expect(update.description).toContain(TOOL_GUIDE);
  expect(update.inputSchema.required).toEqual(["taskId"]);
  expect(fields(update).description).toEqual({ type: "string", description: DESCRIPTION_FIELD });
  expect(fields(update).acceptanceCriteria).toEqual({ type: "string", description: ACCEPTANCE_FIELD });
  expect(fields(update).priority?.description).toBe("任务优先级：urgent、high、medium、low 或 none");

  expect(comment.description).toBe(`给任务追加评论。${COMMENT_GUIDE}`);
  expect(comment.inputSchema.required).toEqual(["body"]);
  expect(fields(comment).body).toEqual({ type: "string", description: `评论正文。${COMMENT_GUIDE}` });
  for (const tool of [create, update, comment]) assertFlat(tool.inputSchema);
}

function cliTool(name: string): Tool {
  const tool = extendedTools.find((item) => item.name === name);
  if (!tool) throw new Error(`missing cli tool ${name}`);
  return tool as unknown as Tool;
}

function fields(tool: Tool): Record<string, Field> {
  return (tool.inputSchema.properties ?? {}) as Record<string, Field>;
}

function requireTool(tools: Tool[], name: string): Tool {
  const tool = tools.find((item) => item.name === name);
  if (!tool) throw new Error(`missing tool ${name}`);
  return tool;
}

function assertFlat(value: unknown): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) assertFlat(item);
    return;
  }
  const record = value as Record<string, unknown>;
  for (const key of ["oneOf", "anyOf", "allOf", "not"]) expect(record[key]).toBeUndefined();
  for (const item of Object.values(record)) assertFlat(item);
}

async function listTools(token: string): Promise<Tool[]> {
  const body = await rpc(token, "tools/list", {});
  return body.result?.tools ?? [];
}

async function callTool(token: string, name: string, args: Record<string, unknown>) {
  const body = await rpc(token, "tools/call", { name, arguments: args });
  expect(body.result?.isError).not.toBe(true);
  return JSON.parse(body.result?.content?.[0]?.text ?? "{}") as {
    rules?: { editGuidance?: string | null; canEditTask?: boolean; editableFields?: string[] };
  };
}

async function rpc(token: string, method: string, params: unknown) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  expect(response.status).toBe(200);
  return response.json() as Promise<{
    result?: { isError?: boolean; tools?: Tool[]; content?: Array<{ text?: string }> };
  }>;
}

function human(method: string, pathname: string, body?: unknown) {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

async function connect(): Promise<string> {
  const created = await human("POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws", injectFolioMcp: true });
  expect(created.status).toBe(201);
  const id = ((await created.json()) as { connection: { id: string } }).connection.id;
  expect((await human("POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function makeProject(connectionId: string): Promise<string> {
  const response = await human("POST", "/api/projects", { name: "案牍", defaultConnectionId: connectionId, defaultCwd: "/work/app" });
  expect(response.status).toBe(201);
  return ((await response.json()) as { project: { id: string } }).project.id;
}

async function makeTemplate(): Promise<string> {
  const response = await human("POST", "/api/templates", {
    name: "可改正文",
    catalogConnectionId: catalogConnectionFor(desk.store),
    stages: [{
      name: "评审",
      kind: "agent",
      position: 0,
      modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
      autoAdvance: true,
      allowAgentEditTask: true,
    }],
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
}

async function makeTask(projectId: string, templateId: string): Promise<string> {
  const response = await human("POST", "/api/tasks", { projectId, title: "旧标题", templateId, description: "旧说明", acceptanceCriteria: "旧验收" });
  expect(response.status).toBe(201);
  return ((await response.json()) as { task: { id: string } }).task.id;
}
