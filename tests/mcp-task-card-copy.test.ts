import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpenedFolio } from "../server/open.js";
import { authed, boot, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const FIELD_GUIDE = "Write for human readers in plain language covering background, goal, scope, and visible acceptance outcomes. Put code paths, line numbers, internal IDs, raw logs, and test fixture details in add_comment.";
const DESCRIPTION_FIELD = `Description, 0 to 20000 characters. ${FIELD_GUIDE}`;
const ACCEPTANCE_FIELD = `Acceptance criteria, 0 to 4000 characters. ${FIELD_GUIDE}`;
const TOOL_GUIDE = "Keep task descriptions and acceptance criteria readable for humans in plain language covering background, goal, scope, and visible acceptance outcomes. Put code references, log evidence, technical designs, and implementation details in add_comment.";
const COMMENT_GUIDE = "Use this for code references, log evidence, technical designs, and implementation details.";
const RUN_EDIT_LIMIT = "Update only the current task's requirement fields (title, description, acceptanceCriteria). reason is required, and at least one field must change. Status and workflow fields cannot be modified. taskId is optional; if provided, it must match this task.";

type Field = { type?: string | string[]; description?: string };
type Tool = {
  name: string;
  description?: string;
  inputSchema: { type?: string; properties?: Record<string, Field>; required?: string[] };
};

let desk: OpenedFolio & { root: string };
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

    expect(create.description).toContain("Create a task. Admin only. The workflow snapshot is bound when the task starts.");
    expect(create.description).toContain(TOOL_GUIDE);
    expect(create.inputSchema.required).toEqual(["title"]);
    expect(create.inputSchema.properties?.description).toEqual({ type: "string", description: DESCRIPTION_FIELD });
    expect(create.inputSchema.properties?.acceptanceCriteria).toEqual({ type: "string", description: ACCEPTANCE_FIELD });
    expect(create.inputSchema.properties?.templateId?.type).toEqual(["string", "null"]);
    expect(create.inputSchema.properties?.autoStart?.type).toBe("boolean");
    expect(create.inputSchema.properties?.worktreeEnabled?.type).toEqual(["boolean", "null"]);

    expect(update.description).toContain("Update a task. Admin only.");
    expect(update.description).toContain(TOOL_GUIDE);
    expect(update.inputSchema.required).toEqual(["taskId"]);
    expect(update.inputSchema.properties?.description).toEqual({ type: "string", description: DESCRIPTION_FIELD });
    expect(update.inputSchema.properties?.acceptanceCriteria).toEqual({ type: "string", description: ACCEPTANCE_FIELD });
    expect(update.inputSchema.properties?.status?.type).toBe("string");
    expect(update.inputSchema.properties?.projectId?.type).toBe("string");
    expect(update.inputSchema.properties?.worktreeBase?.type).toEqual(["string", "null"]);

    expect(comment.description).toBe(`Append a comment to a task. ${COMMENT_GUIDE}`);
    expect(comment.inputSchema.required).toEqual(["body", "taskId"]);
    expect(comment.inputSchema.properties?.body).toEqual({
      type: "string",
      maxLength: 20000,
      description: `Comment body (1 to 20000 UTF-16 code units after trimming leading and trailing whitespace). ${COMMENT_GUIDE}`,
    });
    expect(comment.inputSchema.properties?.taskId?.type).toBe("string");

    for (const tool of [create, update, comment]) assertFlat(tool.inputSchema);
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
    expect(update.inputSchema.properties?.title?.description).toBe("Title, 1 to 160 characters");
    expect(update.inputSchema.properties?.reason?.description).toBe("Reason for change, 1 to 2000 characters");
    assertFlat(update.inputSchema);

    const context = await callTool(runToken, "get_task_context", { mode: "stage" });
    expect(context.rules?.editGuidance).toMatch(/update_task.*reason is required.*recorded automatically/);
    expect(context.rules?.canEditTask).toBe(true);
    expect(context.rules?.editableFields).toEqual(["title", "description", "acceptanceCriteria"]);
  });
});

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
