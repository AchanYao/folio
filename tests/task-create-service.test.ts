import { afterEach, describe, expect, it, vi } from "vitest";
import { HUMAN_ACTOR_NAME } from "@shared/human-identity.js";
import type { OpenedFolio } from "../server/open.js";
import type { FolioStore } from "../server/store/index.js";
import type { WorkflowStageInput } from "../server/store/templates.js";
import { authed, boot, cleanup, login } from "./helpers.js";

const STAMP = "2026-08-15T03:04:05.000Z";
const EARLIER = "2026-08-15T02:14:05.000Z";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  vi.useRealTimers();
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("unified task creation", () => {
  it("stores the same task, created activity, and project timestamp from every entry", async () => {
    const desk = await open();
    const auth = await login(desk.app, desk.passphrase);
    insertTemplate(desk.store, "tpl_same");
    const token = await issueAdmin(desk, auth, "管家");
    const input = {
      title: "同一张单",
      description: "说明正文",
      status: "blocked",
      priority: "high",
      ownerName: "负责人甲",
      reviewerName: "验收人乙",
      nextAction: "先核对字段",
      acceptanceCriteria: "三个入口一致",
      templateId: "tpl_same",
      worktreeEnabled: false,
      worktreeBase: "/repo/same",
    };

    const humanProject = await agedProject(desk, auth, "人入口");
    const adminProject = await agedProject(desk, auth, "管理入口");
    const toolProject = await agedProject(desk, auth, "工具入口");
    const human = await createHuman(desk, auth, { ...input, projectId: humanProject });
    const admin = await createAdmin(desk, token, { ...input, projectId: adminProject });
    const tool = await createTool(desk, token, { ...input, projectId: toolProject });

    expect(human.status).toBe(201);
    expect(admin.status).toBe(201);
    expect(tool.status).toBe(200);
    expect(Object.keys(human.body).sort()).toEqual(["task"]);
    expect(Object.keys(admin.body).sort()).toEqual(["started", "task"]);
    expect(admin.body.started).toBe(false);
    expect(Object.keys(tool.body).sort()).toEqual(["started", "task"]);
    expect(tool.body.started).toBe(false);

    const humanTask = taskOf(human.body);
    const adminTask = taskOf(admin.body);
    const toolTask = taskOf(tool.body);
    const card = {
      title: "同一张单",
      description: "说明正文",
      status: "blocked",
      priority: "high",
      ownerType: "human",
      ownerName: "负责人甲",
      reviewerName: "验收人乙",
      nextAction: "先核对字段",
      acceptanceCriteria: "三个入口一致",
      templateId: "tpl_same",
      worktreeEnabled: false,
      worktreeBase: "/repo/same",
      createdAt: STAMP,
      updatedAt: STAMP,
      workflowState: "idle",
    };
    expect(humanTask).toMatchObject(card);
    expect(adminTask).toMatchObject(card);
    expect(toolTask).toMatchObject(card);

    const humanRow = stored(desk.store, humanTask.id);
    const adminRow = stored(desk.store, adminTask.id);
    const toolRow = stored(desk.store, toolTask.id);
    expect(withoutIdentity(adminRow)).toEqual(withoutIdentity(humanRow));
    expect(withoutIdentity(toolRow)).toEqual(withoutIdentity(humanRow));
    expect(desk.store.workflow.taskHasStages(humanTask.id)).toBe(false);
    expect(desk.store.workflow.taskHasStages(adminTask.id)).toBe(false);
    expect(desk.store.workflow.taskHasStages(toolTask.id)).toBe(false);

    expect(createdActivity(desk.store, humanTask.id)).toEqual({
      actor_type: "human",
      actor_name: HUMAN_ACTOR_NAME,
      kind: "created",
      body: "建立了任务。",
      created_at: STAMP,
    });
    expect(createdActivity(desk.store, adminTask.id)).toEqual({
      actor_type: "agent",
      actor_name: "管家",
      kind: "created",
      body: "建立了任务。",
      created_at: STAMP,
    });
    expect(createdActivity(desk.store, toolTask.id)).toEqual(createdActivity(desk.store, adminTask.id));

    for (const projectId of [humanProject, adminProject, toolProject]) {
      expect(desk.store.tasks.getProject(projectId)).toMatchObject({ summary: "保持简介", updated_at: STAMP });
    }
  });

  it("defaults the owner and reviewer to the entry actor when they are omitted", async () => {
    const desk = await open();
    const auth = await login(desk.app, desk.passphrase);
    const token = await issueAdmin(desk, auth, "管家");
    const humanProject = await agedProject(desk, auth, "人默认");
    const adminProject = await agedProject(desk, auth, "管理默认");
    const toolProject = await agedProject(desk, auth, "工具默认");

    const human = await createHuman(desk, auth, { projectId: humanProject, title: "只写标题" });
    const admin = await createAdmin(desk, token, { projectId: adminProject, title: "只写标题" });
    const tool = await createTool(desk, token, { projectId: toolProject, title: "只写标题" });
    const humanRow = stored(desk.store, taskOf(human.body).id);
    const adminRow = stored(desk.store, taskOf(admin.body).id);
    const toolRow = stored(desk.store, taskOf(tool.body).id);

    expect(humanRow).toMatchObject({ owner_name: HUMAN_ACTOR_NAME, reviewer_name: HUMAN_ACTOR_NAME, priority: "none", status: "backlog" });
    expect(adminRow).toMatchObject({ owner_name: "管家", reviewer_name: "管家", priority: "none", status: "backlog" });
    expect(toolRow).toMatchObject({ owner_name: "管家", reviewer_name: "管家" });
    expect(withoutActorDefaults(adminRow)).toEqual(withoutActorDefaults(humanRow));
    expect(withoutActorDefaults(toolRow)).toEqual(withoutActorDefaults(humanRow));
    expect(createdActivity(desk.store, taskOf(human.body).id).actor_type).toBe("human");
    expect(createdActivity(desk.store, taskOf(admin.body).id).actor_name).toBe("管家");
    expect(createdActivity(desk.store, taskOf(tool.body).id).actor_type).toBe("agent");
  });

  it("rejects the same invalid create input from every entry and writes nothing", async () => {
    const desk = await open();
    const auth = await login(desk.app, desk.passphrase);
    const token = await issueAdmin(desk, auth, "管家");
    const projectId = await agedProject(desk, auth, "校验");
    const cases = [
      {
        name: "missing project before status",
        body: { projectId: "prj_missing", title: "坏项目", status: "done", priority: "high" },
        status: 400,
        code: "bad_project",
        message: "请选择一个项目。",
        agentMessage: "Select a project.",
      },
      {
        name: "done status before priority",
        body: { projectId, title: "直接完成", status: "done", priority: "nope" },
        status: 403,
        code: "human_accept_required",
        message: "完成只能由人在待验收时点验收通过。",
        agentMessage: "Only a human can mark a task done by accepting it while it awaits acceptance.",
      },
      {
        name: "priority before template",
        body: { projectId, title: "坏优先级", status: "blocked", priority: "URGENT", templateId: "tpl_missing" },
        status: 400,
        code: "bad_priority",
        message: "不认识的优先级。",
        agentMessage: "Unknown priority.",
      },
      {
        name: "missing template",
        body: { projectId, title: "坏模板", templateId: "tpl_missing" },
        status: 400,
        code: "bad_template",
        message: "流程模板不存在或已删除，请重新选择。",
        agentMessage: "The workflow template does not exist or was deleted. Choose another template.",
      },
    ];

    for (const item of cases) {
      const before = counts(desk.store);
      const human = await createHuman(desk, auth, item.body);
      const admin = await createAdmin(desk, token, item.body);
      const tool = await createTool(desk, token, item.body);
      expect(failureOf(human.status, human.body), item.name).toEqual({ status: item.status, code: item.code, message: item.message });
      expect(failureOf(admin.status, admin.body), item.name).toEqual({ status: item.status, code: item.code, message: item.agentMessage });
      expect(failureOf(tool.status, tool.body), item.name).toEqual({ status: item.status, code: item.code, message: item.agentMessage });
      expect(counts(desk.store), item.name).toEqual(before);
      expect(desk.store.tasks.getProject(projectId)?.updated_at, item.name).toBe(EARLIER);
    }

    const english = await createHuman(desk, auth, { projectId, title: "英文完成", status: "done" }, "en");
    expect(failureOf(english.status, english.body)).toEqual({
      status: 403,
      code: "human_accept_required",
      message: "Only a human can mark a task done by accepting it while it awaits acceptance.",
    });
    const agentEnglish = await createAdmin(desk, token, { projectId, title: "代理仍中文", status: "done" }, "en");
    expect(failureOf(agentEnglish.status, agentEnglish.body).message).toBe("Only a human can mark a task done by accepting it while it awaits acceptance.");
    expect(desk.store.tasks.listTasks({ projectId })).toEqual([]);
  });
});

async function open() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(STAMP));
  const desk = await boot();
  opened.push(desk);
  return desk;
}

async function agedProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string): Promise<string> {
  const response = await post(desk, auth, "/api/projects", { name });
  expect(response.status).toBe(201);
  const id = projectIdOf(await response.json());
  const project = desk.store.tasks.getProject(id);
  if (!project) throw new Error("missing project");
  desk.store.tasks.updateProject(id, { name: project.name, summary: "保持简介", updated_at: EARLIER });
  return id;
}

function insertTemplate(store: FolioStore, id: string): void {
  const stage: WorkflowStageInput = {
    position: 0,
    name: "做",
    kind: "agent",
    prompt_template: "",
    connection_id: null,
    cwd: null,
    provider: null,
    mode_id: null,
    thinking_option_id: null,
    model_candidates_json: "[]",
    isolate_workspace: 0,
    delay_seconds: null,
    wait_until: null,
    wait_until_time: null,
    wait_timezone: null,
    auto_advance: 1,
    default_reject_position: null,
    allow_agent_edit_task: 0,
    allow_agent_edit_future_stages: 0,
  };
  store.templates.insertWorkflowTemplate({
    id,
    name: id,
    description: "",
    catalog_connection_id: null,
    max_rejects: 9,
    reject_limit_prompt: "不要套用",
    archive_agent_on_stage_deliver: 0,
    archive_workspace_on_workflow_complete: 0,
    reuse_stage_agent: 0,
    created_at: STAMP,
    updated_at: STAMP,
  }, [stage]);
}

async function issueAdmin(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string): Promise<string> {
  const response = await post(desk, auth, "/api/tokens", { name });
  expect(response.status).toBe(201);
  const body = await response.json();
  if (!body || typeof body !== "object" || !("secret" in body) || typeof body.secret !== "string") throw new Error("missing token");
  return body.secret;
}

function post(desk: OpenedFolio, auth: { cookie: string; csrf: string }, pathname: string, body: unknown, language?: "en"): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method: "POST",
    headers: language ? { "x-folio-language": language } : undefined,
    body: JSON.stringify(body),
  })));
}

async function createHuman(desk: OpenedFolio, auth: { cookie: string; csrf: string }, body: Record<string, unknown>, language?: "en") {
  const response = await post(desk, auth, "/api/tasks", body, language);
  return { status: response.status, body: await objectBody(response) };
}

async function createAdmin(desk: OpenedFolio, token: string, body: Record<string, unknown>, language?: "en") {
  const response = await desk.app.request("http://localhost/api/agent/v1/tasks", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(language ? { "x-folio-language": language } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await objectBody(response) };
}

async function createTool(desk: OpenedFolio, token: string, body: Record<string, unknown>) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_task", arguments: body } }),
  });
  const rpc = await objectBody(response);
  return { status: response.status, body: toolBody(rpc) };
}

async function objectBody(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("expected object");
  return body as Record<string, unknown>;
}

function toolBody(body: Record<string, unknown>): Record<string, unknown> {
  const result = body.result;
  if (!result || typeof result !== "object" || Array.isArray(result) || !("content" in result)) throw new Error("missing tool result");
  const content = result.content;
  if (!Array.isArray(content) || !content[0] || typeof content[0] !== "object" || !("text" in content[0]) || typeof content[0].text !== "string") {
    throw new Error("missing tool text");
  }
  const parsed: unknown = JSON.parse(content[0].text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("bad tool json");
  if ("isError" in result && result.isError === true) return parsed as Record<string, unknown>;
  return parsed as Record<string, unknown>;
}

function taskOf(body: Record<string, unknown>): { id: string } {
  const task = body.task;
  if (!task || typeof task !== "object" || Array.isArray(task) || !("id" in task) || typeof task.id !== "string") throw new Error("missing task");
  return task as { id: string };
}

function projectIdOf(body: unknown): string {
  if (!body || typeof body !== "object" || !("project" in body)) throw new Error("missing project");
  const project = body.project;
  if (!project || typeof project !== "object" || !("id" in project) || typeof project.id !== "string") throw new Error("missing project id");
  return project.id;
}

function stored(store: FolioStore, id: string): Record<string, unknown> {
  const row = store.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
  if (!row || typeof row !== "object") throw new Error("missing task row");
  return row as Record<string, unknown>;
}

function withoutIdentity(row: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...row };
  delete copy.id;
  delete copy.project_id;
  return copy;
}

function withoutActorDefaults(row: Record<string, unknown>): Record<string, unknown> {
  const copy = withoutIdentity(row);
  delete copy.owner_name;
  delete copy.reviewer_name;
  return copy;
}

function createdActivity(store: FolioStore, taskId: string) {
  const rows = store.collaboration.listActivity(taskId);
  expect(rows).toHaveLength(1);
  const row = rows[0];
  if (!row) throw new Error("missing activity");
  return {
    actor_type: row.actor_type,
    actor_name: row.actor_name,
    kind: row.kind,
    body: row.body,
    created_at: row.created_at,
  };
}

function counts(store: FolioStore): { tasks: number; activity: number } {
  const tasks = store.db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number };
  const activity = store.db.prepare("SELECT COUNT(*) AS n FROM activity").get() as { n: number };
  return { tasks: tasks.n, activity: activity.n };
}

function failureOf(status: number, body: Record<string, unknown>): { status: number; code: string; message: string } {
  if ("error" in body) {
    const error = body.error;
    if (!error || typeof error !== "object" || Array.isArray(error)) throw new Error("missing error");
    return { status, code: textField(error, "code"), message: textField(error, "message") };
  }
  return { status: numberField(body, "status"), code: textField(body, "code"), message: textField(body, "message") };
}

function textField(value: object, key: string): string {
  if (!(key in value)) throw new Error(`missing ${key}`);
  const field = value[key as keyof typeof value];
  if (typeof field !== "string") throw new Error(`bad ${key}`);
  return field;
}

function numberField(value: object, key: string): number {
  if (!(key in value)) throw new Error(`missing ${key}`);
  const field = value[key as keyof typeof value];
  if (typeof field !== "number") throw new Error(`bad ${key}`);
  return field;
}
