import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { FolioStore } from "../server/store/index.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { authed, catalogConnectionFor, cleanup, FakeSession, fixturePassphrase, login, setProjectConcurrencyPool } from "./helpers.js";

type Auth = { cookie: string; csrf: string };
type EventDto = {
  seq: number;
  id: string;
  type: string;
  taskId: string;
  projectId: string;
  stageId: string | null;
  stageRunId: string | null;
  at: string;
  payload: Record<string, unknown>;
};

const opened: Array<{ root: string; close: () => Promise<void> }> = [];
const secretPassword = `daemon-pass-${"HIDE"}`;
const leakedRun = ["folio", "run", "sample"].join("_");

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("task event stream", () => {
  it("publishes the required events to a human and a desk token, replays without gaps, and redacts secrets", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, "事件", connectionId, 2);
    const templateId = await makeTemplate(desk, auth, [
      stage("开发", "agent", 0),
      stage("验收", "agent", 1),
    ]);
    const taskId = await makeTask(desk, auth, projectId, "事件任务", templateId);
    const closedId = await makeTask(desk, auth, projectId, "关闭任务", null);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);

    const anonymous = await desk.app.request("http://localhost/api/task-events");
    expect(anonymous.status).toBe(401);
    const share = await agent(desk, `fsh_${"not-a-token"}`, "GET", "/api/agent/v1/task-events");
    expect(share.status).toBe(401);
    const runToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    expect((await agent(desk, runToken, "GET", "/api/agent/v1/task-events")).status).toBe(403);
    expect((await agent(desk, runToken, "GET", "/api/agent/v1/task-events/stream")).status).toBe(403);

    const deskToken = await issueToken(desk, auth, "事件管理");
    const first = await events(desk, auth, taskId);
    expect(first.events.map((event) => event.seq)).toEqual([...first.events.map((event) => event.seq)].sort((a, b) => a - b));
    expect(new Set(first.events.map((event) => event.seq)).size).toBe(first.events.length);
    expect(first.events.map((event) => event.type)).toEqual(expect.arrayContaining(["task.status_changed", "workflow.state_changed", "stage.entered"]));
    for (const event of first.events) assertEvent(event, taskId, projectId);

    const summary = `交付 ${secretPassword} ${leakedRun}`;
    expect((await agent(desk, runToken, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary })).status).toBe(200);
    await desk.bridge.drain();
    const running = await taskOf(desk, auth, taskId);
    expect(running.currentStageId).toBe(running.stages[1]?.id);
    const rejected = await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${running.currentStageId}/reject`, {
      reason: "打回重做",
      expectedRunId: running.currentRunId,
    });
    expect(rejected.status).toBe(200);
    const resumeToken = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    expect((await agent(desk, resumeToken, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "再次交付" })).status).toBe(200);
    await desk.bridge.drain();
    expect((await json(desk, auth, "POST", `/api/tasks/${closedId}/close`, { reason: "不再做", expectedRunId: null })).status).toBe(200);

    const all = await events(desk, auth);
    const types = new Set(all.events.map((event) => event.type));
    for (const type of ["task.status_changed", "workflow.state_changed", "stage.entered", "stage.delivered", "stage.rejected", "workflow.completed", "task.closed"]) {
      expect(types.has(type)).toBe(true);
    }
    const delivered = all.events.find((event) => event.type === "stage.delivered" && event.taskId === taskId);
    expect(JSON.stringify(delivered)).not.toContain(secretPassword);
    expect(JSON.stringify(delivered)).not.toContain(leakedRun);
    expect(JSON.stringify(delivered)).toContain("[REDACTED]");
    const cursor = first.events.at(-1)!.seq;
    const replay = await events(desk, auth, taskId, cursor);
    expect(replay.events.every((event) => event.seq > cursor)).toBe(true);
    expect(replay.events.map((event) => event.seq)).toEqual([...new Set(replay.events.map((event) => event.seq))].sort((a, b) => a - b));
    const priority = await desk.app.request(`http://localhost/api/task-events?afterSeq=${cursor}&taskId=${taskId}`, {
      headers: { cookie: auth.cookie, "last-event-id": String(all.events.at(-1)!.seq) },
    });
    const priorityBody = await priority.json() as { events: EventDto[] };
    expect(priorityBody.events[0]?.seq).toBe(replay.events[0]?.seq);

    const adminList = await agent(desk, deskToken, "GET", `/api/agent/v1/task-events?taskId=${taskId}&afterSeq=${cursor}`);
    expect(adminList.status).toBe(200);
    const stream = await desk.app.request(`http://localhost/api/task-events/stream?taskId=${taskId}&afterSeq=${cursor}`, {
      headers: { cookie: auth.cookie },
    });
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    const replayText = await readSome(stream);
    expect(replayText).toContain("event: stage.delivered");
    expect(replayText).toContain(`id: ${replay.events[0]?.seq}`);

    const dataDir = desk.dataDir;
    const root = desk.root;
    const maxSeq = all.events.at(-1)!.seq;
    opened.pop();
    await desk.close();
    const again = openFolio({ DESK_DEMO: "0", DESK_DATA_DIR: dataDir }, { opener: () => new FakeSession(), waitTimeoutMs: 30 });
    opened.push({ root, close: again.close });
    const kept = again.store.workflow.listTaskEvents({ afterSeq: 0, limit: 200 });
    expect(kept.events.at(-1)?.seq).toBe(maxSeq);
    expect(kept.events[0]?.seq).toBe(1);
  });

  it("lets an allowed stage spawn children and wakes the parent only after every waited child is done", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, "子任务", connectionId, 1);
    const childTemplate = await makeTemplate(desk, auth, [stage("子开发", "agent", 0)]);
    const optionalTemplate = await makeTemplate(desk, auth, [stage("人工处理", "human_only", 0)]);
    const templateId = await makeTemplate(desk, auth, [
      { ...stage("开发", "agent", 0), allowAgentSpawnTasks: true },
      stage("收尾", "agent", 1),
    ]);
    const taskId = await makeTask(desk, auth, projectId, "父任务", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const token = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    const hidden = await rpc(desk, token, "tools/list", {});
    const names = ((hidden.result?.tools ?? []) as Array<{ name: string }>).map((tool) => tool.name);
    expect(names).toContain("wait_for_task_events");
    expect(names).toContain("spawn_child_tasks");
    const foreign = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/child-tasks`, {
      projectId: "prj_other",
      tasks: [{ title: "越项", templateId: childTemplate }],
    });
    expect(foreign.status).toBe(403);
    const spawned = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/child-tasks`, {
      tasks: [
        { title: "子一", templateId: childTemplate, waitForCompletion: true },
        { title: "子二", templateId: childTemplate, waitForCompletion: true },
        { title: "不阻塞收尾", templateId: optionalTemplate, waitForCompletion: false },
      ],
    });
    expect(spawned.status).toBe(201);
    const receipt = await spawned.json();
    const ids: string[] = receipt.taskIds;
    expect(ids).toHaveLength(3);
    const taskIds = ids.slice(0, 2);
    const nonblockingId = ids[2]!;
    const links = desk.store.tasks.listTaskLinks(taskId);
    expect(links.filter((link) => link.relation === "parent_of").map((link) => [link.source_task_id, link.target_task_id])).toEqual(
      expect.arrayContaining([...taskIds, nonblockingId].map((id) => [taskId, id])),
    );
    const blockers = links.filter((link) => link.relation === "blocks");
    expect(blockers).toHaveLength(2);
    expect(blockers).toEqual(expect.arrayContaining(taskIds.map((id) => expect.objectContaining({
      source_task_id: id, target_task_id: taskId, unlock_stage_id: null,
    }))));
    for (const childId of taskIds) {
      expect((await taskOf(desk, auth, childId)).workflowState).toBe("waiting_slot");
    }
    expect((await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "父阶段完成" })).status).toBe(200);
    const parent = await taskOf(desk, auth, taskId);
    expect(parent.stages[0]?.status).toBe("delivered");
    expect(parent.workflowState).toBe("waiting_dependencies");
    expect(parent.currentStageId).toBe(parent.stages[1]?.id);
    const firstChild = taskIds.map((id) => desk.store.tasks.getTask(id)).find((task) => task?.workflow_state === "running");
    expect(firstChild).toBeTruthy();
    const firstToken = session.creates.find((item) => item.options.env?.FOLIO_TASK_ID === firstChild!.id)?.options.env?.FOLIO_TOKEN ?? "";
    expect((await agent(desk, firstToken, "POST", `/api/agent/v1/tasks/${firstChild!.id}/deliver`, { summary: "子一完成" })).status).toBe(200);
    expect((await taskOf(desk, auth, taskId)).workflowState).toBe("waiting_dependencies");
    const secondChild = taskIds.map((id) => desk.store.tasks.getTask(id)).find((task) => task && task.id !== firstChild!.id);
    const secondToken = session.creates.find((item) => item.options.env?.FOLIO_TASK_ID === secondChild!.id)?.options.env?.FOLIO_TOKEN ?? "";
    expect((await agent(desk, secondToken, "POST", `/api/agent/v1/tasks/${secondChild!.id}/deliver`, { summary: "子二完成" })).status).toBe(200);
    const resumed = await taskOf(desk, auth, taskId);
    expect(resumed.workflowState).toBe("running");
    expect(resumed.currentStageId).toBe(resumed.stages[1]?.id);
    expect((await taskOf(desk, auth, nonblockingId)).workflowState).toBe("waiting_human");
    const finishToken = [...session.creates].reverse().find((item) => item.options.env?.FOLIO_TASK_ID === taskId)?.options.env?.FOLIO_TOKEN ?? "";
    expect((await agent(desk, finishToken, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "父任务收尾" })).status).toBe(200);

    const blockedParent = await makeTask(desk, auth, projectId, "关闭上游", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${blockedParent}/start`, {})).status).toBe(200);
    const parentToken = [...session.creates].reverse().find((item) => item.options.env?.FOLIO_TASK_ID === blockedParent)?.options.env?.FOLIO_TOKEN ?? "";
    const one = await agent(desk, parentToken, "POST", `/api/agent/v1/tasks/${blockedParent}/child-tasks`, {
      tasks: [{ title: "会关闭", templateId: childTemplate }],
    });
    const childId = ((await one.json()) as { taskIds: string[] }).taskIds[0]!;
    expect((await agent(desk, parentToken, "POST", `/api/agent/v1/tasks/${blockedParent}/deliver`, { summary: "等关闭的子任务" })).status).toBe(200);
    const child = await taskOf(desk, auth, childId);
    const childToken = session.creates.find((item) => item.options.env?.FOLIO_TASK_ID === childId)?.options.env?.FOLIO_TOKEN ?? "";
    expect((await agent(desk, childToken, "POST", `/api/agent/v1/tasks/${childId}/close`, { reason: "子任务关闭", expectedRunId: child.currentRunId })).status).toBe(403);
    expect((await json(desk, auth, "POST", `/api/tasks/${childId}/close`, { reason: "子任务关闭", expectedRunId: child.currentRunId })).status).toBe(200);
    const parked = await taskOf(desk, auth, blockedParent);
    expect(parked.workflowState).toBe("waiting_dependencies");
    const inbox = await json(desk, auth, "GET", "/api/inbox");
    const items = ((await inbox.json()) as { items: Array<{ taskId: string; reason: string; detail: string }> }).items;
    expect(items.find((item) => item.taskId === blockedParent)?.reason).toBe("upstream_closed");
  });

  it("suspends the current stage for an upstream milestone and resumes that same stage", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, "等待", connectionId, 8);
    const templateId = await makeTemplate(desk, auth, [stage("先做", "agent", 0), stage("后做", "agent", 1)]);
    const upstreamId = await makeTask(desk, auth, projectId, "上游", templateId, "上游正文不要出现在续跑提示里");
    const waiterId = await makeTask(desk, auth, projectId, "等待方", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${upstreamId}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${waiterId}/start`, {})).status).toBe(200);
    const upstream = await taskOf(desk, auth, upstreamId);
    const waiter = await taskOf(desk, auth, waiterId);
    const waiterToken = session.creates.find((item) => item.options.env?.FOLIO_TASK_ID === waiterId)?.options.env?.FOLIO_TOKEN ?? "";
    const createsBefore = session.creates.length;
    const reason = `等上游 ${secretPassword}`;
    const waited = await agent(desk, waiterToken, "POST", `/api/agent/v1/tasks/${waiterId}/stage-wait`, {
      reason,
      conditions: [{ targetTaskId: upstreamId, targetStageId: upstream.stages[0]!.id, eventType: "stage.delivered" }],
    });
    expect(waited.status).toBe(200);
    expect(await waited.json()).toMatchObject({ waited: true, status: "waiting", remoteStopped: false });
    const suspended = await taskOf(desk, auth, waiterId);
    expect(suspended.workflowState).toBe("waiting_dependencies");
    expect(suspended.currentStageId).toBe(waiter.currentStageId);
    expect(suspended.currentRunId).toBeNull();
    expect(suspended.stages[0]?.status).toBe("active");
    expect((await agent(desk, waiterToken, "POST", `/api/agent/v1/tasks/${waiterId}/deliver`, { summary: "旧令牌" })).status).toBe(401);
    const upstreamToken = session.creates.find((item) => item.options.env?.FOLIO_TASK_ID === upstreamId)?.options.env?.FOLIO_TOKEN ?? "";
    expect((await agent(desk, upstreamToken, "POST", `/api/agent/v1/tasks/${upstreamId}/deliver`, { summary: "上游阶段交付" })).status).toBe(200);
    const resumed = await taskOf(desk, auth, waiterId);
    expect(resumed.workflowState).toBe("running");
    expect(resumed.currentStageId).toBe(waiter.currentStageId);
    expect(resumed.runs.filter((run) => run.taskStageId === waiter.currentStageId).at(-1)?.attempt).toBe(2);
    const prompt = session.creates.at(-1)?.options.prompt ?? "";
    expect(prompt).toContain(upstreamId);
    expect(prompt).toContain(upstream.stages[0]!.id);
    expect(prompt).toContain("stage.delivered");
    expect(prompt).not.toContain(secretPassword);
    expect(prompt).not.toContain("上游正文不要出现在续跑提示里");
    expect(session.creates.length).toBeGreaterThan(createsBefore);

    const early = await makeTask(desk, auth, projectId, "已满足", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${early}/start`, {})).status).toBe(200);
    const earlyToken = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const already = await agent(desk, earlyToken, "POST", `/api/agent/v1/tasks/${early}/stage-wait`, {
      conditions: [{ targetTaskId: upstreamId, targetStageId: upstream.stages[0]!.id, eventType: "stage.delivered" }],
    });
    expect(already.status).toBe(200);
    expect(await already.json()).toMatchObject({ waited: false, status: "already_satisfied" });
    expect((await taskOf(desk, auth, early)).workflowState).toBe("running");

    const stale = await json(desk, auth, "POST", `/api/tasks/${early}/stage-wait`, {
      expectedRunId: "run_missing",
      conditions: [{ targetTaskId: upstreamId, eventType: "task.done" }],
    });
    expect(stale.status).toBe(409);

    const leftId = await makeTask(desk, auth, projectId, "环左", templateId);
    const rightId = await makeTask(desk, auth, projectId, "环右", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${leftId}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${rightId}/start`, {})).status).toBe(200);
    const left = await taskOf(desk, auth, leftId);
    const right = await taskOf(desk, auth, rightId);
    const leftToken = session.creates.find((item) => item.options.env?.FOLIO_TASK_ID === leftId)?.options.env?.FOLIO_TOKEN ?? "";
    const rightToken = session.creates.find((item) => item.options.env?.FOLIO_TASK_ID === rightId)?.options.env?.FOLIO_TOKEN ?? "";
    expect((await agent(desk, leftToken, "POST", `/api/agent/v1/tasks/${leftId}/stage-wait`, {
      conditions: [{ targetTaskId: rightId, targetStageId: right.currentStageId, eventType: "stage.delivered" }],
    })).status).toBe(200);
    const cycle = await agent(desk, rightToken, "POST", `/api/agent/v1/tasks/${rightId}/stage-wait`, {
      conditions: [{ targetTaskId: leftId, targetStageId: left.currentStageId, eventType: "stage.delivered" }],
    });
    expect(cycle.status).toBe(400);
    expect((await cycle.json()).error.code).toBe("link_cycle");

    const doneTemplate = await makeTemplate(desk, auth, [stage("单段", "agent", 0)]);
    const doneTask = await makeTask(desk, auth, projectId, "整单", doneTemplate);
    expect((await json(desk, auth, "POST", `/api/tasks/${doneTask}/start`, {})).status).toBe(200);
    const doneToken = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const cancelTask = await makeTask(desk, auth, projectId, "取消等待", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${cancelTask}/start`, {})).status).toBe(200);
    const cancelToken = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const cancelRun = (await taskOf(desk, auth, cancelTask)).currentRunId;
    expect((await agent(desk, cancelToken, "POST", `/api/agent/v1/tasks/${cancelTask}/stage-wait`, {
      conditions: [{ targetTaskId: doneTask, eventType: "task.done" }],
    })).status).toBe(200);
    const canceled = await json(desk, auth, "POST", `/api/tasks/${cancelTask}/stage-wait/cancel`, { expectedRunId: null });
    expect(canceled.status).toBe(200);
    expect(await canceled.json()).toMatchObject({ remoteStopped: false });
    expect((await taskOf(desk, auth, cancelTask)).workflowState).toBe("running");
    const beforeLate = session.creates.length;
    expect((await agent(desk, doneToken, "POST", `/api/agent/v1/tasks/${doneTask}/deliver`, { summary: "晚到完成" })).status).toBe(200);
    const afterLate = await taskOf(desk, auth, cancelTask);
    expect(afterLate.workflowState).toBe("running");
    expect(session.creates.filter((item) => item.options.env?.FOLIO_TASK_ID === cancelTask).length).toBe(
      session.creates.slice(0, beforeLate).filter((item) => item.options.env?.FOLIO_TASK_ID === cancelTask).length,
    );
    expect(cancelRun).toBeTruthy();

    const disabled = await makeTask(desk, auth, projectId, "不许派生", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${disabled}/start`, {})).status).toBe(200);
    const disabledToken = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const listed = await rpc(desk, disabledToken, "tools/list", {});
    expect(((listed.result?.tools ?? []) as Array<{ name: string }>).map((tool) => tool.name)).not.toContain("spawn_child_tasks");
    const direct = await rpc(desk, disabledToken, "tools/call", { name: "spawn_child_tasks", arguments: { tasks: [{ title: "不行" }] } });
    expect(direct.error).toBeUndefined();
    expect(JSON.parse(direct.result?.content?.[0]?.text ?? "{}").code).toBe("agent_spawn_disabled");
  });

  it("keeps allow_agent_spawn_tasks off when an older database is opened again", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-spawn-flag-"));
    const file = path.join(root, "desk.sqlite");
    const store = new FolioStore(file);
    const templateId = "tpl_old_spawn";
    store.templates.insertWorkflowTemplate({
      id: templateId,
      name: "旧模板",
      description: "",
      catalog_connection_id: null,
      max_rejects: 3,
      reject_limit_prompt: "",
      created_at: "t0",
      updated_at: "t0",
    }, [{
      id: "stg_old_spawn",
      position: 0,
      name: "开发",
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
    }]);
    store.close();
    const raw = new Database(file);
    raw.exec("ALTER TABLE workflow_stages DROP COLUMN allow_agent_spawn_tasks");
    raw.exec("ALTER TABLE task_stages DROP COLUMN allow_agent_spawn_tasks");
    raw.close();
    const migrated = new FolioStore(file);
    expect(columnDefault(migrated, "workflow_stages")).toBe("0");
    expect(columnDefault(migrated, "task_stages")).toBe("0");
    expect(migrated.templates.listWorkflowStages(templateId)[0]?.allow_agent_spawn_tasks).toBe(0);
    migrated.close();
    const again = new FolioStore(file);
    expect(again.templates.listWorkflowStages(templateId)[0]?.allow_agent_spawn_tasks).toBe(0);
    again.close();
    await cleanup(root);
  });

  it("replays events missed while the stream was disconnected and lists them through admin MCP", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, "续传", connectionId, 2);
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0)]);
    const taskId = await makeTask(desk, auth, projectId, "续传任务", templateId);
    const otherId = await makeTask(desk, auth, projectId, "旁路", null);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const deskToken = await issueToken(desk, auth, "续传管理");
    const first = await desk.app.request(`http://localhost/api/task-events/stream?taskId=${taskId}`, {
      headers: { cookie: auth.cookie },
    });
    const openedText = await readSome(first);
    const cursor = Number(/id: (\d+)/.exec(openedText)?.[1] ?? "0");
    expect(cursor).toBeGreaterThan(0);
    expect((await json(desk, auth, "POST", `/api/tasks/${otherId}/close`, { reason: `关闭 ${secretPassword}`, expectedRunId: null })).status).toBe(200);
    expect((await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "blocked" })).status).toBe(200);
    const replay = await desk.app.request("http://localhost/api/task-events/stream", {
      headers: { cookie: auth.cookie, "last-event-id": String(cursor) },
    });
    const missed = await readSome(replay);
    expect(missed).toContain("event: task.closed");
    expect(missed).toContain("event: task.status_changed");
    expect(missed).not.toContain(secretPassword);
    expect(missed).toContain("[REDACTED]");
    expect(missed).not.toContain(`id: ${cursor}\n`);
    const adminStream = await desk.app.request(`http://localhost/api/agent/v1/task-events/stream?afterSeq=${cursor}`, {
      headers: { authorization: `Bearer ${deskToken}` },
    });
    expect(adminStream.headers.get("content-type")).toContain("text/event-stream");
    expect(await readSome(adminStream)).toContain("event: task.closed");
    const listed = await rpc(desk, deskToken, "tools/list", {});
    const listedTools = (listed.result?.tools ?? []) as Array<{ name: string; inputSchema?: { properties?: Record<string, unknown>; required?: string[] } }>;
    const listTaskEventsSchema = listedTools.find((tool) => tool.name === "list_task_events")?.inputSchema;
    expect(listTaskEventsSchema?.properties).toHaveProperty("taskId");
    expect(listTaskEventsSchema?.required ?? []).not.toContain("taskId");

    const globalAfterCursor = await rpc(desk, deskToken, "tools/call", {
      name: "list_task_events",
      arguments: { afterSeq: cursor, limit: 20 },
    });
    const globalBody = JSON.parse(globalAfterCursor.result?.content?.[0]?.text ?? "{}") as { events: EventDto[] };
    expect(new Set(globalBody.events.map((event) => event.taskId))).toEqual(new Set([otherId, taskId]));
    expect(globalBody.events.map((event) => event.type)).toEqual(expect.arrayContaining(["task.closed", "task.status_changed"]));

    const globalEmptyArgs = await rpc(desk, deskToken, "tools/call", {
      name: "list_task_events",
      arguments: {},
    });
    const globalEmptyBody = JSON.parse(globalEmptyArgs.result?.content?.[0]?.text ?? "{}") as { events: EventDto[] };
    expect(new Set(globalEmptyBody.events.map((event) => event.taskId))).toEqual(new Set([otherId, taskId]));

    const globalBlankTaskId = await rpc(desk, deskToken, "tools/call", {
      name: "list_task_events",
      arguments: { taskId: "   ", afterSeq: cursor, limit: 20 },
    });
    const globalBlankBody = JSON.parse(globalBlankTaskId.result?.content?.[0]?.text ?? "{}") as { events: EventDto[] };
    expect(new Set(globalBlankBody.events.map((event) => event.taskId))).toEqual(new Set([otherId, taskId]));

    const called = await rpc(desk, deskToken, "tools/call", {
      name: "list_task_events",
      arguments: { taskId: otherId, afterSeq: cursor, limit: 20 },
    });
    const body = JSON.parse(called.result?.content?.[0]?.text ?? "{}") as { events: EventDto[] };
    expect(body.events.map((event) => event.type)).toContain("task.closed");
    expect(body.events.every((event) => event.taskId === otherId)).toBe(true);

    const wrongType = await rpc(desk, deskToken, "tools/call", {
      name: "list_task_events",
      arguments: { taskId: 123 },
    });
    expect(JSON.parse(wrongType.result?.content?.[0]?.text ?? "{}")).toMatchObject({ status: 400, code: "bad_field" });

    const runToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    const denied = await rpc(desk, runToken, "tools/call", { name: "list_task_events", arguments: {} });
    expect(JSON.parse(denied.result?.content?.[0]?.text ?? "{}").code).toBe("forbidden");
  });

  it("covers the other wait events, reuse, restart, and the manual interrupts", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, "补齐", connectionId, 20);
    const templateId = await makeTemplate(desk, auth, [stage("先做", "agent", 0), stage("后做", "agent", 1)]);
    const reusedTemplate = await makeTemplate(desk, auth, [stage("先做", "agent", 0), stage("后做", "agent", 1)], { reuseStageAgent: true });
    const humanOnly = await json(desk, auth, "POST", "/api/templates", {
      name: "人工不能派生",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [{ ...stage("人工", "human_only", 0), allowAgentSpawnTasks: true }],
    });
    expect(humanOnly.status).toBe(400);

    const enteredUpstream = await makeTask(desk, auth, projectId, "进入上游", templateId);
    const enteredWaiter = await makeTask(desk, auth, projectId, "等进入", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${enteredUpstream}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${enteredWaiter}/start`, {})).status).toBe(200);
    const enteredSource = await taskOf(desk, auth, enteredUpstream);
    const enteredToken = tokenFor(session, enteredWaiter);
    expect((await agent(desk, enteredToken, "POST", `/api/agent/v1/tasks/${enteredWaiter}/stage-wait`, {
      conditions: [{ targetTaskId: enteredUpstream, targetStageId: enteredSource.stages[1]!.id, eventType: "stage.entered" }],
    })).status).toBe(200);
    expect((await agent(desk, tokenFor(session, enteredUpstream), "POST", `/api/agent/v1/tasks/${enteredUpstream}/deliver`, { summary: "进入下一阶段" })).status).toBe(200);
    await desk.bridge.drain();
    const enteredResumed = await taskOf(desk, auth, enteredWaiter);
    expect(enteredResumed.workflowState).toBe("running");
    expect(enteredResumed.currentStageId).toBe(enteredResumed.stages[0]?.id);
    expect(promptFor(session, enteredWaiter)).toContain("stage.entered");

    const rejectedUpstream = await makeTask(desk, auth, projectId, "打回上游", templateId);
    const rejectedWaiter = await makeTask(desk, auth, projectId, "等打回", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${rejectedUpstream}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${rejectedWaiter}/start`, {})).status).toBe(200);
    const rejectedSource = await taskOf(desk, auth, rejectedUpstream);
    expect((await agent(desk, tokenFor(session, rejectedWaiter), "POST", `/api/agent/v1/tasks/${rejectedWaiter}/stage-wait`, {
      conditions: [{ targetTaskId: rejectedUpstream, eventType: "stage.rejected" }],
    })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${rejectedUpstream}/stages/${rejectedSource.currentStageId}/reject`, {
      reason: "上游打回",
      expectedRunId: rejectedSource.currentRunId,
    })).status).toBe(200);
    expect((await taskOf(desk, auth, rejectedWaiter)).workflowState).toBe("running");
    expect(promptFor(session, rejectedWaiter)).toContain("stage.rejected");

    const allUpstream = await makeTask(desk, auth, projectId, "汇合上游", templateId);
    const allWaiter = await makeTask(desk, auth, projectId, "等多条", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${allUpstream}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${allWaiter}/start`, {})).status).toBe(200);
    const allSource = await taskOf(desk, auth, allUpstream);
    const allToken = tokenFor(session, allWaiter);
    expect((await agent(desk, allToken, "POST", `/api/agent/v1/tasks/${allWaiter}/stage-wait`, {
      reason: "两条都要",
      conditions: [
        { targetTaskId: allUpstream, targetStageId: allSource.stages[0]!.id, eventType: "stage.delivered" },
        { targetTaskId: allUpstream, targetStageId: allSource.stages[1]!.id, eventType: "stage.delivered" },
      ],
    })).status).toBe(200);
    const allRun = tokenFor(session, allUpstream);
    expect((await agent(desk, allRun, "POST", `/api/agent/v1/tasks/${allUpstream}/deliver`, { summary: "第一段" })).status).toBe(200);
    await desk.bridge.drain();
    expect((await taskOf(desk, auth, allWaiter)).workflowState).toBe("waiting_dependencies");
    const secondRun = tokenFor(session, allUpstream);
    expect((await agent(desk, secondRun, "POST", `/api/agent/v1/tasks/${allUpstream}/deliver`, { summary: "第二段" })).status).toBe(200);
    await desk.bridge.drain();
    expect((await taskOf(desk, auth, allWaiter)).workflowState).toBe("running");

    const humanUpstream = await makeTask(desk, auth, projectId, "人类目标", templateId);
    const humanWaiter = await makeTask(desk, auth, projectId, "人类等待", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${humanUpstream}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${humanWaiter}/start`, {})).status).toBe(200);
    const humanTask = await taskOf(desk, auth, humanWaiter);
    const missing = await json(desk, auth, "POST", `/api/tasks/${humanWaiter}/stage-wait`, {
      conditions: [{ targetTaskId: humanUpstream, eventType: "task.done" }],
    });
    expect(missing.status).toBe(400);
    expect((await missing.json()).error.code).toBe("expected_run_required");
    const declared = await json(desk, auth, "POST", `/api/tasks/${humanWaiter}/stage-wait`, {
      expectedRunId: humanTask.currentRunId,
      conditions: [{ targetTaskId: humanUpstream, eventType: "task.done" }],
    });
    expect(declared.status).toBe(200);
    expect(await declared.json()).toMatchObject({ waited: true, remoteStopped: false });

    const deskToken = await issueToken(desk, auth, "等待管理");
    const deskUpstream = await makeTask(desk, auth, projectId, "管理目标", templateId);
    const deskWaiter = await makeTask(desk, auth, projectId, "管理等待", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${deskUpstream}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${deskWaiter}/start`, {})).status).toBe(200);
    const deskTask = await taskOf(desk, auth, deskWaiter);
    const deskWait = await agent(desk, deskToken, "POST", `/api/agent/v1/tasks/${deskWaiter}/stage-wait`, {
      expectedRunId: deskTask.currentRunId,
      conditions: [{ targetTaskId: deskUpstream, eventType: "task.closed" }],
    });
    expect(deskWait.status).toBe(200);

    const reuseUpstream = await makeTask(desk, auth, projectId, "复用上游", reusedTemplate);
    const reuseWaiter = await makeTask(desk, auth, projectId, "复用等待", reusedTemplate);
    expect((await json(desk, auth, "POST", `/api/tasks/${reuseUpstream}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${reuseWaiter}/start`, {})).status).toBe(200);
    const reuseSource = await taskOf(desk, auth, reuseUpstream);
    const reuseCreates = session.creates.filter((item) => item.options.env?.FOLIO_TASK_ID === reuseWaiter).length;
    expect((await agent(desk, tokenFor(session, reuseWaiter), "POST", `/api/agent/v1/tasks/${reuseWaiter}/stage-wait`, {
      reason: `复用 ${secretPassword}`,
      conditions: [{ targetTaskId: reuseUpstream, targetStageId: reuseSource.stages[0]!.id, eventType: "stage.delivered" }],
    })).status).toBe(200);
    expect((await agent(desk, tokenFor(session, reuseUpstream), "POST", `/api/agent/v1/tasks/${reuseUpstream}/deliver`, { summary: "复用触发" })).status).toBe(200);
    await desk.bridge.drain();
    expect(session.creates.filter((item) => item.options.env?.FOLIO_TASK_ID === reuseWaiter).length).toBe(reuseCreates);
    const resent = session.sends.at(-1)?.text ?? "";
    expect(resent).toContain("stage.delivered");
    expect(resent).not.toContain(secretPassword);
    expect((await taskOf(desk, auth, reuseWaiter)).workflowState).toBe("running");

    const freshUpstream = await makeTask(desk, auth, projectId, "新开会话", templateId);
    const freshWaiter = await makeTask(desk, auth, projectId, "新建等待", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${freshUpstream}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${freshWaiter}/start`, {})).status).toBe(200);
    const freshSource = await taskOf(desk, auth, freshUpstream);
    const freshCreates = session.creates.filter((item) => item.options.env?.FOLIO_TASK_ID === freshWaiter).length;
    expect((await agent(desk, tokenFor(session, freshWaiter), "POST", `/api/agent/v1/tasks/${freshWaiter}/stage-wait`, {
      conditions: [{ targetTaskId: freshUpstream, targetStageId: freshSource.stages[0]!.id, eventType: "stage.delivered" }],
    })).status).toBe(200);
    expect((await agent(desk, tokenFor(session, freshUpstream), "POST", `/api/agent/v1/tasks/${freshUpstream}/deliver`, { summary: "新建触发" })).status).toBe(200);
    await desk.bridge.drain();
    expect(session.creates.filter((item) => item.options.env?.FOLIO_TASK_ID === freshWaiter).length).toBe(freshCreates + 1);

    const heldUpstream = await makeTask(desk, auth, projectId, "受阻上游", templateId);
    const heldWaiter = await makeTask(desk, auth, projectId, "受阻等待", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${heldUpstream}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${heldWaiter}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "PATCH", `/api/tasks/${heldWaiter}`, { status: "blocked" })).status).toBe(200);
    const heldSource = await taskOf(desk, auth, heldUpstream);
    expect((await agent(desk, tokenFor(session, heldWaiter), "POST", `/api/agent/v1/tasks/${heldWaiter}/stage-wait`, {
      conditions: [{ targetTaskId: heldUpstream, targetStageId: heldSource.stages[0]!.id, eventType: "stage.delivered" }],
    })).status).toBe(200);
    expect((await taskOf(desk, auth, heldWaiter)).status).toBe("blocked");
    expect((await agent(desk, tokenFor(session, heldUpstream), "POST", `/api/agent/v1/tasks/${heldUpstream}/deliver`, { summary: "受阻触发" })).status).toBe(200);
    await desk.bridge.drain();
    const held = await taskOf(desk, auth, heldWaiter);
    expect(held.workflowState).toBe("running");
    expect(held.status).toBe("blocked");

    const lateUpstream = await makeTask(desk, auth, projectId, "迟到上游", templateId);
    const lateWaiter = await makeTask(desk, auth, projectId, "迟到回执", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${lateUpstream}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${lateWaiter}/start`, {})).status).toBe(200);
    expect((await agent(desk, tokenFor(session, lateWaiter), "POST", `/api/agent/v1/tasks/${lateWaiter}/stage-wait`, {
      conditions: [{ targetTaskId: lateUpstream, eventType: "task.done" }],
    })).status).toBe(200);
    session.releaseWait({ status: "idle", error: null, lastMessage: "迟到停下" });
    session.releaseWait({ status: "error", error: "迟到失败", lastMessage: null });
    await setImmediate();
    const late = await taskOf(desk, auth, lateWaiter);
    expect(late.workflowState).toBe("waiting_dependencies");
    expect(late.currentRunId).toBeNull();
    expect(late.stages[0]?.status).toBe("active");

    const rejectUpstream = await makeTask(desk, auth, projectId, "打回目标", templateId);
    const rejectWaiter = await makeTask(desk, auth, projectId, "打回取消", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${rejectUpstream}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${rejectWaiter}/start`, {})).status).toBe(200);
    const rejectStageId = (await taskOf(desk, auth, rejectWaiter)).stages[0]!.id;
    expect((await agent(desk, tokenFor(session, rejectWaiter), "POST", `/api/agent/v1/tasks/${rejectWaiter}/stage-wait`, {
      conditions: [{ targetTaskId: rejectUpstream, eventType: "task.done" }],
    })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${rejectWaiter}/stages/${rejectStageId}/reject`, {
      reason: "不等了",
      expectedRunId: null,
    })).status).toBe(200);
    const rejectCreates = session.creates.filter((item) => item.options.env?.FOLIO_TASK_ID === rejectWaiter).length;
    expect((await agent(desk, tokenFor(session, rejectUpstream), "POST", `/api/agent/v1/tasks/${rejectUpstream}/deliver`, { summary: "打回后迟到" })).status).toBe(200);
    expect(session.creates.filter((item) => item.options.env?.FOLIO_TASK_ID === rejectWaiter).length).toBe(rejectCreates);
    expect((await taskOf(desk, auth, rejectWaiter)).workflowState).not.toBe("waiting_dependencies");

    const closeUpstream = await makeTask(desk, auth, projectId, "关闭目标", templateId);
    const closeWaiter = await makeTask(desk, auth, projectId, "关闭取消", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${closeUpstream}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${closeWaiter}/start`, {})).status).toBe(200);
    expect((await agent(desk, tokenFor(session, closeWaiter), "POST", `/api/agent/v1/tasks/${closeWaiter}/stage-wait`, {
      conditions: [{ targetTaskId: closeUpstream, eventType: "task.done" }],
    })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${closeWaiter}/close`, { reason: "直接关闭", expectedRunId: null })).status).toBe(200);
    expect((await agent(desk, tokenFor(session, closeUpstream), "POST", `/api/agent/v1/tasks/${closeUpstream}/deliver`, { summary: "关闭后迟到" })).status).toBe(200);
    expect((await taskOf(desk, auth, closeWaiter)).status).toBe("closed");

    const deletedUpstream = await makeTask(desk, auth, projectId, "会被删除", templateId);
    const deletedWaiter = await makeTask(desk, auth, projectId, "等已删除", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${deletedUpstream}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${deletedWaiter}/start`, {})).status).toBe(200);
    const deletedSource = await taskOf(desk, auth, deletedUpstream);
    expect((await agent(desk, tokenFor(session, deletedWaiter), "POST", `/api/agent/v1/tasks/${deletedWaiter}/stage-wait`, {
      conditions: [{ targetTaskId: deletedUpstream, targetStageId: deletedSource.stages[0]!.id, eventType: "stage.delivered" }],
    })).status).toBe(200);
    expect((await json(desk, auth, "DELETE", `/api/tasks/${deletedUpstream}`)).status).toBe(200);
    const deletedView = await taskOf(desk, auth, deletedWaiter);
    expect(deletedView.workflowState).toBe("waiting_dependencies");
    expect(deletedView.stageWait?.blocked).toBe(true);
    const inbox = await json(desk, auth, "GET", "/api/inbox");
    const items = ((await inbox.json()) as { items: Array<{ taskId: string; reason: string; detail: string }> }).items;
    const warning = items.find((item) => item.taskId === deletedWaiter);
    expect(warning?.reason).toBe("stage_wait_blocked");
    expect(warning?.detail).toContain("会被删除");
    expect(warning?.detail).not.toContain(deletedUpstream);
    expect(warning?.detail).toContain("不会完成");

    const lastTemplate = await makeTemplate(desk, auth, [{ ...stage("末段", "agent", 0), allowAgentSpawnTasks: true }]);
    const lastTask = await makeTask(desk, auth, projectId, "末段任务", lastTemplate);
    expect((await json(desk, auth, "POST", `/api/tasks/${lastTask}/start`, {})).status).toBe(200);
    const lastSpawn = await agent(desk, tokenFor(session, lastTask), "POST", `/api/agent/v1/tasks/${lastTask}/child-tasks`, {
      tasks: [{ title: "末段子任务", templateId }],
    });
    expect(lastSpawn.status).toBe(400);
    expect((await lastSpawn.json()).error.code).toBe("last_stage");
    const tooMany = await agent(desk, tokenFor(session, lastTask), "POST", `/api/agent/v1/tasks/${lastTask}/child-tasks`, {
      tasks: Array.from({ length: 21 }, (_, index) => ({ title: `超额${index}`, waitForCompletion: false })),
    });
    expect(tooMany.status).toBe(400);
    expect((await tooMany.json()).error.code).toBe("bad_field");
    expect(desk.store.tasks.listTaskLinks(lastTask)).toEqual([]);
  });

  it("wakes a satisfied stage wait when the desk starts again", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, "重启", connectionId, 4);
    const templateId = await makeTemplate(desk, auth, [stage("先做", "agent", 0), stage("后做", "agent", 1)]);
    const upstreamId = await makeTask(desk, auth, projectId, "重启上游", templateId);
    const waiterId = await makeTask(desk, auth, projectId, "重启等待", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${upstreamId}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${waiterId}/start`, {})).status).toBe(200);
    const upstream = await taskOf(desk, auth, upstreamId);
    expect((await agent(desk, tokenFor(session, waiterId), "POST", `/api/agent/v1/tasks/${waiterId}/stage-wait`, {
      conditions: [{ targetTaskId: upstreamId, targetStageId: upstream.stages[0]!.id, eventType: "stage.delivered" }],
    })).status).toBe(200);
    const dataDir = desk.dataDir;
    const root = desk.root;
    opened.pop();
    await desk.close();
    const raw = new Database(path.join(dataDir, "desk.sqlite"));
    raw.prepare("UPDATE task_stages SET status = 'delivered' WHERE id = ?").run(upstream.stages[0]!.id);
    raw.close();
    const nextSession = new FakeSession();
    nextSession.holdWaits = true;
    const again = openFolio(
      { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
      { opener: () => nextSession, waitTimeoutMs: 30 },
    );
    opened.push({ root, close: again.close });
    await again.start();
    const resumed = again.store.tasks.getTask(waiterId);
    expect(resumed?.workflow_state).toBe("running");
    expect(resumed?.current_stage_id).toBe(again.store.workflow.listTaskStages(waiterId)[0]?.id);
    expect(nextSession.creates.some((item) => item.options.env?.FOLIO_TASK_ID === waiterId)).toBe(true);
    expect(nextSession.creates.at(-1)?.options.prompt ?? "").toContain("stage.delivered");
  });

  it("wakes a waiter when a queued task enters after the slot is released", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, "槽位", connectionId, 2);
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0)]);
    const holderId = await makeTask(desk, auth, projectId, "占槽", templateId);
    const waiterId = await makeTask(desk, auth, projectId, "等进入", templateId);
    const firstId = await makeTask(desk, auth, projectId, "先排队", templateId);
    const secondId = await makeTask(desk, auth, projectId, "后排队", templateId);
    desk.store.db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run("2020-01-01T00:00:00.000Z", firstId);
    desk.store.db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run("2020-01-02T00:00:00.000Z", secondId);
    expect((await json(desk, auth, "POST", `/api/tasks/${holderId}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${waiterId}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${firstId}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${secondId}/start`, {})).status).toBe(200);
    const second = await taskOf(desk, auth, secondId);
    expect(second.workflowState).toBe("waiting_slot");
    expect((await agent(desk, tokenFor(session, waiterId), "POST", `/api/agent/v1/tasks/${waiterId}/stage-wait`, {
      conditions: [{ targetTaskId: secondId, targetStageId: second.stages[0]!.id, eventType: "stage.entered" }],
    })).status).toBe(200);
    expect((await taskOf(desk, auth, secondId)).workflowState).toBe("waiting_slot");
    expect((await taskOf(desk, auth, waiterId)).workflowState).toBe("waiting_dependencies");
    const holder = await taskOf(desk, auth, holderId);
    expect((await json(desk, auth, "POST", `/api/tasks/${holderId}/close`, {
      reason: "让出槽位",
      expectedRunId: holder.currentRunId,
    })).status).toBe(200);
    const entered = await taskOf(desk, auth, secondId);
    const resumed = await taskOf(desk, auth, waiterId);
    expect(entered.workflowState).not.toBe("waiting_slot");
    expect(resumed.workflowState).not.toBe("waiting_dependencies");
    expect(["running", "waiting_slot"]).toContain(resumed.workflowState);
    expect(resumed.stages[0]?.status).not.toBe("delivered");
    expect(resumed.currentStageId).toBe(resumed.stages[0]?.id);
  });

  it("wakes a waiter when approving into the next stage", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, "通过", connectionId, 4);
    const templateId = await makeTemplate(desk, auth, [
      { ...stage("先做", "agent", 0), autoAdvance: false },
      stage("后做", "agent", 1),
    ]);
    const upstreamId = await makeTask(desk, auth, projectId, "待通过", templateId);
    const waiterId = await makeTask(desk, auth, projectId, "等后做", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${upstreamId}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${waiterId}/start`, {})).status).toBe(200);
    expect((await agent(desk, tokenFor(session, upstreamId), "POST", `/api/agent/v1/tasks/${upstreamId}/deliver`, { summary: "先做完" })).status).toBe(200);
    const upstream = await taskOf(desk, auth, upstreamId);
    expect(upstream.workflowState).toBe("waiting_human");
    expect((await agent(desk, tokenFor(session, waiterId), "POST", `/api/agent/v1/tasks/${waiterId}/stage-wait`, {
      conditions: [{ targetTaskId: upstreamId, targetStageId: upstream.stages[1]!.id, eventType: "stage.entered" }],
    })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${upstreamId}/stages/${upstream.stages[0]!.id}/approve`, {
      summary: "进入后做",
      expectedRunId: upstream.currentRunId,
    })).status).toBe(200);
    const resumed = await taskOf(desk, auth, waiterId);
    expect(resumed.workflowState).toBe("running");
    expect(resumed.currentStageId).toBe(resumed.stages[0]?.id);
  });
});

function assertEvent(event: EventDto, taskId: string, projectId: string) {
  expect(event).toMatchObject({
    taskId,
    projectId,
    seq: expect.any(Number),
    id: expect.any(String),
    type: expect.any(String),
    at: expect.any(String),
    payload: expect.any(Object),
  });
  expect("stageId" in event).toBe(true);
  expect("stageRunId" in event).toBe(true);
}

async function events(desk: OpenedFolio, auth: Auth, taskId?: string, afterSeq = 0) {
  const query = new URLSearchParams({ afterSeq: String(afterSeq), limit: "200" });
  if (taskId) query.set("taskId", taskId);
  const response = await json(desk, auth, "GET", `/api/task-events?${query}`);
  expect(response.status).toBe(200);
  return response.json() as Promise<{ events: EventDto[]; nextAfterSeq: number; hasMore: boolean }>;
}

async function readSome(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  // The response stays open after the persisted replay. The idle gap is the end of that burst;
  // a fake clock cannot advance the live stream read.
  for (;;) {
    const next = await Promise.race([
      reader.read(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 40)),
    ]);
    if (!next || next.done) break;
    text += decoder.decode(next.value);
  }
  await reader.cancel();
  return text;
}

async function boot(session: FakeSession) {
  const root = await mkdtemp(path.join(tmpdir(), "folio-events-"));
  const dataDir = path.join(root, "desk");
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 30 },
  );
  const passphrase = fixturePassphrase(desk.store);
  const wrapped = { ...desk, root, passphrase, session };
  opened.push({ root, close: wrapped.close });
  return wrapped;
}

async function connect(desk: OpenedFolio, auth: Auth) {
  const created = await json(desk, auth, "POST", "/api/connections", {
    name: "本机",
    url: "ws://127.0.0.1:6767/ws",
    password: secretPassword,
  });
  expect(created.status).toBe(201);
  const id = ((await created.json()) as { connection: { id: string } }).connection.id;
  expect((await json(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function makeProject(desk: OpenedFolio, auth: Auth, name: string, connectionId: string, maxConcurrency: number) {
  const response = await json(desk, auth, "POST", "/api/projects", {
    name, defaultConnectionId: connectionId, defaultCwd: "/work/app"
  });
  expect(response.status).toBe(201);
  const projectId = ((await response.json()) as { project: { id: string } }).project.id;
  if (maxConcurrency > 0) setProjectConcurrencyPool(desk.store, projectId, maxConcurrency);
  return projectId;
}

function stage(name: string, kind: "agent" | "human_only", position: number) {
  return {
    name,
    kind,
    position,
    promptTemplate: `${name}角色`,
    modelCandidates: [{ provider: "omp/test", modeId: null, thinkingOptionId: null }],
    autoAdvance: true,
    isolateWorkspace: false,
  };
}

async function makeTemplate(
  desk: OpenedFolio,
  auth: Auth,
  stages: Array<ReturnType<typeof stage> & { allowAgentSpawnTasks?: boolean }>,
  extra: { reuseStageAgent?: boolean } = {},
) {
  const response = await json(desk, auth, "POST", "/api/templates", {
    name: `模板-${stages[0]?.name}`,
    catalogConnectionId: catalogConnectionFor(desk.store),
    reuseStageAgent: false,
    ...extra,
    stages,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
}

async function makeTask(desk: OpenedFolio, auth: Auth, projectId: string, title: string, templateId: string | null, description = "") {
  const response = await json(desk, auth, "POST", "/api/tasks", { projectId, title, templateId, description });
  expect(response.status).toBe(201);
  return ((await response.json()) as { task: { id: string } }).task.id;
}

async function issueToken(desk: OpenedFolio, auth: Auth, name: string) {
  const response = await json(desk, auth, "POST", "/api/tokens", { name });
  expect(response.status).toBe(201);
  return ((await response.json()) as { secret: string }).secret;
}

async function taskOf(desk: OpenedFolio, auth: Auth, taskId: string) {
  const response = await json(desk, auth, "GET", `/api/tasks/${taskId}`);
  expect(response.status).toBe(200);
  const body = await response.json() as {
    task: { workflowState: string; status: string; currentStageId: string | null; currentRunId: string | null };
    stages: Array<{ id: string; status: string }>;
    runs: Array<{ taskStageId: string; attempt: number }>;
    stageWait: { blocked: boolean } | null;
  };
  return { ...body.task, stages: body.stages, runs: body.runs, stageWait: body.stageWait };
}

function tokenFor(session: FakeSession, taskId: string): string {
  return [...session.creates].reverse().find((item) => item.options.env?.FOLIO_TASK_ID === taskId)?.options.env?.FOLIO_TOKEN ?? "";
}

function promptFor(session: FakeSession, taskId: string): string {
  return [...session.creates].reverse().find((item) => item.options.env?.FOLIO_TASK_ID === taskId)?.options.prompt ?? "";
}

function columnDefault(store: FolioStore, table: "workflow_stages" | "task_stages"): string | null {
  const rows = store.db.prepare(`SELECT name, dflt_value FROM pragma_table_info('${table}')`).all() as Array<{ name: string; dflt_value: string | null }>;
  return rows.find((column) => column.name === "allow_agent_spawn_tasks")?.dflt_value ?? null;
}

function json(desk: OpenedFolio, auth: Auth, method: string, pathname: string, body?: unknown) {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

function agent(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown) {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

async function rpc(desk: OpenedFolio, token: string, method: string, params: unknown) {
  const response = await agent(desk, token, "POST", "/api/agent/v1/mcp", { jsonrpc: "2.0", id: 1, method, params });
  return response.json() as Promise<{ error?: { message: string }; result?: { tools?: unknown; content?: Array<{ text: string }> } }>;
}
