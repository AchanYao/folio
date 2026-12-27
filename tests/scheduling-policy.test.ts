import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { SHARE_HEADER } from "../shared/share-link.js";
import { hashToken } from "../server/crypto.js";
import { activeRunningTaskCount, authed, bindRunToken, boot, catalogConnectionFor, cleanup, FakeSession, login, setProjectConcurrencyPool, withStoredRpcVersion, withStoredVersion } from "./helpers.js";
import { openFolio, type OpenedFolio } from "../server/open.js";

const opened: Array<{ root: string; close(): Promise<void> }> = [];

afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

describe("scheduling policy storage", () => {
  it("rejects a project scheduling rule and hides it from a share", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await open(session);
    const auth = await login(desk.app, desk.passphrase);
    const created = await json(desk, auth, "POST", "/api/projects", { name: "默认" });
    expect(created.status).toBe(201);
    const project = await projectOf(created);
    expect(project).not.toHaveProperty("schedulingPolicy");
    expect(project).not.toHaveProperty("maxConcurrency");

    for (const value of [null, "", "fifo", 1]) {
      const rejected = await json(desk, auth, "PATCH", `/api/projects/${project.id}`, { schedulingPolicy: value });
      expect(rejected.status).toBe(400);
      expect(await errorCode(rejected)).toBe("bad_field");
    }
    expect(await listed(desk, auth, project.id)).not.toHaveProperty("schedulingPolicy");
    const renamed = await json(desk, auth, "PATCH", `/api/projects/${project.id}`, { name: "只改名" });
    expect(renamed.status).toBe(200);
    expect(await projectOf(renamed)).toMatchObject({ name: "只改名" });

    const admin = await issueAdmin(desk, auth);
    const adminCreated = await agentJson(desk, admin, "POST", "/api/agent/v1/projects", { name: "管理省略" });
    expect(adminCreated.status).toBe(201);
    expect((await adminCreated.json() as { project: Record<string, unknown> }).project).not.toHaveProperty("schedulingPolicy");
    const adminSet = await agentJson(desk, admin, "PATCH", `/api/agent/v1/projects/${project.id}`, { schedulingPolicy: "earlier_first" });
    expect(adminSet.status).toBe(400);
    expect(await errorCode(adminSet)).toBe("bad_field");
    const adminKept = await agentJson(desk, admin, "PATCH", `/api/agent/v1/projects/${project.id}`, { summary: "不变" });
    expect((await adminKept.json() as { project: { summary: string } }).project).toMatchObject({
      summary: "不变",
    });
    for (const value of [null, "", "fifo", 1]) {
      const rejected = await agentJson(desk, admin, "PATCH", `/api/agent/v1/projects/${project.id}`, { schedulingPolicy: value });
      expect(rejected.status).toBe(400);
      expect(await errorCode(rejected)).toBe("bad_field");
    }

    const tools = await rpc(desk, admin, "tools/list", {});
    for (const name of ["create_project", "update_project"]) {
      expect(toolSchema(tools, name)).toBeNull();
    }
    const mcpCreated = await rpc(desk, admin, "tools/call", { name: "create_project", arguments: { name: "MCP 省略" } });
    expect(toolProject(mcpCreated)).not.toHaveProperty("schedulingPolicy");
    const mcpSet = await rpc(desk, admin, "tools/call", { name: "update_project", arguments: { projectId: project.id, schedulingPolicy: "continue_current" } });
    expect(toolCode(mcpSet)).toBe("bad_field");
    const mcpKept = await rpc(desk, admin, "tools/call", { name: "update_project", arguments: { id: project.id, name: "MCP 不改规则" } });
    expect(toolProject(mcpKept)).toMatchObject({ name: "MCP 不改规则" });
    expect(toolProject(mcpKept)).not.toHaveProperty("schedulingPolicy");
    for (const value of [null, "", "fifo", 1]) {
      const rejected = await rpc(desk, admin, "tools/call", { name: "update_project", arguments: { id: project.id, schedulingPolicy: value } });
      expect(toolCode(rejected)).toBe("bad_field");
    }

    const connection = await connect(desk, auth);
    expect((await json(desk, auth, "PATCH", `/api/projects/${project.id}`, { defaultConnectionId: connection, defaultCwd: "/work/app" })).status).toBe(200);
    const template = await makeTemplate(desk, auth, [agentStage("实现", 0)]);
    const taskId = await makeTask(desk, auth, project.id, "分享任务", template);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runToken = bindRunToken(desk.store, desk.store.tasks.getTask(taskId)!.current_run_id!);
    for (const token of [runToken]) {
      expect((await agentJson(desk, token, "POST", "/api/agent/v1/projects", { name: "越权" })).status).toBe(403);
      expect((await agentJson(desk, token, "PATCH", `/api/agent/v1/projects/${project.id}`, { schedulingPolicy: "earlier_first" })).status).toBe(403);
      expect(toolCode(await rpc(desk, token, "tools/call", { name: "update_project", arguments: { id: project.id, schedulingPolicy: "earlier_first" } }))).toBe("forbidden");
      expect((await agentJson(desk, token, "GET", "/api/agent/v1/settings/scheduling")).status).toBe(403);
      expect((await agentJson(desk, token, "PATCH", "/api/agent/v1/settings/scheduling", { schedulingPolicy: "earlier_first", version: 0 })).status).toBe(403);
      expect(toolCode(await rpc(desk, token, "tools/call", { name: "get_scheduling_settings", arguments: {} }))).toBe("forbidden");
      expect(toolCode(await rpc(desk, token, "tools/call", { name: "update_scheduling_settings", arguments: { schedulingPolicy: "earlier_first", version: 0 } }))).toBe("forbidden");
    }
    expect(await listed(desk, auth, project.id)).not.toHaveProperty("schedulingPolicy");

    const share = await json(desk, auth, "POST", `/api/tasks/${taskId}/shares`, { preset: "1h" });
    expect(share.status).toBe(201);
    const token = (await share.json() as { token: string }).token;
    const view = await desk.app.request("http://localhost/api/share", { headers: { [SHARE_HEADER]: token } });
    expect(view.status).toBe(200);
    const text = JSON.stringify(await view.json());
    expect(text).not.toContain("schedulingPolicy");
    expect(text).not.toContain("earlier_first");
    expect(text).not.toContain("continue_current");
  });

  it("lets a migrated legacy worker and admin write the rule, and keeps a revoked token out", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-schedule-legacy-"));
    const file = path.join(root, "desk.sqlite");
    const workerLive = ["desk", "legacy", "worker", "live", "token"].join("_");
    const adminLive = ["desk", "legacy", "admin", "live", "token"].join("_");
    const workerRevoked = ["desk", "legacy", "worker", "revoked", "token"].join("_");
    const raw = new Database(file);
    raw.exec(`CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE agent_tokens (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL,
      token_prefix TEXT NOT NULL,
      scope TEXT NOT NULL,
      can_approve_human_stages INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      revoked_at TEXT
    )`);
    raw.prepare("INSERT INTO projects(id, name, summary, created_at, updated_at) VALUES ('prj_old', '旧项目', '', 't0', 't0')").run();
    const insertToken = raw.prepare("INSERT INTO agent_tokens(id, name, token_hash, token_prefix, scope, can_approve_human_stages, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, 't0', ?)");
    insertToken.run("tok_worker", "旧工作者", hashToken(workerLive), workerLive.slice(0, 12), "task_worker", 0, null);
    insertToken.run("tok_admin", "旧管理员", hashToken(adminLive), adminLive.slice(0, 12), "admin", 1, null);
    insertToken.run("tok_revoked", "旧吊销", hashToken(workerRevoked), workerRevoked.slice(0, 12), "task_worker", 0, "t1");
    raw.close();
    const desk = openFolio({ DESK_DEMO: "0", DESK_DATA_DIR: root }, { opener: () => new FakeSession(), waitTimeoutMs: 30 });
    opened.push({ root, close: () => desk.close() });
    const columns = desk.store.db.prepare("PRAGMA table_info(projects)").all() as Array<{ name: string }>;
    expect(columns.some((column) => column.name === "scheduling_policy")).toBe(false);
    expect(desk.store.auth.listTokens().every((token) => token.scope === "admin")).toBe(true);
    for (const token of [workerLive, adminLive]) {
      const patched = await agentJson(desk, token, "PATCH", "/api/agent/v1/projects/prj_old", { name: "改过" });
      expect(patched.status).toBe(200);
      expect((await patched.json() as { project: { name: string } }).project.name).toBe("改过");
      const viaTool = await rpc(desk, token, "tools/call", { name: "update_project", arguments: { id: "prj_old", summary: "仍在" } });
      expect(toolProject(viaTool)).toMatchObject({ summary: "仍在" });
    }
    expect((await agentJson(desk, workerRevoked, "PATCH", "/api/agent/v1/projects/prj_old", { name: "拒绝" })).status).toBe(401);
    const denied = await desk.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${workerRevoked}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "update_project", arguments: { id: "prj_old", name: "拒绝" } } }),
    });
    expect(denied.status).toBe(401);
    expect((await agentJson(desk, workerLive, "PATCH", "/api/agent/v1/projects/prj_old", { schedulingPolicy: "earlier_first" })).status).toBe(400);
  });
});

describe("earlier submitted tasks get the slot", () => {
  it("prioritizes an existing wait batch before a new continuation (anti-starvation) while favoring continuation within the same batch under continue_current", async () => {
    // Across wait batches: existing waiter (batch 1) is not starved by a later stage continuation.
    const fx = await stageDesk("continue_current", 1);
    const older = await makeTask(fx.desk, fx.auth, fx.project, "更早", fx.single);
    const later = await makeTask(fx.desk, fx.auth, fx.project, "较晚", fx.twoAgents);
    await start(fx, later);
    await start(fx, older);
    expect(fx.desk.store.tasks.getTask(older)).toMatchObject({ workflow_state: "waiting_slot" });
    const runId = fx.desk.store.tasks.getTask(later)!.current_run_id;
    const creates = fx.session.creates.length;
    await deliver(fx, later);
    expect(fx.session.creates).toHaveLength(creates + 1);
    expect(fx.desk.store.tasks.getTask(older)).toMatchObject({ workflow_state: "running" });
    expect(fx.desk.store.tasks.getTask(later)).toMatchObject({ workflow_state: "waiting_slot", current_stage_id: stage(fx, later, "第二").id });
    expect(fx.desk.store.runs.getStageRun(runId!)?.status).toBe("delivered");

    // Within the same unlock batch: continue_current prioritizes direct stage continuation over an earlier-created unlocked dependent.
    const sameBatch = await stageDesk("continue_current", 1);
    const earlyDep = await makeTask(sameBatch.desk, sameBatch.auth, sameBatch.project, "更早依赖", sameBatch.single);
    const source = await makeTask(sameBatch.desk, sameBatch.auth, sameBatch.project, "较晚续跑", sameBatch.twoAgents);
    await start(sameBatch, source);
    await linkBlock(sameBatch, source, earlyDep, "实现", "2020-01-01T00:00:00.000Z");
    await start(sameBatch, earlyDep);
    expect(sameBatch.desk.store.tasks.getTask(earlyDep)?.workflow_state).toBe("waiting_dependencies");
    await deliver(sameBatch, source);
    expect(sameBatch.desk.store.tasks.getTask(source)).toMatchObject({ workflow_state: "running", current_stage_id: stage(sameBatch, source, "第二").id });
    expect(sameBatch.desk.store.tasks.getTask(earlyDep)?.workflow_state).toBe("waiting_slot");
  });

  it("does not cancel a live run when the rule changes, and applies the new rule on the next same-batch unlock", async () => {
    const fx = await stageDesk("continue_current", 1);
    const older = await makeTask(fx.desk, fx.auth, fx.project, "更早", fx.single);
    const later = await makeTask(fx.desk, fx.auth, fx.project, "较晚", fx.twoAgents);
    await start(fx, later);
    await linkBlock(fx, later, older, "实现", "2020-01-01T00:00:00.000Z");
    await start(fx, older);
    const runId = fx.desk.store.tasks.getTask(later)!.current_run_id!;
    const creates = fx.session.creates.length;
    expect((await setScheduling(fx.desk, fx.auth, "earlier_first")).status).toBe(200);
    expect(fx.desk.store.runs.getStageRun(runId)?.status).not.toBe("canceled");
    expect(fx.desk.store.tasks.getTask(later)?.current_run_id).toBe(runId);
    expect(fx.session.creates).toHaveLength(creates);
    await deliver(fx, later);
    expect(fx.desk.store.tasks.getTask(later)?.workflow_state).toBe("waiting_slot");
    expect(fx.desk.store.tasks.getTask(older)?.workflow_state).toBe("running");

    const back = await stageDesk("earlier_first", 1);
    const waiting = await makeTask(back.desk, back.auth, back.project, "更早", back.single);
    const running = await makeTask(back.desk, back.auth, back.project, "较晚", back.twoAgents);
    await start(back, running);
    await linkBlock(back, running, waiting, "实现", "2020-01-01T00:00:00.000Z");
    await start(back, waiting);
    const live = back.desk.store.tasks.getTask(running)!.current_run_id!;
    const before = back.session.creates.length;
    expect((await setScheduling(back.desk, back.auth, "continue_current")).status).toBe(200);
    expect(back.desk.store.runs.getStageRun(live)?.status).not.toBe("canceled");
    expect(back.session.creates).toHaveLength(before);
    await deliver(back, running);
    expect(back.desk.store.tasks.getTask(running)).toMatchObject({ workflow_state: "running", current_stage_id: stage(back, running, "第二").id });
    expect(back.desk.store.tasks.getTask(waiting)?.workflow_state).toBe("waiting_slot");
  });

  it("yields a free slot to the older waiting task, including an id tie, and ignores other states and projects", async () => {
    const fx = await stageDesk("earlier_first", 1);
    const older = await makeTask(fx.desk, fx.auth, fx.project, "更早", fx.single);
    const later = await makeTask(fx.desk, fx.auth, fx.project, "较晚", fx.twoAgents);
    await start(fx, later);
    await start(fx, older);
    const creates = fx.session.creates.length;
    await deliver(fx, later);
    expect(fx.session.creates).toHaveLength(creates + 1);
    expect(fx.desk.store.tasks.getTask(later)).toMatchObject({
      workflow_state: "waiting_slot",
      current_stage_id: stage(fx, later, "第二").id,
    });
    expect(activeRunningTaskCount(fx.desk.store, fx.project)).toBe(1);
    expect(fx.desk.store.tasks.getTask(older)?.workflow_state).toBe("running");
    expect(fx.desk.store.collaboration.listActivity(later).some((item) => item.kind === "waiting_slot")).toBe(true);
    await deliver(fx, older);
    expect(fx.desk.store.tasks.getTask(later)).toMatchObject({ workflow_state: "running", current_stage_id: stage(fx, later, "第二").id });

    const tie = await stageDesk("earlier_first", 1);
    const first = await makeTask(tie.desk, tie.auth, tie.project, "甲", tie.twoAgents);
    const second = await makeTask(tie.desk, tie.auth, tie.project, "乙", tie.twoAgents);
    const [low, high] = [first, second].sort();
    tie.desk.store.db.prepare("UPDATE tasks SET created_at = ? WHERE id IN (?, ?)").run("2026-12-08T00:00:00.000Z", low, high);
    await start(tie, high);
    await start(tie, low);
    await deliver(tie, high);
    expect(tie.desk.store.tasks.getTask(low)?.workflow_state).toBe("running");
    expect(tie.desk.store.tasks.getTask(high)?.workflow_state).toBe("waiting_slot");

    const younger = await stageDesk("earlier_first", 1);
    const running = await makeTask(younger.desk, younger.auth, younger.project, "先跑", younger.twoAgents);
    const laterWaiter = await makeTask(younger.desk, younger.auth, younger.project, "更晚", younger.single);
    await start(younger, running);
    await linkBlock(younger, running, laterWaiter, "实现", "2020-01-01T00:00:00.000Z");
    await start(younger, laterWaiter);
    await deliver(younger, running);
    expect(younger.desk.store.tasks.getTask(running)).toMatchObject({ workflow_state: "running", current_stage_id: stage(younger, running, "第二").id });
    expect(younger.desk.store.tasks.getTask(laterWaiter)?.workflow_state).toBe("waiting_slot");

    const other = await stageDesk("earlier_first", 1);
    const elsewhere = await json(other.desk, other.auth, "POST", "/api/projects", {
      name: "另一项目",
      defaultConnectionId: other.connection,
      defaultCwd: "/work/app",
    });
    const otherProject = (await projectOf(elsewhere)).id;
    setProjectConcurrencyPool(other.desk.store, otherProject, 1);
    const foreign = await makeTask(other.desk, other.auth, otherProject, "外项目", other.single);
    const homeRunner = await makeTask(other.desk, other.auth, otherProject, "占槽", other.single);
    await start(other, homeRunner);
    await start(other, foreign);
    expect(other.desk.store.tasks.getTask(foreign)?.workflow_state).toBe("waiting_slot");
    const local = await makeTask(other.desk, other.auth, other.project, "本项目", other.twoAgents);
    await start(other, local);
    await deliver(other, local);
    expect(other.desk.store.tasks.getTask(local)).toMatchObject({ workflow_state: "running", current_stage_id: stage(other, local, "第二").id });
    expect(other.desk.store.tasks.getTask(foreign)?.workflow_state).toBe("waiting_slot");

    const human = await stageDesk("earlier_first", 1);
    const paused = await makeTask(human.desk, human.auth, human.project, "等人", human.agentThenHuman);
    const next = await makeTask(human.desk, human.auth, human.project, "后续", human.twoAgents);
    await start(human, paused);
    await deliver(human, paused);
    expect(human.desk.store.tasks.getTask(paused)?.workflow_state).toBe("waiting_human");
    await start(human, next);
    await deliver(human, next);
    expect(human.desk.store.tasks.getTask(next)).toMatchObject({ workflow_state: "running", current_stage_id: stage(human, next, "第二").id });
  });

  it("enters a human or future delay immediately, yields after an already-due delay, and skips the queue when concurrency is unlimited", async () => {
    const human = await stageDesk("earlier_first", 1);
    const older = await makeTask(human.desk, human.auth, human.project, "更早", human.single);
    const later = await makeTask(human.desk, human.auth, human.project, "较晚", human.agentThenHuman);
    await start(human, later);
    await start(human, older);
    await deliver(human, later);
    expect(human.desk.store.tasks.getTask(later)?.workflow_state).toBe("waiting_human");
    expect(human.desk.store.tasks.getTask(older)?.workflow_state).toBe("running");

    const future = await stageDesk("earlier_first", 1);
    const queued = await makeTask(future.desk, future.auth, future.project, "更早", future.single);
    const delayed = await makeTask(future.desk, future.auth, future.project, "较晚", future.futureDelay);
    await start(future, delayed);
    await start(future, queued);
    await deliver(future, delayed);
    expect(future.desk.store.tasks.getTask(delayed)).toMatchObject({
      workflow_state: "waiting_timer",
      current_stage_id: stage(future, delayed, "等待").id,
    });
    expect(future.desk.store.tasks.getTask(queued)?.workflow_state).toBe("running");

    const due = await stageDesk("earlier_first", 1);
    const first = await makeTask(due.desk, due.auth, due.project, "更早", due.single);
    const second = await makeTask(due.desk, due.auth, due.project, "较晚", due.dueDelay);
    await start(due, second);
    await start(due, first);
    const creates = due.session.creates.length;
    await deliver(due, second);
    expect(due.desk.store.tasks.getTask(first)?.workflow_state).toBe("running");
    expect(due.desk.store.tasks.getTask(second)).toMatchObject({
      workflow_state: "waiting_slot",
      current_stage_id: stage(due, second, "第三").id,
    });
    expect(due.session.creates).toHaveLength(creates + 1);

    for (const policy of ["continue_current", "earlier_first"] as const) {
      const openLimit = await stageDesk(policy, 0);
      const tasks = [];
      for (const title of ["一", "二", "三"]) tasks.push(await makeTask(openLimit.desk, openLimit.auth, openLimit.project, title, openLimit.single));
      for (const taskId of tasks) await start(openLimit, taskId);
      expect(tasks.map((id) => openLimit.desk.store.tasks.getTask(id)?.workflow_state)).toEqual(["running", "running", "running"]);
    }
  });

  it("assigns free slots in created order, preserves a rejection across a yield, and keeps draining after the head waits on a predecessor", async () => {
    const raised = await stageDesk("earlier_first", 1);
    const filler = await makeTask(raised.desk, raised.auth, raised.project, "占槽", raised.single);
    const ids = [];
    for (const title of ["A", "B", "C", "D"]) ids.push(await makeTask(raised.desk, raised.auth, raised.project, title, raised.single));
    await start(raised, filler);
    for (const id of ids) await start(raised, id);
    expect(ids.every((id) => raised.desk.store.tasks.getTask(id)?.workflow_state === "waiting_slot")).toBe(true);
    await deliver(raised, filler);
    expect(raised.desk.store.tasks.getTask(ids[0]!)?.workflow_state).toBe("running");
    expect((await setProjectPoolViaApi(raised.desk, raised.auth, raised.project, 3)).status).toBe(200);
    expect(ids.map((id) => raised.desk.store.tasks.getTask(id)?.workflow_state)).toEqual(["running", "running", "running", "waiting_slot"]);

    const rejected = await stageDesk("earlier_first", 1);
    const older = await makeTask(rejected.desk, rejected.auth, rejected.project, "更早", rejected.single);
    const later = await makeTask(rejected.desk, rejected.auth, rejected.project, "较晚", rejected.candidates);
    await start(rejected, later);
    await start(rejected, older);
    const source = stage(rejected, later, "实现");
    const runId = rejected.desk.store.tasks.getTask(later)!.current_run_id!;
    const response = await json(rejected.desk, rejected.auth, "POST", `/api/tasks/${later}/stages/${source.id}/reject`, {
      targetStageId: source.id,
      expectedRunId: runId,
      reason: "换一个模型",
      candidateIndex: 1,
    });
    expect(response.status).toBe(200);
    expect(rejected.desk.store.tasks.getTask(later)).toMatchObject({ workflow_state: "waiting_slot", current_run_id: null, status: "in_progress" });
    expect(rejected.desk.store.tasks.getTask(older)?.workflow_state).toBe("running");
    expect(JSON.parse(rejected.desk.store.tasks.getTask(later)!.pending_stage_rejection_json ?? "{}")).toMatchObject({
      reason: "换一个模型",
      candidateIndex: 1,
    });
    await deliver(rejected, older);
    const restarted = rejected.desk.store.runs.getStageRun(rejected.desk.store.tasks.getTask(later)!.current_run_id!)!;
    expect(restarted.candidate_index).toBe(1);
    expect(["starting", "running"]).toContain(restarted.status);
    expect(JSON.parse(restarted.rejection_json ?? "{}")).toMatchObject({ reason: "换一个模型", candidateIndex: 1 });

    const marked = await stageDesk("earlier_first", 1);
    const ahead = await makeTask(marked.desk, marked.auth, marked.project, "更早", marked.single);
    const blocked = await makeTask(marked.desk, marked.auth, marked.project, "受阻", marked.twoAgents);
    await start(marked, blocked);
    await start(marked, ahead);
    expect((await json(marked.desk, marked.auth, "PATCH", `/api/tasks/${blocked}`, { status: "blocked" })).status).toBe(200);
    await deliver(marked, blocked);
    expect(marked.desk.store.tasks.getTask(blocked)).toMatchObject({ workflow_state: "waiting_slot", status: "blocked" });
    expect(marked.desk.store.tasks.getTask(ahead)?.workflow_state).toBe("running");

    const tokenDesk = await stageDesk("earlier_first", 1);
    const first = await makeTask(tokenDesk.desk, tokenDesk.auth, tokenDesk.project, "更早", tokenDesk.single);
    const second = await makeTask(tokenDesk.desk, tokenDesk.auth, tokenDesk.project, "较晚", tokenDesk.twoAgents);
    await start(tokenDesk, second);
    await deliver(tokenDesk, second);
    expect(tokenDesk.desk.store.tasks.getTask(second)?.current_stage_id).toBe(stage(tokenDesk, second, "第二").id);
    await start(tokenDesk, first);
    const token = bindRunToken(tokenDesk.desk.store, tokenDesk.desk.store.tasks.getTask(second)!.current_run_id!);
    const sent = await agentJson(tokenDesk.desk, token, "POST", `/api/agent/v1/tasks/${second}/reject`, {
      reason: "代理打回",
      targetStageId: stage(tokenDesk, second, "实现").id,
    });
    expect(sent.status).toBe(200);
    expect(tokenDesk.desk.store.tasks.getTask(second)?.workflow_state).toBe("waiting_slot");
    expect(tokenDesk.desk.store.tasks.getTask(first)?.workflow_state).toBe("running");
    expect(JSON.parse(tokenDesk.desk.store.tasks.getTask(second)!.pending_stage_rejection_json ?? "{}")).toMatchObject({ reason: "代理打回" });

    const wake = await stageDesk("earlier_first", 1);
    const early = await makeTask(wake.desk, wake.auth, wake.project, "最早下游", wake.single);
    const middle = await makeTask(wake.desk, wake.auth, wake.project, "等槽", wake.single);
    const sourceTask = await makeTask(wake.desk, wake.auth, wake.project, "解锁者", wake.twoAgents);
    await start(wake, sourceTask);
    expect((await json(wake.desk, wake.auth, "POST", `/api/tasks/${sourceTask}/links`, {
      targetTaskId: early,
      relation: "blocks",
      unlockStageId: stage(wake, sourceTask, "实现").id,
    })).status).toBe(201);
    await start(wake, early);
    await start(wake, middle);
    expect(wake.desk.store.tasks.getTask(early)?.workflow_state).toBe("waiting_dependencies");
    await deliver(wake, sourceTask);
    // Existing wait batch (middle) takes the slot ahead of newly unlocked batch {early, sourceTask}.
    expect(wake.desk.store.tasks.getTask(middle)?.workflow_state).toBe("running");
    expect(wake.desk.store.tasks.getTask(early)?.workflow_state).toBe("waiting_slot");
    expect(wake.desk.store.tasks.getTask(sourceTask)?.workflow_state).toBe("waiting_slot");
    // Once middle delivers, early beats sourceTask inside their shared batch under earlier_first.
    await deliver(wake, middle);
    expect(wake.desk.store.tasks.getTask(early)?.workflow_state).toBe("running");
    expect(wake.desk.store.tasks.getTask(sourceTask)?.workflow_state).toBe("waiting_slot");

    const lateWake = await stageDesk("earlier_first", 1);
    const waiting = await makeTask(lateWake.desk, lateWake.auth, lateWake.project, "等槽", lateWake.single);
    const unlocker = await makeTask(lateWake.desk, lateWake.auth, lateWake.project, "解锁者", lateWake.twoAgents);
    const downstream = await makeTask(lateWake.desk, lateWake.auth, lateWake.project, "较晚下游", lateWake.single);
    await start(lateWake, unlocker);
    expect((await json(lateWake.desk, lateWake.auth, "POST", `/api/tasks/${unlocker}/links`, {
      targetTaskId: downstream,
      relation: "blocks",
      unlockStageId: stage(lateWake, unlocker, "实现").id,
    })).status).toBe(201);
    await start(lateWake, downstream);
    await start(lateWake, waiting);
    await deliver(lateWake, unlocker);
    expect(lateWake.desk.store.tasks.getTask(waiting)?.workflow_state).toBe("running");
    expect(lateWake.desk.store.tasks.getTask(downstream)?.workflow_state).toBe("waiting_slot");
    expect(lateWake.desk.store.tasks.getTask(unlocker)?.workflow_state).toBe("waiting_slot");

    const approved = await stageDesk("earlier_first", 0);
    const queued = await makeTask(approved.desk, approved.auth, approved.project, "更早", approved.single);
    const gate = await makeTask(approved.desk, approved.auth, approved.project, "待推进", approved.manualThenAgent);
    await start(approved, queued);
    await start(approved, gate);
    const gateRun = approved.desk.store.tasks.getTask(gate)!.current_run_id!;
    await approved.desk.engine.deliverStage(gate, gateRun, { kind: "agent", name: "代理", stageRunId: gateRun }, { summary: "代理交付" });
    expect(approved.desk.store.tasks.getTask(gate)?.workflow_state).toBe("waiting_human");
    setProjectConcurrencyPool(approved.desk.store, approved.project, 1);
    approved.desk.store.tasks.updateTask(queued, {
      workflow_state: "waiting_slot",
      current_run_id: null,
      status: "in_progress",
      updated_at: new Date().toISOString(),
    });
    for (const run of approved.desk.store.runs.listStageRuns(queued)) {
      approved.desk.store.runs.updateStageRun(run.id, { status: "canceled", finished_at: run.updated_at, updated_at: run.updated_at });
    }
    const expected = approved.desk.store.tasks.getTask(gate)!.current_run_id;
    expect((await json(approved.desk, approved.auth, "POST", `/api/tasks/${gate}/stages/${stage(approved, gate, "实现").id}/approve`, {
      summary: "进入下一段",
      expectedRunId: expected,
    })).status).toBe(200);
    expect(approved.desk.store.tasks.getTask(queued)?.workflow_state).toBe("running");
    expect(approved.desk.store.tasks.getTask(gate)).toMatchObject({
      workflow_state: "waiting_slot",
      current_stage_id: stage(approved, gate, "第二").id,
    });

    const drain = await stageDesk("earlier_first", 2);
    const head = await makeTask(drain.desk, drain.auth, drain.project, "队首", drain.twoAgents);
    const follower = await makeTask(drain.desk, drain.auth, drain.project, "后续", drain.single);
    const holder = await makeTask(drain.desk, drain.auth, drain.project, "占槽", drain.agentThenHuman);
    const oldest = await makeTask(drain.desk, drain.auth, drain.project, "最早", drain.single);
    drain.desk.store.db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run("2026-01-01T00:00:00.000Z", oldest);
    drain.desk.store.db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run("2026-01-02T00:00:00.000Z", head);
    drain.desk.store.db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run("2026-01-03T00:00:00.000Z", follower);
    drain.desk.store.db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run("2026-01-04T00:00:00.000Z", holder);
    await start(drain, holder);
    await start(drain, head);
    await start(drain, oldest);
    await start(drain, follower);
    await deliver(drain, head);
    expect(drain.desk.store.tasks.getTask(oldest)?.workflow_state).toBe("running");
    expect(drain.desk.store.tasks.getTask(head)?.workflow_state).toBe("waiting_slot");
    expect(drain.desk.store.tasks.getTask(head)?.current_run_id).toBeTruthy();
    const predecessor = await makeTask(drain.desk, drain.auth, drain.project, "未完成前置", drain.single);
    expect((await json(drain.desk, drain.auth, "POST", `/api/tasks/${predecessor}/links`, {
      targetTaskId: head,
      relation: "blocks",
    })).status).toBe(201);
    await deliver(drain, holder);
    expect(drain.desk.store.tasks.getTask(head)?.workflow_state).toBe("waiting_dependencies");
    expect(drain.desk.store.tasks.getTask(follower)?.workflow_state).toBe("running");
    expect(drain.desk.store.tasks.getTask(holder)?.workflow_state).toBe("waiting_human");
  });

  it("gives one slot to the older unlocked task even when its block link was created later", async () => {
    const queued = await stageDesk("earlier_first", 1);
    const early = await makeTask(queued.desk, queued.auth, queued.project, "C早", queued.single);
    const waiting = await makeTask(queued.desk, queued.auth, queued.project, "等槽", queued.single);
    const source = await makeTask(queued.desk, queued.auth, queued.project, "解锁者", queued.twoAgents);
    const late = await makeTask(queued.desk, queued.auth, queued.project, "C晚", queued.single);
    const untouched = await makeTask(queued.desk, queued.auth, queued.project, "仍未解锁", queued.single);
    const other = await makeTask(queued.desk, queued.auth, queued.project, "别的上游", queued.single);
    await start(queued, source);
    await start(queued, waiting);
    await linkBlock(queued, source, late, "实现", "2020-01-01T00:00:00.000Z");
    await linkBlock(queued, source, early, "实现", "2020-01-02T00:00:00.000Z");
    const blocking = await json(queued.desk, queued.auth, "POST", `/api/tasks/${other}/links`, { targetTaskId: untouched, relation: "blocks" });
    expect(blocking.status).toBe(201);
    await start(queued, late);
    await start(queued, early);
    await start(queued, untouched);
    expect(queued.desk.store.tasks.getTask(early)?.workflow_state).toBe("waiting_dependencies");
    const creates = queued.session.creates.length;
    await deliver(queued, source);
    expect(queued.session.creates).toHaveLength(creates + 1);
    // Existing waiting_slot batch (`waiting`) takes the freed slot before the newly unlocked batch `{early, late, source}`.
    expect(queued.desk.store.tasks.getTask(waiting)?.workflow_state).toBe("running");
    expect([early, source, late].map((id) => queued.desk.store.tasks.getTask(id)?.workflow_state)).toEqual(["waiting_slot", "waiting_slot", "waiting_slot"]);
    expect(queued.desk.store.tasks.getTask(untouched)?.workflow_state).toBe("waiting_dependencies");
    // Next free slot goes to `early` (oldest created_at in the unlocked batch, despite later link creation).
    await deliver(queued, waiting);
    expect(queued.desk.store.tasks.getTask(early)?.workflow_state).toBe("running");

    const empty = await stageDesk("earlier_first", 1);
    const first = await makeTask(empty.desk, empty.auth, empty.project, "C早", empty.single);
    const second = await makeTask(empty.desk, empty.auth, empty.project, "C晚", empty.single);
    const upstream = await makeTask(empty.desk, empty.auth, empty.project, "上游", empty.single);
    await start(empty, upstream);
    await linkBlock(empty, upstream, second, "实现", "2020-02-01T00:00:00.000Z");
    await linkBlock(empty, upstream, first, "实现", "2020-02-02T00:00:00.000Z");
    await start(empty, second);
    await start(empty, first);
    await deliver(empty, upstream);
    expect(empty.desk.store.tasks.getTask(first)?.workflow_state).toBe("running");
    expect(empty.desk.store.tasks.getTask(second)?.workflow_state).toBe("waiting_slot");

    const current = await stageDesk("continue_current", 1);
    const older = await makeTask(current.desk, current.auth, current.project, "C早", current.single);
    const younger = await makeTask(current.desk, current.auth, current.project, "C晚", current.single);
    const holder = await makeTask(current.desk, current.auth, current.project, "上游", current.single);
    await start(current, holder);
    await linkBlock(current, holder, younger, "实现", "2020-03-01T00:00:00.000Z");
    await linkBlock(current, holder, older, "实现", "2020-03-02T00:00:00.000Z");
    await start(current, younger);
    await start(current, older);
    await deliver(current, holder);
    // Same-batch non-continuation unlock orders by (created_at, id) under both policies (never by link creation order).
    expect(current.desk.store.tasks.getTask(older)?.workflow_state).toBe("running");
    expect(current.desk.store.tasks.getTask(younger)?.workflow_state).toBe("waiting_slot");
  });

  it("fills the slots left after a concurrency raise from the whole unlocked batch", async () => {
    const fx = await stageDesk("earlier_first", 1);
    const holder = await makeTask(fx.desk, fx.auth, fx.project, "H", fx.single);
    const waiting = await makeTask(fx.desk, fx.auth, fx.project, "A", fx.single);
    const early = await makeTask(fx.desk, fx.auth, fx.project, "C早", fx.single);
    const late = await makeTask(fx.desk, fx.auth, fx.project, "C晚", fx.single);
    const younger = await makeTask(fx.desk, fx.auth, fx.project, "Y", fx.single);
    const source = await makeTask(fx.desk, fx.auth, fx.project, "B", fx.single);
    await start(fx, source);
    await start(fx, holder);
    await start(fx, waiting);
    await start(fx, younger);
    await linkBlock(fx, source, late, "实现", "2020-04-01T00:00:00.000Z");
    await linkBlock(fx, source, early, "实现", "2020-04-02T00:00:00.000Z");
    await start(fx, late);
    await start(fx, early);
    const { promise: entered, resolve: markEntered } = Promise.withResolvers<void>();
    const { promise: gate, resolve: releaseGate } = Promise.withResolvers<void>();
    let held = false;
    fx.session.createGate = {
      then(onFulfilled?: ((value: void) => unknown) | null, onRejected?: ((reason: unknown) => unknown) | null) {
        if (!held) {
          held = true;
          markEntered();
          return gate.then(onFulfilled, onRejected);
        }
        return Promise.resolve().then(onFulfilled, onRejected);
      },
    } as Promise<void>;
    const createdBefore = fx.session.creates.length;
    const raising = setProjectPoolViaApi(fx.desk, fx.auth, fx.project, 4);
    await entered;
    expect(fx.desk.store.tasks.getTask(holder)?.workflow_state).toBe("running");
    expect(fx.session.creates).toHaveLength(createdBefore);
    await deliver(fx, source);
    fx.session.createGate = null;
    releaseGate();
    expect((await raising).status).toBe(200);
    // Existing wait batches (holder, waiting, younger) fill first, then the oldest member of the unlocked batch (early).
    expect(fx.desk.store.tasks.getTask(holder)?.workflow_state).toBe("running");
    expect(fx.desk.store.tasks.getTask(waiting)?.workflow_state).toBe("running");
    expect(fx.desk.store.tasks.getTask(younger)?.workflow_state).toBe("running");
    expect(fx.desk.store.tasks.getTask(early)?.workflow_state).toBe("running");
    expect(fx.desk.store.tasks.getTask(late)?.workflow_state).toBe("waiting_slot");
    expect(fx.session.creates).toHaveLength(createdBefore + 4);
  });

  it("orders a due delay chain within its unlocked batch without preempting an earlier waiting batch", async () => {
    const fx = await stageDesk("earlier_first", 1);
    const dueFirst = await makeTemplate(fx.desk, fx.auth, [
      { name: "已到期", kind: "delay", position: 0, waitUntil: "2020-01-01T00:00:00.000Z", autoAdvance: true },
      agentStage("代理", 1),
    ]);
    const futureFirst = await makeTemplate(fx.desk, fx.auth, [
      { name: "未到期", kind: "delay", position: 0, delaySeconds: 86400, autoAdvance: true },
      agentStage("代理", 1),
    ]);
    const early = await makeTask(fx.desk, fx.auth, fx.project, "C早", dueFirst);
    const waiting = await makeTask(fx.desk, fx.auth, fx.project, "A", fx.single);
    const future = await makeTask(fx.desk, fx.auth, fx.project, "未到期", futureFirst);
    const late = await makeTask(fx.desk, fx.auth, fx.project, "C晚", fx.single);
    const source = await makeTask(fx.desk, fx.auth, fx.project, "B", fx.single);
    await start(fx, source);
    await start(fx, waiting);
    await linkBlock(fx, source, late, "实现", "2020-05-01T00:00:00.000Z");
    await linkBlock(fx, source, early, "实现", "2020-05-02T00:00:00.000Z");
    await linkBlock(fx, source, future, "实现", "2020-05-03T00:00:00.000Z");
    await start(fx, late);
    await start(fx, early);
    await start(fx, future);
    const createdBefore = fx.session.creates.length;
    await deliver(fx, source);
    expect(fx.session.creates).toHaveLength(createdBefore + 1);
    expect(fx.desk.store.tasks.getTask(waiting)?.workflow_state).toBe("running");
    expect(fx.desk.store.tasks.getTask(early)).toMatchObject({ workflow_state: "waiting_slot", current_stage_id: stage(fx, early, "代理").id });
    expect(fx.desk.store.tasks.getTask(late)?.workflow_state).toBe("waiting_slot");
    expect(fx.desk.store.tasks.getTask(future)?.workflow_state).toBe("waiting_timer");
    await deliver(fx, waiting);
    expect(fx.desk.store.tasks.getTask(early)).toMatchObject({ workflow_state: "running", current_stage_id: stage(fx, early, "代理").id });
    expect(fx.desk.store.tasks.getTask(late)?.workflow_state).toBe("waiting_slot");
  });

  it("does not let a later direct agent take an empty queue ahead of an older due delay", async () => {
    const fx = await stageDesk("earlier_first", 1);
    const dueFirst = await makeTemplate(fx.desk, fx.auth, [
      { name: "已到期", kind: "delay", position: 0, waitUntil: "2020-01-01T00:00:00.000Z", autoAdvance: true },
      agentStage("代理", 1),
    ]);
    const early = await makeTask(fx.desk, fx.auth, fx.project, "C早", dueFirst);
    const late = await makeTask(fx.desk, fx.auth, fx.project, "C晚", fx.single);
    const source = await makeTask(fx.desk, fx.auth, fx.project, "B", fx.single);
    await start(fx, source);
    await linkBlock(fx, source, late, "实现", "2020-06-01T00:00:00.000Z");
    await linkBlock(fx, source, early, "实现", "2020-06-02T00:00:00.000Z");
    await start(fx, late);
    await start(fx, early);
    expect(fx.desk.store.tasks.listTasksByWorkflow(fx.project, "waiting_slot")).toEqual([]);
    const createdBefore = fx.session.creates.length;
    await deliver(fx, source);
    expect(fx.desk.store.tasks.getTask(source)?.status).toBe("done");
    expect(fx.session.creates).toHaveLength(createdBefore + 1);
    expect(fx.desk.store.tasks.getTask(early)).toMatchObject({ workflow_state: "running", current_stage_id: stage(fx, early, "代理").id });
    expect(fx.desk.store.tasks.getTask(late)?.workflow_state).toBe("waiting_slot");
  });

  it("continue_current still fills the freed slot when a human stage is unlocked before an agent", async () => {
    const fx = await stageDesk("continue_current", 1);
    const humanFirst = await makeTemplate(fx.desk, fx.auth, [
      { name: "人工", kind: "human_only", position: 0, promptTemplate: "人", autoAdvance: true },
    ]);
    const waiting = await makeTask(fx.desk, fx.auth, fx.project, "A", fx.single);
    const human = await makeTask(fx.desk, fx.auth, fx.project, "C人", humanFirst);
    const agent = await makeTask(fx.desk, fx.auth, fx.project, "C代", fx.single);
    const source = await makeTask(fx.desk, fx.auth, fx.project, "B", fx.single);
    await start(fx, source);
    await start(fx, waiting);
    await linkBlock(fx, source, human, "实现", "2020-07-01T00:00:00.000Z");
    await linkBlock(fx, source, agent, "实现", "2020-07-02T00:00:00.000Z");
    await start(fx, human);
    await start(fx, agent);
    const createdBefore = fx.session.creates.length;
    await deliver(fx, source);
    expect(fx.desk.store.tasks.getTask(source)?.status).toBe("done");
    expect(fx.session.creates).toHaveLength(createdBefore + 1);
    expect(fx.desk.store.tasks.getTask(waiting)?.workflow_state).toBe("running");
    expect(fx.desk.store.tasks.getTask(human)?.workflow_state).toBe("waiting_human");
    expect(fx.desk.store.tasks.getTask(agent)?.workflow_state).toBe("waiting_slot");
  });

  it("drains earlier waiting batches first and then fills unlocked batch in created order on concurrent raise", async () => {
    const fx = await stageDesk("earlier_first", 3);
    const holder = await makeTask(fx.desk, fx.auth, fx.project, "H", fx.single);
    const reserved = await makeTask(fx.desk, fx.auth, fx.project, "D", fx.single);
    const early = await makeTask(fx.desk, fx.auth, fx.project, "C1", fx.single);
    const later = await makeTask(fx.desk, fx.auth, fx.project, "C2", fx.single);
    const younger = await makeTask(fx.desk, fx.auth, fx.project, "Y", fx.twoAgents);
    const source = await makeTask(fx.desk, fx.auth, fx.project, "B", fx.single);
    await start(fx, holder);
    await start(fx, source);
    await start(fx, younger);
    await start(fx, reserved);
    setProjectConcurrencyPool(fx.desk.store, fx.project, 2);
    await deliver(fx, younger);
    expect(fx.desk.store.tasks.getTask(younger)?.workflow_state).toBe("waiting_slot");
    expect(fx.desk.store.runs.getStageRun(fx.desk.store.tasks.getTask(younger)!.current_run_id!)?.status).toBe("starting");
    await linkBlock(fx, source, later, "实现", "2020-07-01T00:00:00.000Z");
    await linkBlock(fx, source, early, "实现", "2020-07-02T00:00:00.000Z");
    await start(fx, later);
    await start(fx, early);
    const gates = holdCreates(fx.session, 2);
    const createdBefore = fx.session.creates.length;
    const raising = setProjectPoolViaApi(fx.desk, fx.auth, fx.project, 4);
    await gates[0]!.entered;
    const delivering = deliver(fx, source);
    await gates[1]!.entered;
    gates[0]!.release();
    gates[1]!.release();
    await delivering;
    expect((await raising).status).toBe(200);
    // Earlier wait batches (reserved, younger) and the older unlocked sibling (early) run; later waits for slot 5.
    expect(fx.desk.store.tasks.getTask(reserved)?.workflow_state).toBe("running");
    expect(fx.desk.store.tasks.getTask(younger)?.workflow_state).toBe("running");
    expect(fx.desk.store.tasks.getTask(early)?.workflow_state).toBe("running");
    expect(fx.desk.store.tasks.getTask(later)?.workflow_state).toBe("waiting_slot");
    expect(fx.session.creates).toHaveLength(createdBefore + 3);
  });

  it.each(["continue_current", "high_capacity"] as const)("handles policy or capacity change during a held batch without canceling live runs (%s)", async (change) => {
    const fx = await stageDesk("earlier_first", 3);
    const holder = await makeTask(fx.desk, fx.auth, fx.project, "H", fx.single);
    const reserved = await makeTask(fx.desk, fx.auth, fx.project, "D", fx.single);
    const early = await makeTask(fx.desk, fx.auth, fx.project, "C1", fx.single);
    const later = await makeTask(fx.desk, fx.auth, fx.project, "C2", fx.single);
    const younger = await makeTask(fx.desk, fx.auth, fx.project, "Y", fx.twoAgents);
    const source = await makeTask(fx.desk, fx.auth, fx.project, "B", fx.single);
    await start(fx, holder);
    await start(fx, source);
    await start(fx, younger);
    await start(fx, reserved);
    setProjectConcurrencyPool(fx.desk.store, fx.project, 2);
    await deliver(fx, younger);
    await linkBlock(fx, source, later, "实现", "2020-08-01T00:00:00.000Z");
    await linkBlock(fx, source, early, "实现", "2020-08-02T00:00:00.000Z");
    await start(fx, later);
    await start(fx, early);
    const gates = holdCreates(fx.session, 2);
    const raising = setProjectPoolViaApi(fx.desk, fx.auth, fx.project, 4);
    await gates[0]!.entered;
    const delivering = deliver(fx, source);
    await gates[1]!.entered;
    const live = [holder, reserved].map((id) => fx.desk.store.tasks.getTask(id)!.current_run_id);
    const patched = change === "high_capacity"
      ? await setProjectPoolViaApi(fx.desk, fx.auth, fx.project, 10)
      : await setScheduling(fx.desk, fx.auth, "continue_current");
    expect(patched.status).toBe(200);
    const fresh = await makeTask(fx.desk, fx.auth, fx.project, "N", fx.single);
    await start(fx, fresh);
    if (change === "high_capacity") {
      expect(fx.desk.store.tasks.getTask(fresh)?.workflow_state).toBe("running");
    } else {
      expect(fx.desk.store.tasks.getTask(fresh)?.workflow_state).toBe("waiting_slot");
    }
    expect([holder, reserved].map((id) => fx.desk.store.tasks.getTask(id)!.current_run_id)).toEqual(live);
    for (const runId of live) expect(fx.desk.store.runs.getStageRun(runId!)?.status).not.toBe("canceled");
    gates[0]!.release();
    gates[1]!.release();
    await delivering;
    expect((await raising).status).toBe(200);
  });
});

type StageDesk = {
  desk: OpenedFolio & { root: string; passphrase: string };
  auth: { cookie: string; csrf: string };
  session: FakeSession;
  project: string;
  connection: string;
  single: string;
  twoAgents: string;
  agentThenHuman: string;
  futureDelay: string;
  dueDelay: string;
  candidates: string;
  manualThenAgent: string;
};

let createdSeq = 0;

async function stageDesk(policy: "continue_current" | "earlier_first", maxConcurrency: number): Promise<StageDesk> {
  const session = new FakeSession();
  session.holdWaits = true;
  const desk = await open(session);
  const auth = await login(desk.app, desk.passphrase);
  const connection = await connect(desk, auth);
  const created = await json(desk, auth, "POST", "/api/projects", {
    name: `${policy}-${maxConcurrency}`,
    defaultConnectionId: connection,
    defaultCwd: "/work/app",
  });
  expect(created.status).toBe(201);
  expect((await setScheduling(desk, auth, policy)).status).toBe(200);
  const project = (await projectOf(created)).id;
  if (maxConcurrency > 0) setProjectConcurrencyPool(desk.store, project, maxConcurrency);
  const single = await makeTemplate(desk, auth, [agentStage("实现", 0)]);
  const twoAgents = await makeTemplate(desk, auth, [agentStage("实现", 0), agentStage("第二", 1)]);
  const agentThenHuman = await makeTemplate(desk, auth, [agentStage("实现", 0), { name: "人工", kind: "human_only", position: 1, promptTemplate: "人", autoAdvance: true }]);
  const futureDelay = await makeTemplate(desk, auth, [agentStage("实现", 0), { name: "等待", kind: "delay", position: 1, delaySeconds: 86400, autoAdvance: true }, agentStage("第三", 2)]);
  const dueDelay = await makeTemplate(desk, auth, [agentStage("实现", 0), { name: "已到期", kind: "delay", position: 1, waitUntil: "2020-01-01T00:00:00.000Z", autoAdvance: true }, agentStage("第三", 2)]);
  const candidates = await makeTemplate(desk, auth, [agentStage("实现", 0, ["omp/viate/grok-4.7", "codex/gpt-6.1-sol"])]);
  const manualThenAgent = await makeTemplate(desk, auth, [agentStage("实现", 0, ["omp/viate/grok-4.7"], false), agentStage("第二", 1)]);
  return { desk, auth, session, project, connection, single, twoAgents, agentThenHuman, futureDelay, dueDelay, candidates, manualThenAgent };
}

function agentStage(name: string, position: number, providers = ["omp/viate/grok-4.7"], autoAdvance = true) {
  return {
    name,
    kind: "agent" as const,
    position,
    promptTemplate: `${name}角色`,
    autoAdvance,
    modelCandidates: providers.map((provider) => ({ provider, modeId: null, thinkingOptionId: null })),
  };
}

async function open(session: FakeSession) {
  const desk = await boot({ session });
  opened.push(desk);
  return desk;
}

async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws", password: "desk-connection" });
  expect(created.status).toBe(201);
  const id = (await created.json() as { connection: { id: string } }).connection.id;
  expect((await json(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, stages: unknown[]): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/templates", {
    name: `模板-${Math.random()}`,
    catalogConnectionId: catalogConnectionFor(desk.store),
    stages,
  });
  expect(response.status).toBe(201);
  return (await response.json() as { template: { id: string } }).template.id;
}

async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", { projectId, title, templateId });
  expect(response.status).toBe(201);
  const id = (await response.json() as { task: { id: string } }).task.id;
  createdSeq += 1;
  desk.store.db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run(new Date(Date.UTC(2026, 0, 1, 0, 0, createdSeq)).toISOString(), id);
  return id;
}

async function start(fx: { desk: OpenedFolio; auth: { cookie: string; csrf: string } }, taskId: string): Promise<void> {
  expect((await json(fx.desk, fx.auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
}

function holdCreates(session: FakeSession, count: number) {
  const slots = Array.from({ length: count }, () => {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    return { entered: entered.promise, mark: entered.resolve, gate: gate.promise, release: gate.resolve };
  });
  let used = 0;
  session.createGate = {
    then(onFulfilled?: ((value: void) => unknown) | null, onRejected?: ((reason: unknown) => unknown) | null) {
      const slot = slots[used];
      used += 1;
      if (!slot) return Promise.resolve().then(onFulfilled, onRejected);
      slot.mark();
      return slot.gate.then(onFulfilled, onRejected);
    },
  } as Promise<void>;
  return slots;
}

async function linkBlock(fx: StageDesk, sourceId: string, targetId: string, stageName: string, createdAt: string): Promise<void> {
  const response = await json(fx.desk, fx.auth, "POST", `/api/tasks/${sourceId}/links`, {
    targetTaskId: targetId,
    relation: "blocks",
    unlockStageId: stage(fx, sourceId, stageName).id,
  });
  expect(response.status).toBe(201);
  fx.desk.store.db.prepare("UPDATE task_links SET created_at = ? WHERE source_task_id = ? AND target_task_id = ?").run(createdAt, sourceId, targetId);
}

async function deliver(fx: { desk: OpenedFolio }, taskId: string): Promise<void> {
  const runId = fx.desk.store.tasks.getTask(taskId)?.current_run_id;
  if (!runId) throw new Error(`missing run for ${taskId}`);
  await fx.desk.engine.deliverStage(taskId, runId, { kind: "human", name: "验收人" }, { summary: "交付" });
  await fx.desk.bridge.drain();
}

function stage(fx: { desk: OpenedFolio }, taskId: string, name: string) {
  const found = fx.desk.store.workflow.listTaskStages(taskId).find((item) => item.name === name);
  if (!found) throw new Error(`missing stage ${name}`);
  return found;
}

async function setProjectPoolViaApi(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  projectId: string,
  capacity: number,
): Promise<Response> {
  const currentRes = await json(desk, auth, "GET", "/api/settings/scheduling", undefined);
  expect(currentRes.status).toBe(200);
  const current = await currentRes.json() as {
    schedulingPolicy: "continue_current" | "earlier_first";
    version: number;
    resourcePools: Array<{ id: string; name: string; scope: string; targetId: string | null; capacity: number; release: string }>;
  };
  const existing = current.resourcePools.find((pool) => pool.scope === "project" && pool.targetId === projectId);
  const nextPools = capacity <= 0
    ? current.resourcePools.filter((pool) => pool.id !== existing?.id)
    : existing
      ? current.resourcePools.map((pool) => (pool.id === existing.id ? { ...pool, capacity } : pool))
      : [...current.resourcePools, { name: `项目配额:${projectId}`, scope: "project", targetId: projectId, capacity, release: "run" }];
  return json(desk, auth, "PATCH", "/api/settings/scheduling", {
    schedulingPolicy: current.schedulingPolicy,
    resourcePools: nextPools,
    version: current.version,
    ...(capacity <= 0 && existing ? { confirmRemovalIds: [existing.id] } : {}),
  });
}

async function setScheduling(desk: OpenedFolio, auth: { cookie: string; csrf: string }, policy: "continue_current" | "earlier_first") {
  const current = await json(desk, auth, "GET", "/api/settings/scheduling", undefined);
  expect(current.status).toBe(200);
  const version = (await current.json() as { version: number }).version;
  return json(desk, auth, "PATCH", "/api/settings/scheduling", { schedulingPolicy: policy, version });
}

function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body: unknown): Promise<Response> {
  const payload = method === "GET" ? undefined : withStoredVersion(desk.store, method, pathname, body);
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(method === "GET" ? {} : { body: JSON.stringify(payload) }),
  })));
}

function agentJson(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown): Promise<Response> {
  const payload = withStoredVersion(desk.store, method, pathname, body);
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(payload === undefined ? {} : { "content-type": "application/json" }) },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  }));
}

async function rpc(desk: OpenedFolio, token: string, method: string, params: unknown) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: withStoredRpcVersion(desk.store, method, params) }),
  });
  return response.json() as Promise<unknown>;
}

async function issueAdmin(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tokens", { name: "管家" });
  expect(response.status).toBe(201);
  return (await response.json() as { secret: string }).secret;
}

async function errorCode(response: Response): Promise<string | undefined> {
  const body = await response.json() as { error?: { code?: string } };
  return body.error?.code;
}

async function projectOf(response: Response): Promise<{ id: string; name: string; summary: string; schedulingPolicy?: string }> {
  return (await response.json() as { project: { id: string; name: string; summary: string; schedulingPolicy?: string } }).project;
}

async function listed(desk: OpenedFolio, auth: { cookie: string; csrf: string }, id: string) {
  const response = await json(desk, auth, "GET", "/api/projects", undefined);
  const projects = (await response.json() as { projects: Array<{ id: string; schedulingPolicy: string }> }).projects;
  const found = projects.find((item) => item.id === id);
  if (!found) throw new Error("missing project");
  return found;
}

function toolSchema(body: unknown, name: string): unknown {
  if (!body || typeof body !== "object" || !("result" in body)) return null;
  const result = body.result;
  if (!result || typeof result !== "object" || !("tools" in result) || !Array.isArray(result.tools)) return null;
  const tool = result.tools.find((item) => item && typeof item === "object" && "name" in item && item.name === name);
  if (!tool || typeof tool !== "object" || !("inputSchema" in tool)) return null;
  const schema = tool.inputSchema;
  if (!schema || typeof schema !== "object" || !("properties" in schema)) return null;
  const properties = schema.properties;
  if (!properties || typeof properties !== "object" || !("schedulingPolicy" in properties)) return null;
  return properties.schedulingPolicy;
}

function toolText(body: unknown): string {
  if (!body || typeof body !== "object" || !("result" in body)) return "";
  const result = body.result;
  if (!result || typeof result !== "object" || !("content" in result) || !Array.isArray(result.content)) return "";
  const first = result.content[0];
  return first && typeof first === "object" && "text" in first && typeof first.text === "string" ? first.text : "";
}

function toolCode(body: unknown): string | null {
  const text = toolText(body);
  if (!text) return null;
  const parsed = JSON.parse(text) as { code?: string; error?: { code?: string } };
  return parsed.error?.code ?? parsed.code ?? null;
}

function toolProject(body: unknown): { name?: string; summary?: string; schedulingPolicy?: string } {
  const parsed = JSON.parse(toolText(body)) as { project?: { name?: string; summary?: string; schedulingPolicy?: string } };
  return parsed.project ?? {};
}
