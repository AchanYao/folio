import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { TaskStatus, WorkflowState } from "../shared/vocab.js";
import { FolioStore } from "../server/store/index.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { activeRunningTaskCount, authed, bindTaskSnapshot, catalogConnectionFor, cleanup, FakeSession, fixturePassphrase, login, setProjectConcurrencyPool } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("delay stages count as awaiting acceptance", () => {
  it("puts a started delay and a delivered delay into awaiting acceptance, the counts, and the status filter, but not the inbox", async () => {
    const clock = new Date("2026-06-01T00:00:00.000Z");
    const { desk, auth } = await boot(new FakeSession(), () => clock);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "观察", connectionId, 0);
    const firstDelay = await makeTemplate(desk, auth, [
      delayStage({ name: "观察窗", position: 0, delaySeconds: 3600 }),
      stage("收尾", "agent", 1),
    ]);
    const afterAgent = await makeTemplate(desk, auth, [
      stage("开发", "agent", 0),
      delayStage({ name: "冷却", position: 1, delaySeconds: 3600 }),
    ]);
    const started = await makeTask(desk, auth, project, "首段定时", firstDelay);
    const delivered = await makeTask(desk, auth, project, "交付后定时", afterAgent);

    expect((await json(desk, auth, "POST", `/api/tasks/${started}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${delivered}/start`, {})).status).toBe(200);
    const runId = desk.store.tasks.getTask(delivered)?.current_run_id ?? "";
    await desk.engine.deliverStage(delivered, runId, { kind: "agent", name: "开发", stageRunId: runId }, { summary: "开发完" });

    for (const taskId of [started, delivered]) {
      expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "awaiting_review", workflow_state: "waiting_timer" });
    }
    expect(activeRunningTaskCount(desk.store, project)).toBe(0);
    const counts = await projectCounts(desk, auth, project);
    expect(counts).toMatchObject({ awaiting_review: 2, in_progress: 0 });
    expect((await taskIds(desk, auth, project, "awaiting_review")).sort()).toEqual([delivered, started].sort());
    expect(await taskIds(desk, auth, project, "in_progress")).toEqual([]);
    const inbox = await inboxItems(desk, auth);
    expect(inbox.filter((item) => item.taskId === started || item.taskId === delivered)).toEqual([]);
  });

  it("restores in progress after a delay ends into an agent, a full slot, or a predecessor, and completes a trailing delay", async () => {
    let clock = new Date("2026-06-01T00:00:00.000Z");
    const session = new FakeSession();
    const { desk, auth } = await boot(session, () => clock);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "离开定时", connectionId, 1);
    const skipId = await makeTemplate(desk, auth, [
      stage("先做", "agent", 0),
      delayStage({ name: "可跳过", position: 1, delaySeconds: 3600 }),
      stage("审查", "agent", 2),
    ]);
    const queuedId = await makeTemplate(desk, auth, [
      delayStage({ name: "排队前", position: 0, delaySeconds: 60 }),
      stage("排队后", "agent", 1),
    ]);
    const blockedId = await makeTemplate(desk, auth, [
      delayStage({ name: "等上游", position: 0, delaySeconds: 3600 }),
      stage("下游", "agent", 1),
    ]);
    const trailingId = await makeTemplate(desk, auth, [
      delayStage({ name: "末段", position: 0, delaySeconds: 60 }),
    ]);

    const skip = await makeTask(desk, auth, project, "提前跳过", skipId);
    expect((await json(desk, auth, "POST", `/api/tasks/${skip}/start`, {})).status).toBe(200);
    const firstRun = desk.store.tasks.getTask(skip)?.current_run_id ?? "";
    await desk.engine.deliverStage(skip, firstRun, { kind: "agent", name: "先做", stageRunId: firstRun }, { summary: "先做完" });
    expect(desk.store.tasks.getTask(skip)).toMatchObject({ status: "awaiting_review", workflow_state: "waiting_timer" });
    expect((await approve(desk, auth, skip)).status).toBe(200);
    expect(desk.store.tasks.getTask(skip)).toMatchObject({
      status: "in_progress",
      workflow_state: "running",
      current_stage_id: stageId(desk, skip, "审查"),
    });

    const queued = await makeTask(desk, auth, project, "满槽后续", queuedId);
    expect((await json(desk, auth, "POST", `/api/tasks/${queued}/start`, {})).status).toBe(200);
    expect(desk.store.tasks.getTask(queued)).toMatchObject({ status: "awaiting_review", workflow_state: "waiting_timer" });

    const waiting = await makeTask(desk, auth, project, "有前置", blockedId);
    expect((await json(desk, auth, "POST", `/api/tasks/${waiting}/start`, {})).status).toBe(200);
    const upstream = await makeTask(desk, auth, project, "上游", trailingId);
    expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/links`, { targetTaskId: waiting, relation: "blocks" })).status).toBe(201);
    expect((await approve(desk, auth, waiting)).status).toBe(200);
    expect(desk.store.tasks.getTask(waiting)).toMatchObject({
      status: "in_progress",
      workflow_state: "waiting_dependencies",
      current_run_id: null,
      current_stage_id: stageId(desk, waiting, "下游"),
    });

    const trailing = await makeTask(desk, auth, project, "到点结单", trailingId);
    expect((await json(desk, auth, "POST", `/api/tasks/${trailing}/start`, {})).status).toBe(200);
    expect(desk.store.tasks.getTask(trailing)).toMatchObject({ status: "awaiting_review", workflow_state: "waiting_timer" });

    clock = new Date("2026-06-01T00:01:00.000Z");
    await desk.engine.processDueTimers(clock);
    expect(desk.store.tasks.getTask(queued)).toMatchObject({
      status: "in_progress",
      workflow_state: "waiting_slot",
      current_stage_id: stageId(desk, queued, "排队后"),
    });
    expect(desk.store.tasks.getTask(trailing)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
    expect(desk.store.tasks.getTask(skip)?.workflow_state).toBe("running");
    const inbox = await inboxItems(desk, auth);
    expect(inbox.filter((item) => [queued, waiting, trailing, skip].includes(item.taskId))).toEqual([]);
    expect(session.creates.some((create) => create.options.env?.FOLIO_TASK_ID === queued)).toBe(false);
  });

  it("restores in progress when a delay is sent back into a full agent slot and stays out of the inbox", async () => {
    const clock = new Date("2026-06-01T00:00:00.000Z");
    const { desk, auth } = await boot(new FakeSession(), () => clock);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "打回", connectionId, 1);
    const mainId = await makeTemplate(desk, auth, [
      stage("开发", "agent", 0),
      delayStage({ name: "观察", position: 1, delaySeconds: 3600 }),
    ]);
    const fillerId = await makeTemplate(desk, auth, [stage("占槽", "agent", 0)]);
    const main = await makeTask(desk, auth, project, "观察中", mainId);
    expect((await json(desk, auth, "POST", `/api/tasks/${main}/start`, {})).status).toBe(200);
    const runId = desk.store.tasks.getTask(main)?.current_run_id ?? "";
    await desk.engine.deliverStage(main, runId, { kind: "agent", name: "开发", stageRunId: runId }, { summary: "先观察" });
    expect(desk.store.tasks.getTask(main)).toMatchObject({ status: "awaiting_review", workflow_state: "waiting_timer" });

    const filler = await makeTask(desk, auth, project, "占着槽", fillerId);
    expect((await json(desk, auth, "POST", `/api/tasks/${filler}/start`, {})).status).toBe(200);
    expect(desk.store.tasks.getTask(filler)?.workflow_state).toBe("running");

    const current = desk.store.tasks.getTask(main)!;
    const rejected = await json(desk, auth, "POST", `/api/tasks/${main}/stages/${current.current_stage_id}/reject`, {
      reason: "观察期打回重做",
      targetStageId: stageId(desk, main, "开发"),
      expectedRunId: current.current_run_id,
    });
    expect(rejected.status).toBe(200);
    expect(desk.store.tasks.getTask(main)).toMatchObject({
      status: "in_progress",
      workflow_state: "waiting_slot",
      current_run_id: null,
      current_stage_id: stageId(desk, main, "开发"),
    });
    expect((await inboxItems(desk, auth)).some((item) => item.taskId === main)).toBe(false);
  });

  it("keeps a human block through a delay, shows blocked in the inbox, and continues after the block is cleared", async () => {
    let clock = new Date("2026-06-01T00:00:00.000Z");
    const { desk, auth } = await boot(new FakeSession(), () => clock);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "受阻", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [
      stage("先做", "agent", 0),
      delayStage({ name: "到点", position: 1, delaySeconds: 60 }),
      stage("再做", "agent", 2),
    ]);
    const taskId = await makeTask(desk, auth, project, "受阻后继续", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "blocked" })).status).toBe(200);
    const runId = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    await desk.engine.deliverStage(taskId, runId, { kind: "agent", name: "先做", stageRunId: runId }, { summary: "先做完" });
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "blocked", workflow_state: "waiting_timer" });
    const whileBlocked = await inboxItems(desk, auth);
    expect(whileBlocked.some((item) => item.taskId === taskId && item.reason === "blocked")).toBe(true);
    expect(whileBlocked.some((item) => item.taskId === taskId && item.reason === "awaiting_review")).toBe(false);

    expect((await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "in_progress" })).status).toBe(200);
    clock = new Date("2026-06-01T00:01:00.000Z");
    await desk.engine.processDueTimers(clock);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "in_progress",
      workflow_state: "running",
      current_stage_id: stageId(desk, taskId, "再做"),
    });
    expect((await inboxItems(desk, auth)).some((item) => item.taskId === taskId)).toBe(false);
  });
});

describe("legacy waiting timers", () => {
  it("moves in-progress timers to awaiting acceptance on startup and leaves blocked timers alone", () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-delay-status-"));
    const file = path.join(root, "desk.sqlite");
    try {
      const store = new FolioStore(file);
      store.tasks.insertProject({ id: "prj_old", name: "旧", summary: "", created_at: "t0", updated_at: "t0" });
      legacyTask(store, "tsk_progress", "in_progress", "waiting_timer");
      legacyTask(store, "tsk_blocked", "blocked", "waiting_timer");
      legacyTask(store, "tsk_done", "done", "waiting_timer");
      legacyTask(store, "tsk_running", "in_progress", "running");
      store.close();

      const migrated = new FolioStore(file);
      expect(migrated.tasks.getTask("tsk_progress")).toMatchObject({ status: "awaiting_review", workflow_state: "waiting_timer" });
      expect(migrated.tasks.getTask("tsk_blocked")).toMatchObject({ status: "blocked", workflow_state: "waiting_timer" });
      expect(migrated.tasks.getTask("tsk_done")).toMatchObject({ status: "done", workflow_state: "waiting_timer" });
      expect(migrated.tasks.getTask("tsk_running")).toMatchObject({ status: "in_progress", workflow_state: "running" });
      migrated.close();

      const again = new FolioStore(file);
      expect(again.tasks.getTask("tsk_progress")?.status).toBe("awaiting_review");
      expect(again.tasks.getTask("tsk_blocked")?.status).toBe("blocked");
      again.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function legacyTask(store: FolioStore, id: string, status: TaskStatus, workflow: WorkflowState) {
  store.tasks.insertTask({
    id,
    project_id: "prj_old",
    title: id,
    description: "",
    status,
    owner_type: "human",
    owner_name: "人",
    owner_agent_key: null,
    reviewer_name: "人",
    next_action: "",
    acceptance_criteria: "",
    created_at: "t0",
    updated_at: "t0",
    workflow_state: workflow,
  });
}

function stageId(desk: OpenedFolio, taskId: string, name: string): string {
  const stage = desk.store.workflow.listTaskStages(taskId).find((item) => item.name === name);
  if (!stage) throw new Error(`missing stage ${name}`);
  return stage.id;
}

async function approve(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string): Promise<Response> {
  const task = desk.store.tasks.getTask(taskId);
  if (!task?.current_stage_id || !task.current_run_id) throw new Error(`task ${taskId} has no current delay run`);
  return json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${task.current_stage_id}/approve`, {
    summary: "提前跳过",
    expectedRunId: task.current_run_id,
  });
}

async function projectCounts(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string) {
  const body = await (await desk.app.request("http://localhost/api/projects", authed(auth))).json();
  const project = objectList(body, "projects").find((item) => idOf(item) === projectId);
  if (!project) throw new Error(`missing project ${projectId}`);
  return countsOf(project);
}

async function taskIds(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, status: string): Promise<string[]> {
  const response = await desk.app.request(`http://localhost/api/tasks?projectId=${projectId}&status=${status}`, authed(auth));
  expect(response.status).toBe(200);
  return objectList(await response.json(), "tasks").map((task) => idOf(task));
}

async function inboxItems(desk: OpenedFolio, auth: { cookie: string; csrf: string }) {
  const body = await (await desk.app.request("http://localhost/api/inbox", authed(auth))).json();
  return objectList(body, "items").map((item) => inboxRow(item));
}

function objectList(value: unknown, key: "projects" | "tasks" | "items"): unknown[] {
  if (typeof value !== "object" || value === null) throw new Error("expected object");
  const field = key === "projects" && "projects" in value ? value.projects
    : key === "tasks" && "tasks" in value ? value.tasks
    : key === "items" && "items" in value ? value.items
    : undefined;
  if (!Array.isArray(field)) throw new Error(`bad ${key}`);
  return field;
}

function idOf(value: unknown): string {
  if (typeof value !== "object" || value === null || !("id" in value)) throw new Error("missing id");
  const id = value.id;
  if (typeof id !== "string" || id === "") throw new Error("bad id");
  return id;
}

function countsOf(value: unknown): object {
  if (typeof value !== "object" || value === null || !("counts" in value)) throw new Error("missing counts");
  const counts = value.counts;
  if (typeof counts !== "object" || counts === null || Array.isArray(counts)) throw new Error("bad counts");
  return counts;
}

function inboxRow(value: unknown): { taskId: string; reason: string } {
  if (typeof value !== "object" || value === null || !("taskId" in value) || !("reason" in value)) {
    throw new Error("inbox item missing");
  }
  const taskId = value.taskId;
  const reason = value.reason;
  if (typeof taskId !== "string" || typeof reason !== "string") throw new Error("inbox item missing");
  return { taskId, reason };
}

function childId(value: unknown, child: "connection" | "project" | "template" | "task"): string {
  if (typeof value !== "object" || value === null) throw new Error("expected object");
  const holder = child === "connection" && "connection" in value ? value.connection
    : child === "project" && "project" in value ? value.project
    : child === "template" && "template" in value ? value.template
    : child === "task" && "task" in value ? value.task
    : undefined;
  return idOf(holder);
}

function delayStage(patch: { position: number; name: string; delaySeconds: number }) {
  return { name: patch.name, kind: "delay" as const, position: patch.position, promptTemplate: "", delaySeconds: patch.delaySeconds };
}

function stage(name: string, kind: "agent", position: number) {
  return {
    name,
    kind,
    position,
    promptTemplate: `${name}角色`,
    modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
    autoAdvance: true,
    isolateWorkspace: false,
  };
}

async function boot(session: FakeSession, now: () => Date) {
  session.holdWaits = true;
  const root = await mkdtemp(path.join(tmpdir(), "folio-delay-review-"));
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk"), FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 30, now, timerPollMs: 0 },
  );
  const passphrase = fixturePassphrase(desk.store);
  opened.push({ root, close: () => desk.close() });
  const auth = await login(desk.app, passphrase);
  return { desk, auth };
}

async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const id = childId(await created.json(), "connection");
  expect((await json(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string, connectionId: string, maxConcurrency: number) {
  const response = await json(desk, auth, "POST", "/api/projects", {
    name,
    defaultConnectionId: connectionId,
    defaultCwd: "/work/app",
  });
  expect(response.status).toBe(201);
  const projectId = childId(await response.json(), "project");
  if (maxConcurrency > 0) setProjectConcurrencyPool(desk.store, projectId, maxConcurrency);
  return projectId;
}

async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, stages: unknown[]) {
  const needsCatalog = stages.some((item) => Boolean(item && typeof item === "object" && "kind" in item && item.kind === "agent"));
  const response = await json(desk, auth, "POST", "/api/templates", {
    name: "定时归类",
    ...(needsCatalog ? { catalogConnectionId: catalogConnectionFor(desk.store) } : {}),
    stages,
  });
  expect(response.status).toBe(201);
  return childId(await response.json(), "template");
}

async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string) {
  const response = await json(desk, auth, "POST", "/api/tasks", {
    projectId,
    title,
    description: "等一等",
    acceptanceCriteria: "人能看到它在待验收",
    templateId,
  });
  expect(response.status).toBe(201);
  const taskId = childId(await response.json(), "task");
  bindTaskSnapshot(desk.store, taskId, templateId);
  return taskId;
}

function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, { method, body: JSON.stringify(body) })));
}
