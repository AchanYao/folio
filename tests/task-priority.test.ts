import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FolioStore } from "../server/store/index.js";
import { ingestExternalEvent } from "../server/domain/events.js";
import { buildInbox } from "../server/domain/inbox.js";
import { presentTask } from "../server/api/present.js";
import { authed, boot, cleanup, login } from "./helpers.js";
import type { OpenedFolio } from "../server/open.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("task priority", () => {
  it("backfills a legacy database to none and keeps that default on insert", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "folio-task-priority-"));
    const filename = path.join(root, "desk.sqlite");
    const at = "2026-01-01T00:00:00.000Z";
    try {
      const initial = new FolioStore(filename);
      try {
        initial.tasks.insertProject({ id: "prj", name: "Project", summary: "", created_at: at, updated_at: at });
        initial.tasks.insertTask({
          id: "legacy", project_id: "prj", title: "旧任务", description: "", status: "backlog",
          owner_type: "human", owner_name: "Owner", owner_agent_key: null, reviewer_name: "Owner",
          next_action: "", acceptance_criteria: "", created_at: at, updated_at: at,
        });
      } finally { initial.close(); }
      const legacy = new Database(filename);
      try { legacy.exec("ALTER TABLE tasks DROP COLUMN priority"); } finally { legacy.close(); }
      const store = new FolioStore(filename);
      try {
        expect(presentTask(store.tasks.getTask("legacy")!).priority).toBe("none");
        store.tasks.insertTask({
          id: "fresh", project_id: "prj", title: "新任务", description: "", status: "backlog",
          owner_type: "human", owner_name: "Owner", owner_agent_key: null, reviewer_name: "Owner",
          next_action: "", acceptance_criteria: "", created_at: at, updated_at: at,
        });
        expect(store.tasks.getTask("fresh")?.priority).toBe("none");
      } finally { store.close(); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("stores the five ranks from human and admin writes, and rejects anything else", async () => {
    const desk = await start();
    const auth = await login(desk.app, desk.passphrase);
    const projectId = await createProject(desk, auth);
    const token = await issueToken(desk, auth);

    const omitted = await human(desk, auth, "POST", "/api/tasks", { projectId, title: "未标" });
    expect(omitted.status).toBe(201);
    const omittedBody = await json(omitted);
    const omittedTask = taskOf(omittedBody);
    expect(omittedTask.priority).toBe("none");

    const adminOmitted = await agent(desk, token, "POST", "/api/agent/v1/tasks", { projectId, title: "管理未标" });
    expect(adminOmitted.status).toBe(201);
    expect(taskOf(await json(adminOmitted)).priority).toBe("none");

    const created = toolJson(await rpc(desk, token, "tools/call", { name: "create_task", arguments: { projectId, title: "工具未标" } }));
    expect(created.task?.priority).toBe("none");

    for (const priority of ["urgent", "high", "medium", "low", "none"]) {
      const humanSet = await human(desk, auth, "PATCH", `/api/tasks/${omittedTask.id}`, { priority });
      expect(humanSet.status).toBe(200);
      expect(taskOf(await json(humanSet)).priority).toBe(priority);
      const adminSet = await agent(desk, token, "PATCH", `/api/agent/v1/tasks/${omittedTask.id}`, { priority });
      expect(adminSet.status).toBe(200);
      expect(taskOf(await json(adminSet)).priority).toBe(priority);
      const viaTool = toolJson(await rpc(desk, token, "tools/call", { name: "update_task", arguments: { taskId: omittedTask.id, priority } }));
      expect(viaTool.task?.priority).toBe(priority);
      expect((await load(desk, auth, omittedTask.id)).priority).toBe(priority);
    }

    const before = desk.store.tasks.getTask(omittedTask.id);
    const bad = await human(desk, auth, "POST", "/api/tasks", { projectId, title: "坏", priority: "URGENT" });
    expect(bad.status).toBe(400);
    expect(errorOf(await json(bad)).code).toBe("bad_priority");
    const english = await desk.app.request("http://localhost/api/tasks", authed(auth, {
      method: "POST",
      headers: { "x-folio-language": "en" },
      body: JSON.stringify({ projectId, title: "坏", priority: "" }),
    }));
    expect(english.status).toBe(400);
    expect(errorOf(await json(english)).message).toBe("Unknown priority.");
    const adminBad = await agent(desk, token, "PATCH", `/api/agent/v1/tasks/${omittedTask.id}`, { priority: null });
    expect(adminBad.status).toBe(400);
    expect(errorOf(await json(adminBad)).code).toBe("bad_priority");
    const toolBad = await rpc(desk, token, "tools/call", { name: "update_task", arguments: { taskId: omittedTask.id, priority: "critical" } });
    expect(toolStatus(toolBad)).toBe(400);
    expect(toolJson(toolBad).code).toBe("bad_priority");
    expect(desk.store.tasks.getTask(omittedTask.id)?.priority).toBe(before?.priority);
    expect(desk.store.tasks.listTasks({ projectId }).some((row) => row.title === "坏")).toBe(false);
  });

  it("changes only priority, keeps it after done or close, and does not reorder slots", async () => {
    const desk = await start();
    const auth = await login(desk.app, desk.passphrase);
    const projectId = await createProject(desk, auth);
    const token = await issueToken(desk, auth);
    const first = taskOf(await json(await human(desk, auth, "POST", "/api/tasks", { projectId, title: "先来", priority: "low" })));
    const second = taskOf(await json(await human(desk, auth, "POST", "/api/tasks", { projectId, title: "后来", priority: "none" })));
    const marked = await human(desk, auth, "PATCH", `/api/tasks/${first.id}`, { priority: "urgent" });
    expect(marked.status).toBe(200);
    const saved = taskOf(await json(marked));
    expect(saved).toMatchObject({
      priority: "urgent",
      status: first.status,
      workflowState: first.workflowState,
      currentStageId: first.currentStageId,
      currentRunId: first.currentRunId,
    });

    const now = "2026-02-01T00:00:00.000Z";
    const later = "2026-02-02T00:00:00.000Z";
    desk.store.tasks.updateTask(first.id, { workflow_state: "waiting_slot", priority: "low", updated_at: now });
    desk.store.tasks.updateTask(second.id, { workflow_state: "waiting_slot", priority: "urgent", updated_at: later });
    desk.store.db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run(now, first.id);
    desk.store.db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run(later, second.id);
    expect(desk.store.tasks.listTasksByWorkflow(projectId, "waiting_slot").map((row) => row.id)).toEqual([first.id, second.id]);

    const progress = await agent(desk, token, "POST", `/api/agent/v1/tasks/${second.id}/progress`, { note: "推进", priority: "low" });
    expect(progress.status).toBe(200);
    expect(desk.store.tasks.getTask(second.id)?.priority).toBe("urgent");
    const submitted = await agent(desk, token, "POST", `/api/agent/v1/tasks/${second.id}/submit`, { note: "提交", priority: "none" });
    expect(submitted.status).toBe(200);
    expect(desk.store.tasks.getTask(second.id)?.priority).toBe("urgent");
    expect(desk.store.tasks.getTask(second.id)?.status).toBe("awaiting_review");
    const accepted = await human(desk, auth, "POST", `/api/tasks/${second.id}/accept`, {});
    expect(accepted.status).toBe(200);
    expect(taskOf(await json(accepted)).priority).toBe("urgent");
    const editedDone = await human(desk, auth, "PATCH", `/api/tasks/${second.id}`, { priority: "low" });
    expect(editedDone.status).toBe(200);
    expect(taskOf(await json(editedDone)).priority).toBe("low");

    const closed = await human(desk, auth, "POST", `/api/tasks/${first.id}/close`, { reason: "不做了" });
    expect(closed.status).toBe(200);
    expect(desk.store.tasks.getTask(first.id)?.priority).toBe("low");
    const refused = await agent(desk, token, "PATCH", `/api/agent/v1/tasks/${first.id}`, { priority: "urgent" });
    expect(refused.status).toBe(409);
    expect(errorOf(await json(refused)).code).toBe("task_closed");
    expect(desk.store.tasks.getTask(first.id)?.priority).toBe("low");
  });

  it("orders inbox items by task priority and filters tasks by priority", async () => {
    const desk = await start();
    const auth = await login(desk.app, desk.passphrase);
    const projectId = await createProject(desk, auth);
    const token = await issueToken(desk, auth);
    const early = "2026-03-01T00:00:00.000Z";
    const late = "2026-03-02T00:00:00.000Z";
    const low = taskOf(await json(await human(desk, auth, "POST", "/api/tasks", { projectId, title: "低", priority: "low" })));
    const urgent = taskOf(await json(await human(desk, auth, "POST", "/api/tasks", { projectId, title: "急", priority: "urgent" })));
    desk.store.tasks.updateTask(low.id, { status: "awaiting_review", priority: "low", updated_at: early });
    desk.store.tasks.updateTask(urgent.id, { status: "awaiting_review", priority: "urgent", updated_at: late });
    expect(buildInbox(desk.store).map((item) => [item.taskId, item.priority])).toEqual([
      [urgent.id, "urgent"],
      [low.id, "low"],
    ]);
    desk.store.db.prepare("UPDATE tasks SET priority = ? WHERE id = ?").run("urgent", low.id);
    desk.store.db.prepare("UPDATE tasks SET priority = ? WHERE id = ?").run("none", urgent.id);
    expect(buildInbox(desk.store).map((item) => [item.taskId, item.priority])).toEqual([
      [low.id, "urgent"],
      [urgent.id, "none"],
    ]);

    const humanHigh = await human(desk, auth, "GET", "/api/tasks?priority=low");
    expect(humanHigh.status).toBe(200);
    expect(tasksOf(await json(humanHigh)).map((task) => task.id)).toEqual([]);
    const humanUrgent = await human(desk, auth, "GET", "/api/tasks?priority=urgent");
    expect(tasksOf(await json(humanUrgent)).map((task) => task.id)).toEqual([low.id]);
    const all = await human(desk, auth, "GET", "/api/tasks?priority=");
    expect(tasksOf(await json(all)).map((task) => task.id).sort()).toEqual([low.id, urgent.id].sort());
    const bad = await human(desk, auth, "GET", "/api/tasks?priority=critical");
    expect(bad.status).toBe(400);
    expect(errorOf(await json(bad)).code).toBe("bad_priority");

    const agentList = await agent(desk, token, "GET", `/api/agent/v1/tasks?priority=urgent&projectId=${projectId}`);
    expect(tasksOf(await json(agentList)).map((task) => task.id)).toEqual([low.id]);
    const listed = toolJson(await rpc(desk, token, "tools/call", { name: "list_tasks", arguments: { priority: "none", projectId } }));
    expect(listed.tasks?.map((task) => task.id)).toEqual([urgent.id]);
    expect(toolStatus(await rpc(desk, token, "tools/call", { name: "list_tasks", arguments: { priority: "nope" } }))).toBe(400);
  });

  it("returns priority from every context view", async () => {
    const desk = await start();
    const auth = await login(desk.app, desk.passphrase);
    const projectId = await createProject(desk, auth);
    const token = await issueToken(desk, auth);
    const task = taskOf(await json(await human(desk, auth, "POST", "/api/tasks", { projectId, title: "可读", priority: "medium" })));
    for (const suffix of ["", "?mode=stage", "?mode=full"]) {
      const response = await agent(desk, token, "GET", `/api/agent/v1/tasks/${task.id}/context${suffix}`);
      expect(response.status).toBe(200);
      expect(contextTask(await json(response)).priority).toBe("medium");
    }
    const viaTool = toolJson(await rpc(desk, token, "tools/call", { name: "get_task_context", arguments: { taskId: task.id, mode: "stage" } }));
    expect(viaTool.task?.priority).toBe("medium");
    const rules = viaTool.rules;
    expect(rules?.editableFields ?? []).not.toContain("priority");
  });

  it("routes on event priority but stores none, and a later event does not overwrite the task", async () => {
    const desk = await start();
    const auth = await login(desk.app, desk.passphrase);
    const general = await createProject(desk, auth, "综合");
    const urgentProject = await createProject(desk, auth, "紧急");
    const source = await human(desk, auth, "POST", "/api/event-sources", {
      name: "优先级",
      sourceType: "generic",
      webhookSecret: "route-secret",
      defaultProjectId: general,
      routingRules: [{
        match: { priorities: ["High"], payloadEquals: { "issue.team": "api" } },
        action: "create_or_update",
        projectId: urgentProject,
      }],
    });
    expect(source.status).toBe(201);
    const sourceId = sourceOf(await json(source)).id;
    const created = await ingestExternalEvent(desk.store, desk.engine, {
      sourceId,
      sourceType: "generic",
      externalKey: "card-1",
      deliveryId: "prio-1",
      eventType: "issue.opened",
      title: "紧急单",
      body: "",
      externalUrl: "",
      author: "",
      labels: [],
      priority: "High",
      projectId: null,
      templateId: null,
      autoStart: false,
      payload: { issue: { team: "api" }, priority: "Low" },
    });
    expect(created.task?.project_id).toBe(urgentProject);
    expect(created.task?.priority).toBe("none");
    const taskId = created.task?.id ?? "";
    expect((await human(desk, auth, "PATCH", `/api/tasks/${taskId}`, { priority: "high" })).status).toBe(200);
    const merged = await ingestExternalEvent(desk.store, desk.engine, {
      sourceId,
      sourceType: "generic",
      externalKey: "card-1",
      deliveryId: "prio-2",
      eventType: "issue.updated",
      title: "紧急单更新",
      body: "补充",
      externalUrl: "",
      author: "",
      labels: [],
      priority: "Low",
      projectId: null,
      templateId: null,
      autoStart: false,
      payload: {},
    });
    expect(merged.status).toBe("processed");
    expect(desk.store.tasks.getTask(taskId)?.priority).toBe("high");
  });
});

async function start() {
  const desk = await boot();
  opened.push(desk);
  return desk;
}

function human(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown) {
  return desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

function agent(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown) {
  return desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function rpc(desk: OpenedFolio, token: string, method: string, params: unknown) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return json(response);
}

async function createProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name = "项目") {
  const response = await human(desk, auth, "POST", "/api/projects", { name });
  expect(response.status).toBe(201);
  return projectOf(await json(response)).id;
}

async function issueToken(desk: OpenedFolio, auth: { cookie: string; csrf: string }) {
  const response = await human(desk, auth, "POST", "/api/tokens", { name: "管理" });
  expect(response.status).toBe(201);
  return textField(await json(response), "secret");
}

async function load(desk: OpenedFolio, auth: { cookie: string; csrf: string }, id: string) {
  const response = await human(desk, auth, "GET", `/api/tasks/${id}`);
  expect(response.status).toBe(200);
  return taskOf(await json(response));
}

async function json(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("expected object");
  return body as Record<string, unknown>;
}

function taskOf(body: Record<string, unknown>): { id: string; priority: string; status: string; workflowState: string; currentStageId: string | null; currentRunId: string | null; projectId: string } {
  const task = body.task;
  if (!task || typeof task !== "object" || Array.isArray(task)) throw new Error("missing task");
  return {
    id: textField(task, "id"),
    priority: textField(task, "priority"),
    status: textField(task, "status"),
    workflowState: textField(task, "workflowState"),
    currentStageId: nullableText(task, "currentStageId"),
    currentRunId: nullableText(task, "currentRunId"),
    projectId: textField(task, "projectId"),
  };
}

function tasksOf(body: Record<string, unknown>) {
  const tasks = body.tasks;
  if (!Array.isArray(tasks)) throw new Error("missing tasks");
  return tasks.map((task) => {
    if (!task || typeof task !== "object" || Array.isArray(task)) throw new Error("bad task");
    return { id: textField(task, "id"), priority: textField(task, "priority") };
  });
}

function errorOf(body: Record<string, unknown>) {
  const error = body.error;
  if (!error || typeof error !== "object" || Array.isArray(error)) throw new Error("missing error");
  return { code: textField(error, "code"), message: textField(error, "message") };
}

function projectOf(body: Record<string, unknown>) {
  const project = body.project;
  if (!project || typeof project !== "object" || Array.isArray(project)) throw new Error("missing project");
  return { id: textField(project, "id") };
}

function sourceOf(body: Record<string, unknown>) {
  const source = body.source;
  if (!source || typeof source !== "object" || Array.isArray(source)) throw new Error("missing source");
  return { id: textField(source, "id") };
}

function contextTask(body: Record<string, unknown>) {
  const task = body.task;
  if (!task || typeof task !== "object" || Array.isArray(task)) throw new Error("missing task");
  return { priority: textField(task, "priority") };
}

function toolJson(body: Record<string, unknown>) {
  const result = body.result;
  if (!result || typeof result !== "object" || Array.isArray(result) || !("content" in result)) {
    const error = body.error;
    if (error && typeof error === "object" && !Array.isArray(error) && "message" in error && typeof error.message === "string") {
      return JSON.parse(error.message) as ToolBody;
    }
    throw new Error("missing tool result");
  }
  const content = result.content;
  if (!Array.isArray(content) || !content[0] || typeof content[0] !== "object" || !("text" in content[0]) || typeof content[0].text !== "string") {
    throw new Error("missing tool text");
  }
  return JSON.parse(content[0].text) as ToolBody;
}

function toolStatus(body: Record<string, unknown>): number {
  const result = body.result;
  if (!result || typeof result !== "object" || Array.isArray(result) || !("isError" in result) || result.isError !== true) return 200;
  const parsed = toolJson(body);
  return typeof parsed.status === "number" ? parsed.status : 500;
}

type ToolBody = {
  status?: number;
  code?: string;
  task?: { priority?: string };
  tasks?: Array<{ id: string }>;
  rules?: { editableFields?: string[] };
};

function textField(value: object, key: string): string {
  if (!(key in value)) throw new Error(`missing ${key}`);
  const field = value[key as keyof typeof value];
  if (typeof field !== "string") throw new Error(`bad ${key}`);
  return field;
}

function nullableText(value: object, key: string): string | null {
  if (!(key in value)) throw new Error(`missing ${key}`);
  const field = value[key as keyof typeof value];
  if (field === null) return null;
  if (typeof field !== "string") throw new Error(`bad ${key}`);
  return field;
}
