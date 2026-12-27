import { afterEach, expect, it, vi } from "vitest";
import { setImmediate } from "node:timers/promises";
import path from "node:path";
import Database from "better-sqlite3";
import { FolioStore } from "../server/store/index.js";
import { ingestFromBody } from "../server/domain/events.js";
import { onFolioEvent } from "../server/events/bus.js";
import { presentTask } from "../server/api/present.js";
import { activeRunningTaskCount, authed, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, FakeSession, login, sampleAgent, setProjectConcurrencyPool } from "./helpers.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function fixture() {
  const session = new FakeSession();
  session.holdWaits = true;
  const desk = await boot({ session });
  cleanups.push(async () => { await desk.close(); await cleanup(desk.root); });
  const auth = await login(desk.app, desk.passphrase);
  async function req(path: string, method = "GET", body?: object) {
    return desk.app.request(`http://localhost/api${path}`, authed(auth, { method, body: body && JSON.stringify(body) }));
  }
  async function post(path: string, body: object) {
    const res = await req(path, "POST", body);
    expect(res.ok, `${path}: ${res.status} ${await res.clone().text()}`).toBe(true);
    return res.json();
  }
  const connectionId = catalogConnectionFor(desk.store);
  await post(`/connections/${connectionId}/watch`, {});
  const { project: { id: projectId } } = await post("/projects", {
    name: "Closure", defaultConnectionId: connectionId, defaultCwd: "/work/app",
  });
  setProjectConcurrencyPool(desk.store, projectId, 1);
  async function template(stages: object[]) {
    return (await post("/templates", { name: "Review", catalogConnectionId: connectionId, stages })).template.id as string;
  }
  async function task(title: string, templateId?: string, status?: string) {
    return (await post("/tasks", { title, templateId, status, projectId })).task.id as string;
  }
  async function close(id: string, body: object) { return req(`/tasks/${id}/close`, "POST", body); }
  return { ...desk, req, post, template, task, close, projectId, connectionId };
}

const agent = { kind: "agent", name: "Scope", promptTemplate: "Scope", modelCandidates: [{ provider: "omp/viate/grok-4.7" }] };
const human = { kind: "human_only", name: "Decide", autoAdvance: false };

it("closes idle, scoped, and unstaged work without implementation, acceptance or archiving", async () => {
  const f = await fixture();
  const tpl = await f.template([human, { ...agent, name: "Implement" }]);
  const idle = await f.task("Idle", tpl);
  bindTaskSnapshot(f.store, idle, tpl);
  const scoped = await f.task("Scope only", tpl);
  const plain = await f.task("Unstaged", undefined, "awaiting_review");
  await f.post(`/tasks/${scoped}/start`, {});
  await f.post(`/tasks/${scoped}/comments`, { body: "Original review" });
  await f.post(`/tasks/${scoped}/artifacts`, { label: "Original output", href: "https://example.com/output" });
  const events: string[] = [];
  const off = onFolioEvent((e) => events.push(e.type));
  cleanups.push(async () => off());
  expect((await f.close(idle, { reason: "not needed" })).status).toBe(400);
  expect((await f.close(scoped, { reason: "not needed", expectedRunId: null })).status).toBe(409);
  for (const id of [idle, scoped, plain]) {
    const before = f.store.tasks.getTask(id)!;
    const response = await f.close(id, { reason: "  No longer needed  ", ...(id === plain ? {} : { expectedRunId: before.current_run_id }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ task: { status: "closed", workflowState: "closed", closeReason: "No longer needed", closedAt: expect.any(String), closedBy: expect.any(String), currentRunId: null }, remoteNotice: { hadActiveAgent: false, remoteStopped: false } });
    expect(f.store.collaboration.listActivity(id).map((a) => a.kind)).not.toContain("accepted");
    expect(f.store.collaboration.listActivity(id).map((a) => a.kind)).not.toContain("stage_delivered");
    for (const suffix of ["start", "accept", "reject", ...(before.current_stage_id ? [`stages/${before.current_stage_id}/reject`, `stages/${before.current_stage_id}/approve`] : [])]) {
      const progress = await f.req(`/tasks/${id}/${suffix}`, "POST", { expectedRunId: null, reason: "retry", note: "retry" });
      expect(progress.status, suffix).toBe(409);
      expect(await progress.json(), suffix).toMatchObject({ error: { code: "task_closed" } });
    }
  }
  expect(events).toEqual(["task.closed", "task.closed", "task.closed"]);
  expect(f.store.runs.listStageRuns(scoped).map((r) => r.status)).toEqual(["canceled"]);
  expect(f.store.runs.listStageRuns(idle)).toEqual([]);
  expect(f.session.creates).toEqual([]);
  expect(f.session.archivedAgents).toEqual([]);
  expect(f.session.archivedWorkspaces).toEqual([]);
  const detail = await (await f.req(`/tasks/${scoped}`)).json();
  expect(detail).toMatchObject({ acceptanceAction: null, currentWorkspace: null, comments: [{ body: "Original review" }], artifacts: [{ label: "Original output" }] });
  expect((await f.post(`/tasks/${scoped}/template-migration/preview`, {})).blockingReasons).toContainEqual(expect.objectContaining({ code: "migration_task_closed" }));
  const migration = await f.req(`/tasks/${scoped}/template-migration`, "POST", { planToken: `tm1_${"0".repeat(64)}` });
  expect(migration.status).toBe(409);
  expect(await migration.json()).toMatchObject({ error: { code: "migration_task_closed" } });
});

it.each(["running", "awaiting_delivery"] as const)("closes an Agent scoping stage from %s without launching implementation", async (state) => {
  const f = await fixture();
  const { template: { id: templateId } } = await f.post("/templates", {
    name: "Scope then implement", catalogConnectionId: f.connectionId,
    stages: [{ ...agent, autoAdvance: true }, { ...agent, name: "Implement", autoAdvance: true }],
    archiveAgentOnStageDeliver: true, archiveWorkspaceOnWorkflowComplete: true,
  });
  const id = await f.task("Candidate for implementation", templateId);
  await f.post(`/tasks/${id}/start`, {});
  const runId = f.store.tasks.getTask(id)!.current_run_id!;
  await vi.waitFor(() => expect(f.session.pendingWaitCount()).toBeGreaterThan(0));
  if (state === "awaiting_delivery") f.session.releaseWait({ status: "idle", error: null, lastMessage: null });
  await vi.waitFor(() => expect(f.store.tasks.getTask(id)?.workflow_state).toBe(state));

  const events: string[] = [];
  const off = onFolioEvent((event) => events.push(event.type));
  cleanups.push(async () => off());
  const response = await f.close(id, { reason: "Scoping found no implementation needed", expectedRunId: runId });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ task: { status: "closed", workflowState: "closed" }, remoteNotice: {
    hadActiveAgent: true, remoteStopped: false, workspaceArchiveOnClose: true,
  } });
  await f.bridge.drain();
  expect(f.store.workflow.listTaskStages(id).map((stage) => stage.status)).toEqual(["skipped", "pending"]);
  expect(f.store.runs.listStageRuns(id)).toMatchObject([{ id: runId, status: "canceled" }]);
  expect(f.session.creates).toHaveLength(1);
  const kinds = f.store.collaboration.listActivity(id).map((activity) => activity.kind);
  expect(kinds).not.toContain("accepted");
  expect(kinds).not.toContain("stage_delivered");
  expect(events).toEqual(["task.closed"]);
  expect(f.session.archivedAgents).toEqual([]);
  expect(f.session.archivedWorkspaces).toEqual([f.store.runs.getStageRun(runId)?.paseo_workspace_id]);
  expect(kinds).toContain("paseo_workspace_archived");
});

it("adds nullable close metadata to an existing SQLite file without changing rows or references", async () => {
  const f = await fixture();
  const id = await f.task("Existing task", await f.template([human]));
  await f.post(`/tasks/${id}/start`, {});
  await f.post(`/tasks/${id}/comments`, { body: "Existing record" });
  const before = f.store.tasks.getTask(id);
  const runs = f.store.runs.listStageRuns(id);
  const comments = f.store.collaboration.listComments(id);
  const database = path.join(f.root, "old.sqlite");
  await f.store.db.backup(database);
  const old = new Database(database);
  try {
    old.exec("DROP INDEX IF EXISTS idx_tasks_closed_finished; ALTER TABLE tasks DROP COLUMN closed_at; ALTER TABLE tasks DROP COLUMN closed_by; ALTER TABLE tasks DROP COLUMN close_reason");
  } finally { old.close(); }
  for (let i = 0; i < 2; i++) {
    const migrated = new FolioStore(database);
    try {
      expect(migrated.tasks.getTask(id)).toEqual(before);
      expect(presentTask(migrated.tasks.getTask(id)!)).toMatchObject({ closedAt: null, closedBy: null, closeReason: null });
      expect(migrated.runs.listStageRuns(id)).toEqual(runs);
      expect(migrated.collaboration.listComments(id)).toEqual(comments);
      expect(migrated.db.pragma("foreign_key_check")).toEqual([]);
    } finally { migrated.close(); }
  }
});

it("keeps a legacy dispatch receipt from overwriting closed status", async () => {
  const f = await fixture();
  const task = await f.task("Legacy dispatch");
  const observed = sampleAgent({ status: "idle" });
  f.session.agents.push(observed);
  f.session.emitAgents();
  const agentId = observed.id;
  await f.post(`/tasks/${task}/associations`, { connectionId: f.connectionId, agentId });
  await f.post(`/tasks/${task}/dispatch`, { connectionId: f.connectionId, agentId, idempotencyKey: "legacy-close-test" });
  expect((await f.close(task, { reason: "Skip" })).status).toBe(200);
  const before = f.store.tasks.getTask(task);
  f.session.releaseWait({ status: "error", error: "late failure", lastMessage: null });
  await setImmediate();
  expect(f.store.tasks.getTask(task)).toEqual(before);
  expect((await (await f.req("/inbox")).json()).items).toEqual([]);
});

it("keeps an unfulfilled dependency visible until a human removes it", async () => {
  const f = await fixture();
  const source = await f.task("Canceled prerequisite");
  const target = await f.task("Waiting downstream", await f.template([human]));
  await f.post(`/tasks/${source}/links`, { targetTaskId: target, relation: "blocks" });
  await f.post(`/tasks/${target}/start`, {});
  const response = await f.close(source, { reason: "Vendor shipped it" });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ blockedDependents: [{ taskId: target, title: "Waiting downstream", workflowState: "waiting_dependencies", unlockStageName: null }] });
  expect(f.store.tasks.getTask(target)?.workflow_state).toBe("waiting_dependencies");
  expect(f.store.runs.listStageRuns(target)).toEqual([]);
  const inbox = await (await f.req("/inbox")).json();
  expect(inbox.items).toEqual([expect.objectContaining({ taskId: target, detail: expect.stringContaining("Canceled prerequisite") })]);
  const link = f.store.tasks.listTaskLinks(source)[0]!;
  expect((await f.req(`/tasks/${source}/links/${link.id}`, "DELETE")).ok).toBe(true);
  expect(f.store.tasks.getTask(target)?.workflow_state).toBe("waiting_human");
});

it("keeps an already delivered unlock satisfied after closure", async () => {
  const f = await fixture();
  const source = await f.task("Delivered prerequisite", await f.template([human, { ...human, name: "Second" }]));
  const target = await f.task("Downstream", await f.template([human]));
  await f.post(`/tasks/${source}/start`, {});
  const first = f.store.tasks.getTask(source)!;
  await f.post(`/tasks/${source}/links`, { targetTaskId: target, relation: "blocks", unlockStageId: first.current_stage_id });
  await f.post(`/tasks/${source}/stages/${first.current_stage_id}/approve`, { expectedRunId: first.current_run_id });
  const response = await f.close(source, { reason: "Skip the rest", expectedRunId: f.store.tasks.getTask(source)!.current_run_id });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ blockedDependents: [] });
  expect(f.store.workflow.listTaskStages(source).map((stage) => stage.status)).toEqual(["delivered", "skipped"]);
  await f.post(`/tasks/${target}/start`, {});
  expect(f.store.tasks.getTask(target)?.workflow_state).toBe("waiting_human");
});

it("settles pending external starts, releases external identity on close, and creates a fresh task on redelivery", async () => {
  const f = await fixture();
  const templateId = await f.template([agent]);
  const input = { projectId: f.projectId, templateId, sourceType: "test", externalKey: "vendor-1", eventType: "updated", title: "Vendor item", autoStart: false };
  const { task, event } = await ingestFromBody(f.store, f.engine, { ...input, deliveryId: "before" });
  const id = task!.id;
  const { event: launchEvent } = await ingestFromBody(f.store, f.engine, { ...input, deliveryId: "in-flight" });
  f.store.events.setExternalEventStart(event.id, "pending", null);
  f.store.events.setExternalEventStart(launchEvent.id, "launching", null);
  expect((await f.close(id, { reason: "Replaced", expectedRunId: null })).status).toBe(200);
  for (const eventId of [event.id, launchEvent.id]) expect(f.store.events.getExternalEvent(eventId)?.start_status).toBe("failed");
  expect(f.store.tasks.getTask(id)).toMatchObject({
    status: "closed",
    workflow_state: "closed",
    external_namespace: null,
    external_namespace_archived: "direct:test",
    external_ref: "test:vendor-1",
  });
  await f.engine.start();
  const commentsBefore = f.store.collaboration.listComments(id).length;
  const created = await ingestFromBody(f.store, f.engine, { ...input, autoStart: false, deliveryId: "after", body: "New external fact" });
  expect(created.status).toBe("processed");
  expect(created.task?.id).not.toBe(id);
  expect(created.task).toMatchObject({ status: "backlog", external_namespace: "direct:test", external_ref: "test:vendor-1" });
  expect(f.store.tasks.getTask(id)).toMatchObject({ id, status: "closed", workflow_state: "closed", close_reason: "Replaced" });
  expect(f.store.collaboration.listComments(id)).toHaveLength(commentsBefore);
  expect(f.store.tasks.listTasks({ projectId: f.projectId })).toHaveLength(2);
  expect(f.store.runs.listStageRuns(id)).toEqual([]);
  expect(f.session.creates).toEqual([]);
});

it("does not resurrect a closed waiter when timers, dependencies or slots clear", async () => {
  const f = await fixture();
  const tpl = await f.template([agent]);
  const source = await f.task("Busy slot", tpl);
  const slot = await f.task("Queued", tpl);
  const upstream = await f.task("Upstream", undefined, "awaiting_review");
  const dep = await f.task("Blocked by upstream", tpl);
  const timer = await f.task("Timer", await f.template([{ kind: "delay", name: "Delay", delaySeconds: 30, autoAdvance: true }]));
  await f.post(`/tasks/${upstream}/links`, { targetTaskId: dep, relation: "blocks" });
  for (const id of [source, slot, dep, timer]) await f.post(`/tasks/${id}/start`, {});
  expect([slot, dep, timer].map((id) => f.store.tasks.getTask(id)?.workflow_state)).toEqual(["waiting_slot", "waiting_dependencies", "waiting_timer"]);
  for (const id of [slot, dep, timer, source]) {
    expect((await f.close(id, { reason: "Skip", expectedRunId: f.store.tasks.getTask(id)!.current_run_id })).status).toBe(200);
  }
  await f.post(`/tasks/${upstream}/accept`, {});
  await f.engine.processDueTimers(new Date(Date.now() + 60_000));
  await f.engine.drainWaitingSlots(f.projectId);
  expect([source, slot, dep, timer].map((id) => f.store.tasks.getTask(id)?.workflow_state)).toEqual(Array(4).fill("closed"));
  expect([source, slot, dep, timer].map((id) => f.store.runs.listStageRuns(id).map((r) => r.status))).toEqual([["canceled"], [], [], ["canceled"]]);
  expect(activeRunningTaskCount(f.store, f.projectId)).toBe(0);
  expect(f.session.creates).toHaveLength(1);
  expect((await (await f.req("/inbox")).json()).items).toEqual([]);
});
