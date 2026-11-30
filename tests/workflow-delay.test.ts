import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { hashToken } from "../server/crypto.js";
import { DeskStore } from "../server/db.js";
import { computeStageWakeAt, WorkflowEngine } from "../server/domain/workflow.js";
import type { OpenedDesk } from "../server/open.js";
import { openDesk } from "../server/open.js";
import { authed, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("delay stage migration", () => {
  it("rebuilds old kind checks, keeps rows and foreign keys, and skips a second rebuild", () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-delay-migrate-"));
    const file = path.join(root, "desk.sqlite");
    const raw = new Database(file);
    raw.pragma("foreign_keys = ON");
    raw.exec(OLD_STAGE_SCHEMA);
    raw.prepare("INSERT INTO projects(id, name, summary, created_at, updated_at) VALUES ('prj_old', '旧项目', '', 't0', 't0')").run();
    raw.prepare(`INSERT INTO tasks(
      id, project_id, title, description, status, owner_type, owner_name, owner_agent_key,
      reviewer_name, next_action, acceptance_criteria, created_at, updated_at
    ) VALUES ('tsk_old', 'prj_old', '旧任务', '保留', 'backlog', 'human', '负责人', NULL, '负责人', '', '', 't0', 't0')`).run();
    raw.prepare(`INSERT INTO tasks(
      id, project_id, title, description, status, owner_type, owner_name, owner_agent_key,
      reviewer_name, next_action, acceptance_criteria, created_at, updated_at
    ) VALUES ('tsk_peer', 'prj_old', '对端', '', 'backlog', 'human', '负责人', NULL, '负责人', '', '', 't0', 't0')`).run();
    raw.prepare("INSERT INTO workflow_templates(id, name, description, created_at, updated_at) VALUES ('tpl_old', '旧模板', '说明', 't0', 't0')").run();
    raw.prepare(`INSERT INTO workflow_stages(
      id, template_id, position, name, kind, prompt_template, model_candidates_json, isolate_workspace, auto_advance, created_at, updated_at
    ) VALUES ('stg_old', 'tpl_old', 0, '开发', 'agent_auto', '留下', '[]', 0, 1, 't0', 't0')`).run();
    raw.prepare(`INSERT INTO task_stages(
      id, task_id, source_stage_id, position, name, kind, prompt_template, model_candidates_json, isolate_workspace, auto_advance, status, created_at, updated_at
    ) VALUES ('tstg_old', 'tsk_old', 'stg_old', 0, '开发快照', 'agent_auto', '留下', '[]', 0, 1, 'active', 't0', 't0')`).run();
    raw.prepare(`INSERT INTO stage_runs(
      id, task_id, task_stage_id, attempt, kind, status, candidate_index, fallback_history_json, started_at, updated_at
    ) VALUES ('run_old', 'tsk_old', 'tstg_old', 1, 'agent_auto', 'running', 0, '[]', 't0', 't0')`).run();
    raw.prepare(`INSERT INTO run_tokens(id, stage_run_id, task_id, token_hash, actor_name, created_at, revoked_at)
      VALUES ('rtok_old', 'run_old', 'tsk_old', 'hash_old', '开发 #1', 't0', NULL)`).run();
    raw.prepare(`INSERT INTO comments(id, task_id, stage_run_id, actor_type, actor_name, body, created_at)
      VALUES ('cmt_old', 'tsk_old', 'run_old', 'human', '负责人', '还在', 't0')`).run();
    raw.prepare(`INSERT INTO task_links(
      id, source_task_id, target_task_id, relation, unlock_stage_id, created_by, created_at
    ) VALUES ('lnk_old', 'tsk_old', 'tsk_peer', 'blocks', 'tstg_old', '负责人', 't0')`).run();
    raw.close();

    const store = new DeskStore(file);
    expect(store.db.pragma("foreign_key_check")).toEqual([]);
    expect(store.db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(store.getTask("tsk_old")?.description).toBe("保留");
    expect(store.getWorkflowTemplate("tpl_old")?.description).toBe("说明");
    expect(store.listWorkflowStages("tpl_old").map((stage) => stage.name)).toEqual(["开发"]);
    expect(store.getTaskStage("tstg_old")?.prompt_template).toBe("留下");
    expect(store.getStageRun("run_old")?.status).toBe("running");
    expect(store.getComment("cmt_old")?.stage_run_id).toBe("run_old");
    expect(store.listRunTokens("run_old")).toHaveLength(1);
    expect(store.getTaskLink("lnk_old")?.unlock_stage_id).toBe("tstg_old");
    for (const name of ["workflow_stages", "task_stages", "stage_runs"]) {
      const row = store.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as { sql: string };
      expect(row.sql).toContain("'delay'");
    }
    const runSql = store.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'stage_runs'").get() as { sql: string };
    expect(runSql.sql).toContain("'waiting_timer'");
    const indexes = new Set(
      (store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map((row) => row.name),
    );
    expect(indexes.has("idx_stage_runs_timer")).toBe(true);
    expect(indexes.has("idx_workflow_stages_template")).toBe(true);
    expect(indexes.has("idx_task_stages_task")).toBe(true);
    expect(indexes.has("idx_stage_runs_task")).toBe(true);
    expect(indexes.has("idx_stage_runs_stage")).toBe(true);

    store.db.prepare(`INSERT INTO workflow_stages(
      id, template_id, position, name, kind, prompt_template, model_candidates_json, isolate_workspace,
      delay_seconds, auto_advance, created_at, updated_at
    ) VALUES ('stg_delay', 'tpl_old', 1, '等待', 'delay', '', '[]', 0, 3600, 1, 't1', 't1')`).run();
    store.db.prepare(`INSERT INTO task_stages(
      id, task_id, source_stage_id, position, name, kind, prompt_template, model_candidates_json, isolate_workspace,
      delay_seconds, auto_advance, status, created_at, updated_at
    ) VALUES ('tstg_delay', 'tsk_old', 'stg_delay', 1, '等待', 'delay', '', '[]', 0, 3600, 1, 'active', 't1', 't1')`).run();
    store.db.prepare(`INSERT INTO stage_runs(
      id, task_id, task_stage_id, attempt, kind, status, candidate_index, fallback_history_json, wake_at, started_at, updated_at
    ) VALUES ('run_later', 'tsk_old', 'tstg_delay', 1, 'delay', 'waiting_timer', 0, '[]', '2026-02-01T00:00:00.000Z', 't1', 't1')`).run();
    store.db.prepare(`INSERT INTO stage_runs(
      id, task_id, task_stage_id, attempt, kind, status, candidate_index, fallback_history_json, wake_at, started_at, updated_at
    ) VALUES ('run_sooner', 'tsk_old', 'tstg_delay', 2, 'delay', 'waiting_timer', 0, '[]', '2026-01-01T00:00:00.000Z', 't1', 't1')`).run();
    store.db.prepare(`INSERT INTO stage_runs(
      id, task_id, task_stage_id, attempt, kind, status, candidate_index, fallback_history_json, wake_at, started_at, updated_at
    ) VALUES ('run_future', 'tsk_old', 'tstg_delay', 3, 'delay', 'waiting_timer', 0, '[]', '2099-01-01T00:00:00.000Z', 't1', 't1')`).run();
    expect(store.db.pragma("foreign_key_check")).toEqual([]);
    expect(store.listDueTimerStageRuns("2026-03-01T00:00:00.000Z").map((run) => run.id)).toEqual(["run_sooner", "run_later"]);
    store.db.exec("CREATE INDEX idx_delay_idempotency_probe ON workflow_stages(name)");
    store.close();

    const again = new DeskStore(file);
    expect(again.db.pragma("foreign_key_check")).toEqual([]);
    expect(again.getTask("tsk_old")?.description).toBe("保留");
    expect(again.getTask("tsk_old")?.current_run_id).toBe("run_sooner");
    expect(again.getStageRun("run_sooner")?.status).toBe("waiting_timer");
    expect(again.getStageRun("run_old")?.status).toBe("canceled");
    expect(again.getStageRun("run_later")?.status).toBe("canceled");
    expect(again.getStageRun("run_future")?.status).toBe("canceled");
    expect(again.getComment("cmt_old")?.body).toBe("还在");
    expect(again.listWorkflowStages("tpl_old").map((stage) => stage.id)).toEqual(["stg_old", "stg_delay"]);
    expect(again.listDueTimerStageRuns("2026-03-01T00:00:00.000Z").map((run) => run.id)).toEqual(["run_sooner"]);
    expect(again.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_delay_idempotency_probe'").get()).toEqual({
      name: "idx_delay_idempotency_probe",
    });
    expect(again.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%delay_rebuild%'").all()).toEqual([]);
    again.close();
    rmSync(root, { recursive: true, force: true });
  });
});

describe("delay stage validation", () => {
  it("rejects incomplete, conflicting, and illegal timer fields and accepts exactly one mode", async () => {
    const desk = await bootDesk();
    const auth = await login(desk.app, desk.passphrase);
    const rejected: unknown[][] = [
      [delayStage({})],
      [delayStage({ delaySeconds: 60, waitUntil: "2026-12-01T09:00:00Z" })],
      [delayStage({ delaySeconds: 60, waitUntilTime: "09:30" })],
      [delayStage({ waitUntil: "2026-12-01T09:00:00Z", waitUntilTime: "09:30" })],
      [delayStage({ delaySeconds: 0 })],
      [delayStage({ delaySeconds: -5 })],
      [delayStage({ delaySeconds: 1.5 })],
      [delayStage({ delaySeconds: 365 * 86400 + 1 })],
      [delayStage({ delaySeconds: "60" })],
      [delayStage({ waitUntil: "2026-12-01T09:00:00" })],
      [delayStage({ waitUntil: "2026-02-31T00:00:00Z" })],
      [delayStage({ waitUntil: "not-a-date" })],
      [delayStage({ waitUntilTime: "9:30" })],
      [delayStage({ waitUntilTime: "24:00" })],
      [delayStage({ waitUntilTime: "09:60" })],
      [delayStage({ waitUntilTime: "09:30:00" })],
      [delayStage({ waitUntilTime: "09:30", waitTimezone: "Mars/Olympus" })],
      [delayStage({ delaySeconds: 60, waitTimezone: "Asia/Shanghai" })],
      [delayStage({ waitUntil: "2026-12-01T09:00:00Z", waitTimezone: "Asia/Shanghai" })],
      [delayStage({ delaySeconds: 60, provider: "omp/viate/grok-4.7" })],
      [delayStage({ delaySeconds: 60, modelCandidates: [{ provider: "omp/viate/grok-4.7" }] })],
      [delayStage({ delaySeconds: 60, isolateWorkspace: true })],
      [{ name: "开发", kind: "agent", position: 0, provider: "omp/viate/grok-4.7", delaySeconds: 60 }],
      [{ name: "开发", kind: "human_only", position: 0, waitUntilTime: "09:30" }],
      [{ name: "开发", kind: "agent", position: 0, waitUntil: "2026-12-01T09:00:00Z" }],
      [{ name: "开发", kind: "agent", position: 0, waitTimezone: "Asia/Shanghai" }],
    ];
    for (const stages of rejected) {
      const response = await json(desk, auth, "POST", "/api/templates", { name: "坏定时", stages });
      expect(response.status, JSON.stringify(stages)).toBe(400);
    }

    const seconds = await json(desk, auth, "POST", "/api/templates", {
      name: "相对",
      stages: [delayStage({ delaySeconds: 36000, provider: null, modelCandidates: [], isolateWorkspace: false })],
    });
    expect(seconds.status).toBe(201);
    const secondsBody = await seconds.json() as { template: { id: string; stages: Array<Record<string, unknown>> } };
    expect(secondsBody.template.stages[0]).toMatchObject({
      kind: "delay",
      delaySeconds: 36000,
      waitUntil: null,
      waitUntilTime: null,
      waitTimezone: null,
      provider: null,
      modelCandidates: [],
      isolateWorkspace: false,
    });

    const absolute = await json(desk, auth, "POST", "/api/templates", {
      name: "绝对",
      stages: [delayStage({ waitUntil: "2026-12-01T09:00:00+08:00" })],
    });
    expect(absolute.status).toBe(201);
    expect(((await absolute.json()) as { template: { stages: Array<{ waitUntil: string }> } }).template.stages[0]?.waitUntil).toBe("2026-12-01T01:00:00.000Z");

    const daily = await json(desk, auth, "POST", "/api/templates", {
      name: "每日",
      stages: [delayStage({ waitUntilTime: "09:30" })],
    });
    expect(daily.status).toBe(201);
    expect(((await daily.json()) as { template: { stages: Array<{ waitUntilTime: string; waitTimezone: string }> } }).template.stages[0]).toMatchObject({
      waitUntilTime: "09:30",
      waitTimezone: "Asia/Shanghai",
    });

    const explicitZone = await json(desk, auth, "POST", "/api/templates", {
      name: "时区",
      stages: [delayStage({ waitUntilTime: "09:30", waitTimezone: "America/New_York" })],
    });
    expect(explicitZone.status).toBe(201);

    const nullable = await json(desk, auth, "POST", "/api/templates", {
      name: "空定时字段",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [{ name: "开发", kind: "agent", position: 0, provider: "omp/viate/grok-4.7", delaySeconds: null, waitUntil: null, waitUntilTime: null, waitTimezone: null }],
    });
    expect(nullable.status).toBe(201);

    const project = await makeProject(desk, auth, "快照", null, 0);
    const taskId = await makeTask(desk, auth, project, "拷贝", secondsBody.template.id);
    const detail = await load(desk, auth, taskId);
    expect(detail.stages[0]).toMatchObject({
      kind: "delay",
      delaySeconds: 36000,
      waitUntil: null,
      waitUntilTime: null,
      waitTimezone: null,
    });

    const identity = await json(desk, auth, "POST", "/api/identities", { displayName: "管家" });
    const agentKey = ((await identity.json()) as { identity: { agentKey: string } }).identity.agentKey;
    const token = await json(desk, auth, "POST", "/api/tokens", { agentKey, name: "管理", scope: "admin" });
    const secret = ((await token.json()) as { secret: string }).secret;
    const admin = await desk.app.request("http://localhost/api/agent/v1/templates", {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "管理坏模板", stages: [delayStage({ delaySeconds: 10, waitUntilTime: "09:30" })] }),
    });
    expect(admin.status).toBe(400);
    const mcp = await desk.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "create_template", arguments: { name: "MCP坏模板", stages: [delayStage({ waitUntilTime: "25:00" })] } },
      }),
    });
    expect(mcp.status).toBe(200);
    const mcpBody = await mcp.json() as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
    expect(mcpBody.result?.isError).toBe(true);
    expect(JSON.parse(mcpBody.result?.content?.[0]?.text ?? "{}").status).toBe(400);
  });
});

describe("computeStageWakeAt", () => {
  const base = {
    delay_seconds: null,
    wait_until: null,
    wait_until_time: null,
    wait_timezone: null,
  };

  it("adds relative seconds and normalizes an absolute timestamp", () => {
    const now = new Date("2026-06-01T00:00:00.000Z");
    expect(computeStageWakeAt({ ...base, delay_seconds: 10 * 3600 }, now)).toBe("2026-06-01T10:00:00.000Z");
    expect(computeStageWakeAt({ ...base, delay_seconds: 86400 }, now)).toBe("2026-06-02T00:00:00.000Z");
    expect(computeStageWakeAt({ ...base, wait_until: "2026-12-01T09:00:00+08:00" }, now)).toBe("2026-12-01T01:00:00.000Z");
    expect(computeStageWakeAt({ ...base, wait_until: "2026-12-01T09:00:00Z" }, now)).toBe("2026-12-01T09:00:00.000Z");
  });

  it("finds the next civil HH:mm across midnight, month, year, and DST", () => {
    const cases: Array<{ name: string; now: string; time: string; zone: string | null; want: string }> = [
      { name: "shanghai later today", now: "2026-06-01T00:00:00.000Z", time: "09:30", zone: "Asia/Shanghai", want: "2026-06-01T01:30:00.000Z" },
      { name: "shanghai exact minute rolls forward", now: "2026-06-01T01:30:00.000Z", time: "09:30", zone: null, want: "2026-06-02T01:30:00.000Z" },
      { name: "shanghai just passed", now: "2026-06-01T01:30:00.001Z", time: "09:30", zone: "Asia/Shanghai", want: "2026-06-02T01:30:00.000Z" },
      { name: "cross month", now: "2026-01-31T02:00:00.000Z", time: "09:30", zone: "Asia/Shanghai", want: "2026-02-01T01:30:00.000Z" },
      { name: "cross year", now: "2026-12-31T02:00:00.000Z", time: "09:30", zone: "Asia/Shanghai", want: "2027-01-01T01:30:00.000Z" },
      { name: "new york later same morning", now: "2026-01-15T13:00:00.000Z", time: "09:30", zone: "America/New_York", want: "2026-01-15T14:30:00.000Z" },
      { name: "new york winter next day", now: "2026-01-15T15:00:00.000Z", time: "09:30", zone: "America/New_York", want: "2026-01-16T14:30:00.000Z" },
      { name: "new york summer next day", now: "2026-07-15T14:00:00.000Z", time: "09:30", zone: "America/New_York", want: "2026-07-16T13:30:00.000Z" },
      { name: "spring-forward gap skips missing 02:30", now: "2026-03-08T06:30:00.000Z", time: "02:30", zone: "America/New_York", want: "2026-03-09T06:30:00.000Z" },
      { name: "fall-back first 01:30", now: "2026-11-01T05:00:00.000Z", time: "01:30", zone: "America/New_York", want: "2026-11-01T05:30:00.000Z" },
      { name: "fall-back second 01:30", now: "2026-11-01T05:45:00.000Z", time: "01:30", zone: "America/New_York", want: "2026-11-01T06:30:00.000Z" },
      { name: "fall-back next day", now: "2026-11-01T06:45:00.000Z", time: "01:30", zone: "America/New_York", want: "2026-11-02T06:30:00.000Z" },
      { name: "lord howe half-hour fallback", now: "2026-04-04T14:40:00.000Z", time: "01:45", zone: "Australia/Lord_Howe", want: "2026-04-04T14:45:00.000Z" },
    ];
    for (const item of cases) {
      expect(computeStageWakeAt({
        ...base,
        wait_until_time: item.time,
        wait_timezone: item.zone,
      }, new Date(item.now)), item.name).toBe(item.want);
    }
  });
});

describe("delay stage engine", () => {
  it("releases the only project slot during a relative delay, then starts the next agent when the timer is due", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    let clock = new Date("2026-06-01T00:00:00.000Z");
    const desk = await bootFlow(session, () => clock);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "排队", connectionId, 1);
    const templateX = await makeTemplate(desk, auth, [
      stage("开发", "agent", 0),
      delayStage({ name: "冷却", position: 1, delaySeconds: 10 * 3600 }),
      stage("审查", "agent", 2),
    ]);
    const templateY = await makeTemplate(desk, auth, [stage("插队", "agent", 0)]);
    const taskX = await makeTask(desk, auth, project, "主任务", templateX);
    const taskY = await makeTask(desk, auth, project, "排队任务", templateY);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskX}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskY}/start`, {})).status).toBe(200);
    expect(session.creates).toHaveLength(1);
    expect((await load(desk, auth, taskY)).task.workflowState).toBe("waiting_slot");

    let detail = await load(desk, auth, taskX);
    await desk.engine.deliverStage(taskX, detail.runs[0]!.id, { kind: "agent", name: "开发 #1", stageRunId: detail.runs[0]!.id }, { summary: "开发完" });
    detail = await load(desk, auth, taskX);
    expect(detail.task.workflowState).toBe("waiting_timer");
    expect(detail.task.status).toBe("in_progress");
    const waiting = detail.runs.find((run) => run.status === "waiting_timer");
    expect(waiting?.wakeAt).toBe("2026-06-01T10:00:00.000Z");
    expect(waiting?.kind).toBe("delay");
    expect(desk.store.listActivity(taskX).some((row) => row.kind === "stage_waiting_timer" && row.body.includes("2026-06-01T10:00:00.000Z"))).toBe(true);
    expect((await load(desk, auth, taskY)).task.workflowState).toBe("running");
    expect(session.creates).toHaveLength(2);
    const inbox = await (await desk.app.request("http://localhost/api/inbox", authed(auth))).json() as { items: Array<{ taskId: string }> };
    expect(inbox.items.some((item) => item.taskId === taskX)).toBe(false);

    clock = new Date("2026-06-01T09:00:00.000Z");
    await desk.engine.processDueTimers(clock);
    expect((await load(desk, auth, taskX)).task.workflowState).toBe("waiting_timer");
    expect(session.creates).toHaveLength(2);

    const queued = await load(desk, auth, taskY);
    await desk.engine.deliverStage(taskY, queued.runs[0]!.id, { kind: "agent", name: "插队 #1", stageRunId: queued.runs[0]!.id }, { summary: "让出槽位" });
    clock = new Date("2026-06-01T10:00:00.000Z");
    await desk.engine.processDueTimers(clock);
    detail = await load(desk, auth, taskX);
    expect(detail.runs.find((run) => run.kind === "delay")?.status).toBe("delivered");
    expect(detail.runs.find((run) => run.kind === "delay")?.deliverySummary).toBe("定时等待已到期");
    expect(detail.task.workflowState).toBe("running");
    expect(session.creates).toHaveLength(3);
    expect(session.creates[2]?.options.prompt).toContain("审查");
  });

  it("advances immediately when waitUntil is already in the past", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session, () => new Date("2026-06-01T00:00:00.000Z"));
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "过期", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [
      delayStage({ name: "已过点", position: 0, waitUntil: "2020-01-01T00:00:00Z" }),
      stage("开发", "agent", 1),
    ]);
    const taskId = await makeTask(desk, auth, project, "不要卡住", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const detail = await load(desk, auth, taskId);
    expect(detail.task.workflowState).toBe("running");
    expect(detail.runs.find((run) => run.kind === "delay")?.status).toBe("delivered");
    expect(session.creates).toHaveLength(1);
  });

  it("resumes a due waiting_timer run when the engine is rebuilt", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    let clock = new Date("2026-06-01T00:00:00.000Z");
    const desk = await bootFlow(session, () => clock);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "重启", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [
      delayStage({ name: "睡", position: 0, delaySeconds: 3600 }),
      stage("开发", "agent", 1),
    ]);
    const taskId = await makeTask(desk, auth, project, "恢复", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    expect((await load(desk, auth, taskId)).task.workflowState).toBe("waiting_timer");
    expect(session.creates).toHaveLength(0);
    await desk.engine.close();

    clock = new Date("2026-06-01T02:00:00.000Z");
    const restarted = new WorkflowEngine(desk.store, desk.bridge, "http://folio.test", 30, { now: () => clock, timerPollMs: 0 });
    try {
      await restarted.processDueTimers();
      const detail = await load(desk, auth, taskId);
      expect(detail.runs.find((run) => run.kind === "delay")?.status).toBe("delivered");
      expect(detail.task.workflowState).toBe("running");
      expect(session.creates).toHaveLength(1);
    } finally {
      await restarted.close();
    }
  });

  it("lets a human or admin skip a timer, lets them reject it, and keeps run tokens out", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session, () => new Date("2026-06-01T00:00:00.000Z"));
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "干预", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [
      stage("开发", "agent", 0),
      delayStage({ name: "等待", position: 1, delaySeconds: 86400 }),
      stage("审查", "agent", 2),
    ]);
    const taskId = await makeTask(desk, auth, project, "可跳过", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    let detail = await load(desk, auth, taskId);
    await desk.engine.deliverStage(taskId, detail.runs[0]!.id, { kind: "agent", name: "开发 #1", stageRunId: detail.runs[0]!.id }, { summary: "先做完" });
    detail = await load(desk, auth, taskId);
    const delayRun = detail.runs.find((run) => run.status === "waiting_timer");
    expect(delayRun).toBeTruthy();
    const raw = "folio_run_delay_should_fail";
    desk.store.insertRunToken({
      id: "rtok_delay",
      stage_run_id: delayRun!.id,
      task_id: taskId,
      token_hash: hashToken(raw),
      actor_name: "等待 #1",
      created_at: "2026-06-01T00:00:00.000Z",
      revoked_at: null,
    });
    const denied = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/deliver`, {
      method: "POST",
      headers: { authorization: `Bearer ${raw}`, "content-type": "application/json" },
      body: JSON.stringify({ summary: "越权" }),
    });
    expect(denied.status).toBe(403);
    expect((await load(desk, auth, taskId)).task.workflowState).toBe("waiting_timer");
    expect(desk.store.listRunTokens(delayRun!.id)[0]?.revoked_at).toBeNull();

    const identity = await json(desk, auth, "POST", "/api/identities", { displayName: "工人" });
    const agentKey = ((await identity.json()) as { identity: { agentKey: string } }).identity.agentKey;
    expect((await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { ownerType: "agent", ownerAgentKey: agentKey })).status).toBe(200);
    const workerToken = await json(desk, auth, "POST", "/api/tokens", { agentKey, name: "执行", scope: "task_worker" });
    const worker = ((await workerToken.json()) as { secret: string }).secret;
    const workerDenied = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/deliver`, {
      method: "POST",
      headers: { authorization: `Bearer ${worker}`, "content-type": "application/json" },
      body: JSON.stringify({ summary: "工人越权" }),
    });
    expect(workerDenied.status).toBe(403);
    expect((await load(desk, auth, taskId)).task.workflowState).toBe("waiting_timer");

    const adminToken = await json(desk, auth, "POST", "/api/tokens", { agentKey, name: "管理", scope: "admin", canApproveHumanStages: false });
    const admin = ((await adminToken.json()) as { secret: string }).secret;
    const approved = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/stages/${detail.stages[1]!.id}/approve`, {
      method: "POST",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: JSON.stringify({ summary: "提前过", expectedRunId: desk.store.getTask(taskId)?.current_run_id }),
    });
    expect(approved.status).toBe(200);
    detail = await load(desk, auth, taskId);
    expect(detail.runs.find((run) => run.kind === "delay")?.status).toBe("delivered");
    expect(detail.task.workflowState).toBe("running");
    expect(session.creates).toHaveLength(2);

    const rejectTemplate = await makeTemplate(desk, auth, [
      stage("开发", "agent", 0),
      delayStage({ name: "等待", position: 1, delaySeconds: 86400 }),
    ]);
    const rejectTask = await makeTask(desk, auth, project, "可打回", rejectTemplate);
    expect((await json(desk, auth, "POST", `/api/tasks/${rejectTask}/start`, {})).status).toBe(200);
    let rejectedDetail = await load(desk, auth, rejectTask);
    await desk.engine.deliverStage(rejectTask, rejectedDetail.runs[0]!.id, { kind: "agent", name: "开发 #1", stageRunId: rejectedDetail.runs[0]!.id }, { summary: "待打回" });
    rejectedDetail = await load(desk, auth, rejectTask);
    const before = session.creates.length;
    const rejected = await json(desk, auth, "POST", `/api/tasks/${rejectTask}/stages/${rejectedDetail.stages[1]!.id}/reject`, {
      targetStageId: rejectedDetail.stages[0]!.id,
      reason: "重做开发",
      expectedRunId: desk.store.getTask(rejectTask)?.current_run_id,
    });
    expect(rejected.status).toBe(200);
    rejectedDetail = await load(desk, auth, rejectTask);
    expect(rejectedDetail.runs.find((run) => run.kind === "delay")?.status).toBe("rejected");
    expect(rejectedDetail.task.workflowState).toBe("running");
    expect(session.creates.length).toBe(before + 1);
  });

  it("completes a trailing delay instead of parking it for another acceptance", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    let clock = new Date("2026-06-01T00:00:00.000Z");
    const desk = await bootFlow(session, () => clock);
    const auth = await login(desk.app, desk.passphrase);
    const project = await makeProject(desk, auth, "末段", null, 0);
    const templateId = await makeTemplate(desk, auth, [delayStage({ name: "最后等", position: 0, delaySeconds: 60 })]);
    const taskId = await makeTask(desk, auth, project, "不自动完成", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    clock = new Date("2026-06-01T00:01:00.000Z");
    await desk.engine.processDueTimers(clock);
    const detail = await load(desk, auth, taskId);
    expect(detail.task.status).toBe("done");
    expect(detail.task.workflowState).toBe("completed");
    const inbox = await (await desk.app.request("http://localhost/api/inbox", authed(auth))).json() as { items: Array<{ taskId: string; reason: string }> };
    expect(inbox.items.some((item) => item.taskId === taskId && item.reason === "awaiting_review")).toBe(false);

    const approveTemplate = await makeTemplate(desk, auth, [delayStage({ name: "人来收", position: 0, delaySeconds: 86400 })]);
    const approveTask = await makeTask(desk, auth, project, "人点完成", approveTemplate);
    expect((await json(desk, auth, "POST", `/api/tasks/${approveTask}/start`, {})).status).toBe(200);
    const waiting = await load(desk, auth, approveTask);
    const approved = await json(desk, auth, "POST", `/api/tasks/${approveTask}/stages/${waiting.stages[0]!.id}/approve`, {
      summary: "人提前收",
      expectedRunId: desk.store.getTask(approveTask)?.current_run_id,
    });
    expect(approved.status).toBe(200);
    const after = await load(desk, auth, approveTask);
    expect(after.task.status).toBe("done");
    expect(after.task.workflowState).toBe("completed");
  });

  it("wakes a downstream task when the blocking delay stage comes due", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    let clock = new Date("2026-06-01T00:00:00.000Z");
    const desk = await bootFlow(session, () => clock);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "依赖", connectionId, 0);
    const upstreamTemplate = await makeTemplate(desk, auth, [delayStage({ name: "上游等", position: 0, delaySeconds: 3600 })]);
    const downstreamTemplate = await makeTemplate(desk, auth, [stage("下游", "agent", 0)]);
    const upstream = await makeTask(desk, auth, project, "上游", upstreamTemplate);
    const downstream = await makeTask(desk, auth, project, "下游", downstreamTemplate);
    const upstreamDetail = await load(desk, auth, upstream);
    expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/links`, {
      targetTaskId: downstream,
      relation: "blocks",
      unlockStageId: upstreamDetail.stages[0]!.id,
    })).status).toBe(201);
    expect((await json(desk, auth, "POST", `/api/tasks/${downstream}/start`, {})).status).toBe(200);
    expect((await load(desk, auth, downstream)).task.workflowState).toBe("waiting_dependencies");
    expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/start`, {})).status).toBe(200);
    expect(session.creates).toHaveLength(0);
    clock = new Date("2026-06-01T00:30:00.000Z");
    await desk.engine.processDueTimers(clock);
    expect((await load(desk, auth, downstream)).task.workflowState).toBe("waiting_dependencies");
    clock = new Date("2026-06-01T01:00:00.000Z");
    await desk.engine.processDueTimers(clock);
    expect((await load(desk, auth, upstream)).runs[0]?.status).toBe("delivered");
    expect((await load(desk, auth, downstream)).task.workflowState).toBe("running");
    expect(session.creates).toHaveLength(1);
  });
});

const OLD_STAGE_SCHEMA = `
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  owner_type TEXT NOT NULL,
  owner_name TEXT NOT NULL,
  owner_agent_key TEXT,
  reviewer_name TEXT NOT NULL,
  next_action TEXT NOT NULL DEFAULT '',
  acceptance_criteria TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE workflow_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE workflow_stages (
  id TEXT PRIMARY KEY,
  template_id TEXT NOT NULL REFERENCES workflow_templates(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('agent_auto', 'agent_human', 'human_only')),
  prompt_template TEXT NOT NULL DEFAULT '',
  connection_id TEXT,
  cwd TEXT,
  provider TEXT,
  mode_id TEXT,
  thinking_option_id TEXT,
  model_candidates_json TEXT NOT NULL DEFAULT '[]',
  isolate_workspace INTEGER NOT NULL DEFAULT 0,
  auto_advance INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE task_stages (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  source_stage_id TEXT,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('agent_auto', 'agent_human', 'human_only')),
  prompt_template TEXT NOT NULL DEFAULT '',
  connection_id TEXT,
  cwd TEXT,
  provider TEXT,
  mode_id TEXT,
  thinking_option_id TEXT,
  model_candidates_json TEXT NOT NULL DEFAULT '[]',
  isolate_workspace INTEGER NOT NULL DEFAULT 0,
  auto_advance INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'active', 'delivered', 'rejected', 'skipped')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE stage_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  task_stage_id TEXT NOT NULL REFERENCES task_stages(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('agent_auto', 'agent_human', 'human_only')),
  status TEXT NOT NULL CHECK(status IN ('starting', 'running', 'waiting_human', 'awaiting_delivery', 'delivered', 'rejected', 'error', 'canceled')),
  connection_id TEXT,
  paseo_agent_id TEXT,
  paseo_agent_title TEXT,
  provider TEXT,
  candidate_index INTEGER NOT NULL DEFAULT 0,
  fallback_history_json TEXT NOT NULL DEFAULT '[]',
  cwd TEXT,
  delivery_summary TEXT,
  delivered_by TEXT,
  last_message TEXT,
  error TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE run_tokens (
  id TEXT PRIMARY KEY,
  stage_run_id TEXT NOT NULL REFERENCES stage_runs(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  actor_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE TABLE comments (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  stage_run_id TEXT REFERENCES stage_runs(id) ON DELETE SET NULL,
  actor_type TEXT NOT NULL CHECK(actor_type IN ('human', 'agent', 'system')),
  actor_name TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE task_links (
  id TEXT PRIMARY KEY,
  source_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  target_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  relation TEXT NOT NULL CHECK(relation IN ('relates_to', 'blocks', 'parent_of')),
  unlock_stage_id TEXT REFERENCES task_stages(id) ON DELETE SET NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(source_task_id, target_task_id, relation),
  CHECK(source_task_id <> target_task_id)
);
`;

function delayStage(patch: Record<string, unknown> & { position?: number; name?: string }) {
  return {
    name: patch.name ?? "等待",
    kind: "delay",
    position: patch.position ?? 0,
    promptTemplate: "",
    ...patch,
  };
}

function stage(name: string, kind: "agent" | "human_only", position: number) {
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

async function bootDesk(): Promise<OpenedDesk & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-delay-api-"));
  const dataDir = path.join(root, "desk");
  const desk = openDesk(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => new FakeSession(), waitTimeoutMs: 30, timerPollMs: 0 },
  );
  const passphrase = (await readFile(path.join(dataDir, "owner-passphrase.txt"), "utf8")).trim();
  const openedDesk = { ...desk, root, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

async function bootFlow(session: FakeSession, now: () => Date): Promise<OpenedDesk & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-delay-flow-"));
  const dataDir = path.join(root, "desk");
  const desk = openDesk(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 30, now, timerPollMs: 0 },
  );
  const passphrase = (await readFile(path.join(dataDir, "owner-passphrase.txt"), "utf8")).trim();
  const openedDesk = { ...desk, root, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

async function connect(desk: OpenedDesk, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const id = ((await created.json()) as { connection: { id: string } }).connection.id;
  expect((await json(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function makeProject(
  desk: OpenedDesk,
  auth: { cookie: string; csrf: string },
  name: string,
  connectionId: string | null,
  maxConcurrency: number,
): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/projects", {
    name,
    ...(connectionId ? { defaultConnectionId: connectionId, defaultCwd: "/work/app" } : {}),
    maxConcurrency,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { project: { id: string } }).project.id;
}

async function makeTemplate(desk: OpenedDesk, auth: { cookie: string; csrf: string }, stages: unknown[]): Promise<string> {
  const needsCatalog = stages.some((stage) => {
    if (!stage || typeof stage !== "object" || !("kind" in stage)) return false;
    return stage.kind === "agent";
  });
  const response = await json(desk, auth, "POST", "/api/templates", {
    name: "定时模板",
    ...(needsCatalog ? { catalogConnectionId: catalogConnectionFor(desk.store) } : {}),
    stages,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
}

async function makeTask(
  desk: OpenedDesk,
  auth: { cookie: string; csrf: string },
  projectId: string,
  title: string,
  templateId: string,
): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", {
    projectId,
    title,
    description: "等一等",
    acceptanceCriteria: "人能验收",
    templateId,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { task: { id: string } }).task.id;
}

async function load(desk: OpenedDesk, auth: { cookie: string; csrf: string }, taskId: string) {
  const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
  expect(response.status).toBe(200);
  return response.json() as Promise<{
    task: { id: string; status: string; workflowState: string };
    stages: Array<{ id: string; kind: string; status: string; delaySeconds: number | null; waitUntil: string | null; waitUntilTime: string | null; waitTimezone: string | null }>;
    runs: Array<{ id: string; kind: string; status: string; wakeAt: string | null; deliverySummary: string | null }>;
  }>;
}

function json(desk: OpenedDesk, auth: { cookie: string; csrf: string }, method: string, pathname: string, body: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, { method, body: JSON.stringify(body) })));
}
