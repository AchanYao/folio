import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { StageKind } from "@shared/types.js";
import { isolationGroupKey, isolationRoles, normalizeIsolation } from "@shared/workspace-isolation.js";
import type { OpenedDesk } from "../server/open.js";
import { openDesk } from "../server/open.js";
import { authed, catalogConnectionFor, cleanup, FakeSession, login, sampleAgent } from "./helpers.js";

type Draft = {
  position: number;
  kind: StageKind;
  isolateWorkspace: boolean;
  connectionId: string | null;
  cwd: string | null;
  name?: string;
};

function draft(position: number, isolate: boolean, group: { connectionId?: string | null; cwd?: string | null } = {}, kind: StageKind = "agent"): Draft {
  return {
    position,
    kind,
    isolateWorkspace: isolate,
    connectionId: group.connectionId ?? null,
    cwd: group.cwd ?? null,
  };
}

function rolesOf(stages: Draft[]) {
  return isolationRoles(stages.map((stage) => ({
    position: stage.position,
    kind: stage.kind,
    isolateWorkspace: stage.isolateWorkspace,
    groupKey: isolationGroupKey(stage.connectionId, stage.cwd),
  })));
}

describe("workspace isolation roles", () => {
  it("has no owner when nobody opens a worktree", () => {
    const stages = [draft(0, false), draft(1, false)];
    expect(rolesOf(stages).size).toBe(0);
    expect(normalizeIsolation(stages).map((stage) => stage.isolateWorkspace)).toEqual([false, false]);
  });

  it("keeps stages before a middle owner free and stages after it following", () => {
    const stages = [draft(0, false), draft(1, true), draft(2, false), draft(3, true)];
    const roles = rolesOf(stages);
    expect(roles.has(0)).toBe(false);
    expect(roles.get(1)).toEqual({ role: "owner", ownerPosition: 1 });
    expect(roles.get(2)).toEqual({ role: "follower", ownerPosition: 1 });
    expect(roles.get(3)).toEqual({ role: "follower", ownerPosition: 1 });
    expect(normalizeIsolation(stages).map((stage) => stage.isolateWorkspace)).toEqual([false, true, false, false]);
  });

  it("lets two interleaved groups each keep their own owner", () => {
    const stages = [
      draft(0, true, { connectionId: "con_a", cwd: "/work/app" }),
      draft(1, false, { connectionId: "con_b", cwd: "/work/app" }),
      draft(2, false, { connectionId: "con_a", cwd: "/work/app" }),
      draft(3, true, { connectionId: "con_b", cwd: "/work/app" }),
      draft(4, true, { connectionId: "con_b", cwd: "/work/app" }),
    ];
    const roles = rolesOf(stages);
    expect(roles.get(0)?.role).toBe("owner");
    expect(roles.has(1)).toBe(false);
    expect(roles.get(2)).toEqual({ role: "follower", ownerPosition: 0 });
    expect(roles.get(3)).toEqual({ role: "owner", ownerPosition: 3 });
    expect(roles.get(4)).toEqual({ role: "follower", ownerPosition: 3 });
  });

  it("treats trailing slashes as the same directory and splits hosts, children, and blanks", () => {
    expect(isolationGroupKey("con_a", "/work/app")).toBe(isolationGroupKey("con_a", "/work/app/"));
    expect(isolationGroupKey("con_a", "/work/app")).toBe(isolationGroupKey("con_a", " /work/app "));
    expect(isolationGroupKey("con_a", "/")).toBe(isolationGroupKey("con_a", "/"));
    expect(isolationGroupKey("con_a", "/work/app")).not.toBe(isolationGroupKey("con_b", "/work/app"));
    expect(isolationGroupKey("con_a", "/work/app")).not.toBe(isolationGroupKey("con_a", "/work/app/web"));
    expect(isolationGroupKey("con_a", "")).not.toBe(isolationGroupKey("con_a", "/work/app"));
    expect(isolationGroupKey(null, null)).toBe(isolationGroupKey("", "  "));
  });

  it("ignores a human stage flag, keeps the first agent flag, and follows across human and delay stages", () => {
    const stages = [
      draft(0, true),
      draft(1, true, {}, "human_only"),
      draft(2, false, {}, "delay"),
      draft(3, true),
    ];
    const roles = rolesOf(stages);
    expect(roles.get(0)).toEqual({ role: "owner", ownerPosition: 0 });
    expect(roles.has(1)).toBe(false);
    expect(roles.has(2)).toBe(false);
    expect(roles.get(3)).toEqual({ role: "follower", ownerPosition: 0 });
    expect(normalizeIsolation(stages).map((stage) => stage.isolateWorkspace)).toEqual([true, false, false, false]);
  });

  it("does not restore a follower flag after the owner is turned off", () => {
    const opened = normalizeIsolation([
      draft(0, true),
      draft(1, false),
      draft(2, true),
    ]);
    expect(opened.map((stage) => stage.isolateWorkspace)).toEqual([true, false, false]);
    const closed = normalizeIsolation(opened.map((stage) => stage.position === 0 ? { ...stage, isolateWorkspace: false } : stage));
    expect(closed.map((stage) => stage.isolateWorkspace)).toEqual([false, false, false]);
    expect(rolesOf(closed).size).toBe(0);
  });
});

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

describe("workspace isolation save and runtime", () => {
  afterEach(async () => {
    while (opened.length) {
      const item = opened.pop();
      if (!item) break;
      await item.close();
      await cleanup(item.root);
    }
  });

  it("rejects a same-group follower flag from the human API and from MCP, and allows other groups", async () => {
    const session = new FakeSession();
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const adminKey = await issueIdentity(desk, auth, "管家");
    const admin = await issueToken(desk, auth, adminKey);
    const same = [agent("开发", 0, true), agent("审查", 1, true)];
    const created = await json(desk, auth, "POST", "/api/templates", { name: "同组", stages: same });
    expect(created.status).toBe(400);
    const createdError = await errorOf(created);
    expect(createdError.code).toBe("bad_isolation");
    expect(createdError.message).toContain("开发");

    const patched = await json(desk, auth, "POST", "/api/templates", { name: "先合法", catalogConnectionId: catalogConnectionFor(desk.store), stages: [agent("开发", 0, true), agent("审查", 1, false)] });
    expect(patched.status).toBe(201);
    const templateId = await templateIdOf(patched);
    const illegal = await json(desk, auth, "PATCH", `/api/templates/${templateId}`, {
      stages: [agent("开发", 0, true), agent("审查", 1, true)],
    });
    expect(illegal.status).toBe(400);
    expect((await errorOf(illegal)).code).toBe("bad_isolation");

    const split = await json(desk, auth, "POST", "/api/templates", {
      name: "两组",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [agent("开发", 0, true, { cwd: "/work/app" }), agent("文档", 1, true, { cwd: "/work/docs" })],
    });
    expect(split.status).toBe(201);

    const human = await json(desk, auth, "POST", "/api/templates", {
      name: "人工",
      stages: [{ name: "验收", kind: "human_only", position: 0, isolateWorkspace: true, promptTemplate: "" }],
    });
    expect(human.status).toBe(400);
    expect(await errorOf(human)).toEqual({
      code: "bad_isolation",
      message: "人工阶段不建 Agent，不能开独立 worktree。",
    });

    const viaTool = await rpc(desk, admin, "create_template", {
      name: "MCP同组",
      stages: [agent("开发", 0, true), agent("审查", 1, true)],
    });
    expect(toolCode(viaTool)).toBe("bad_isolation");
    const viaOther = await rpc(desk, admin, "create_template", {
      name: "MCP两组",
      stages: [agent("开发", 0, true, { connectionId: "con_a" }), agent("文档", 1, true, { connectionId: "con_b" })],
    });
    expect(toolCode(viaOther)).toBeNull();
    const viaHuman = await rpc(desk, admin, "create_template", {
      name: "MCP人工",
      stages: [{ name: "验收", kind: "human_only", position: 0, isolateWorkspace: true }],
    });
    expect(toolCode(viaHuman)).toBe("bad_isolation");
  });

  it("reuses one workspace for later agent stages, model respawns, and rejects to current or earlier stages", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.createdWorkspaceId = "ws_dev";
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "复用", connectionId, "/work/app");
    const templateId = await makeTemplate(desk, auth, [
      agent("需求", 0, false, {}, "agent"),
      agent("开发", 1, true),
      { name: "验收", kind: "human_only", position: 2, promptTemplate: "看" },
      { name: "等待", kind: "delay", position: 3, delaySeconds: 60 },
      agent("审查", 4, false, {}, "agent", ["omp/viate/grok-4.7", "codex/gpt-6.1-sol"]),
    ]);
    const taskId = await makeTask(desk, auth, project, "复用", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    expect(session.creates[0]?.options.worktree).toBeUndefined();
    expect(session.creates[0]?.options.workspaceId).toBeUndefined();

    await deliverCurrent(desk, taskId);
    await until(() => session.creates.length === 2);
    expect(session.creates[1]?.options.worktree?.mode).toBe("branch-off");
    expect(session.creates[1]?.options.workspaceId).toBeUndefined();
    const devRun = desk.store.listStageRuns(taskId).find((run) => run.paseo_agent_id === session.creates[1]?.agentId);
    expect(devRun?.paseo_workspace_id).toBe("ws_dev");

    await deliverCurrent(desk, taskId);
    const human = (await load(desk, auth, taskId)).stages.find((stage) => stage.name === "验收");
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${human?.id}/approve`, {
      summary: "人过",
      expectedRunId: desk.store.getTask(taskId)?.current_run_id,
    })).status).toBe(200);
    const waiting = (await load(desk, auth, taskId)).stages.find((stage) => stage.name === "等待");
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${waiting?.id}/approve`, {
      summary: "不等",
      expectedRunId: desk.store.getTask(taskId)?.current_run_id,
    })).status).toBe(200);
    await until(() => session.creates.length === 3);
    expect(session.creates[2]?.options.workspaceId).toBe("ws_dev");
    expect(session.creates[2]?.options.worktree).toBeUndefined();
    expect(session.creates[2]?.options.cwd).toBe("/work/app");

    session.releaseWait({ status: "idle", error: null, lastMessage: "需求回合" });
    session.releaseWait({ status: "idle", error: null, lastMessage: "开发回合" });
    session.releaseWait({ status: "error", error: "429 insufficient_quota", lastMessage: "跨厂" });
    await until(() => session.creates.length === 4);
    expect(session.creates[3]?.options.workspaceId).toBe("ws_dev");
    expect(session.creates[3]?.options.worktree).toBeUndefined();

    const parkedRun = desk.store.getTask(taskId)?.current_run_id ?? "";
    session.releaseWait({ status: "error", error: "disk full", lastMessage: null });
    await until(async () => (await load(desk, auth, taskId)).task.workflowState === "awaiting_delivery");
    expect(desk.store.getStageRun(parkedRun)).toMatchObject({ status: "awaiting_delivery", error: "disk full" });
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${desk.store.getStageRun(parkedRun)!.task_stage_id}/reject`, {
      reason: "修复磁盘后重做审查", expectedRunId: parkedRun,
    })).status).toBe(200);
    await until(() => session.creates.length === 5);
    expect(session.creates[4]?.options.workspaceId).toBe("ws_dev");
    expect(session.creates[4]?.options.worktree).toBeUndefined();

    const detail = await load(desk, auth, taskId);
    const review = detail.stages.find((stage) => stage.name === "审查");
    const clarify = detail.stages.find((stage) => stage.name === "需求");
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${review?.id}/reject`, {
      targetStageId: clarify?.id,
      reason: "重来",
      expectedRunId: desk.store.getTask(taskId)?.current_run_id,
    })).status).toBe(200);
    await until(() => session.creates.length === 6);
    expect(session.creates[5]?.options.worktree).toBeUndefined();
    expect(session.creates[5]?.options.workspaceId).toBeUndefined();
    await deliverCurrent(desk, taskId);
    await until(() => session.creates.length === 7);
    expect(session.creates[6]?.options.workspaceId).toBe("ws_dev");
    expect(session.creates[6]?.options.worktree).toBeUndefined();
  });

  it("reuses the owner workspace when its own stage is rejected", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.createdWorkspaceId = "ws_owner";
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "来源重试", connectionId, "/work/app");
    const templateId = await makeTemplate(desk, auth, [agent("开发", 0, true)]);
    const taskId = await makeTask(desk, auth, project, "来源重试", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    expect(session.creates[0]?.options.worktree?.mode).toBe("branch-off");
    session.releaseWait({ status: "error", error: "disk full", lastMessage: null });
    await until(async () => (await load(desk, auth, taskId)).task.workflowState === "awaiting_delivery");
    const parked = desk.store.getTask(taskId)!;
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${parked.current_stage_id}/reject`, {
      reason: "修复磁盘后重做", expectedRunId: parked.current_run_id,
    })).status).toBe(200);
    await until(() => session.creates.length === 2);
    expect(session.creates[1]?.options.workspaceId).toBe("ws_owner");
    expect(session.creates[1]?.options.worktree).toBeUndefined();
  });

  it("fails an owner rerun after a retarget without creating on the replacement host", async () => {
    const previous = new FakeSession();
    previous.holdWaits = true;
    previous.createdWorkspaceId = "ws_previous";
    const next = new FakeSession();
    next.holdWaits = true;
    const desk = await boot(previous, next);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "重试换端点", connectionId, "/work/app");
    const templateId = await makeTemplate(desk, auth, [agent("开发", 0, true)]);
    const taskId = await makeTask(desk, auth, project, "重试换端点", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    expect(previous.creates[0]?.options.worktree?.mode).toBe("branch-off");
    previous.releaseWait({ status: "error", error: "disk full", lastMessage: null });
    await until(async () => (await load(desk, auth, taskId)).task.workflowState === "awaiting_delivery");

    await retarget(desk, auth, connectionId);
    // 待交付的运行不会因为换端点被终结；打回要复用的 worktree 钉在旧端点，
    // 这是确定的配置失败，不是可恢复的断线，所以必须失败且不落到新主机上。
    const parked = desk.store.getTask(taskId)!;
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${parked.current_stage_id}/reject`, {
      reason: "打回后应由原端点工作区继续", expectedRunId: parked.current_run_id,
    })).status).toBe(200);
    expect(next.creates).toHaveLength(0);
    expect(next.refreshCalls).toBe(0);
    const failed = await load(desk, auth, taskId);
    expect(failed.task.workflowState).toBe("failed");
    expect(failed.runs.at(-1)?.error).toContain("端点已变更");
  });

  it("does not look up a former source agent on a retargeted host when its workspace is missing", async () => {
    const previous = new FakeSession();
    previous.holdWaits = true;
    previous.createdWorkspaceId = null;
    const next = new FakeSession();
    next.holdWaits = true;
    next.serverId = "srv_next";
    next.createdWorkspaceId = null;
    next.revealWorkspaceId = "ws_next";
    const desk = await boot(previous, next);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "跟随换端点", connectionId, "/work/app");
    const templateId = await makeTemplate(desk, auth, [agent("开发", 0, true), agent("审查", 1, false)]);
    const taskId = await makeTask(desk, auth, project, "跟随换端点", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const ownerRun = desk.store.listStageRuns(taskId)[0]!;
    expect(ownerRun.paseo_workspace_id).toBeNull();
    await retarget(desk, auth, connectionId);
    next.agents = [sampleAgent({ id: previous.creates[0]!.agentId, workspaceId: "ws_unrelated" })];
    expect((await load(desk, auth, taskId)).currentWorkspace).toBeNull();
    const delivered = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/deliver`, {
      method: "POST",
      headers: { authorization: `Bearer ${previous.creates[0]!.options.env!.FOLIO_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ summary: "原代理交付" }),
    });
    expect(delivered.status).toBe(200);
    expect(next.refreshCalls).toBe(0);
    expect(next.creates).toHaveLength(0);
    expect((await load(desk, auth, taskId)).runs.at(-1)?.error).toContain("端点已变更");
    expect(desk.store.getStageRun(ownerRun.id)?.paseo_workspace_id).toBeNull();

    next.agents = [];
    const freshTask = await makeTask(desk, auth, project, "新端点首次启动", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${freshTask}/start`, {})).status).toBe(200);
    expect(next.creates[0]?.options.worktree?.mode).toBe("branch-off");
    expect(desk.store.listStageRuns(freshTask)[0]).toMatchObject({ paseo_workspace_id: null, paseo_endpoint_generation: 1 });
    await deliverCurrent(desk, freshTask);
    expect(next.refreshCalls).toBe(1);
    expect(next.creates[1]?.options.workspaceId).toBe("ws_next");
  });

  it("drops an in-flight source lookup after a retarget without backfilling or creating", async () => {
    const previous = new FakeSession();
    previous.holdWaits = true;
    previous.createdWorkspaceId = null;
    previous.revealWorkspaceId = "ws_previous";
    let releaseInspect = () => {};
    previous.refreshGate = new Promise((resolve) => { releaseInspect = resolve; });
    const next = new FakeSession();
    const desk = await boot(previous, next);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "查询中换端点", connectionId, "/work/app");
    const templateId = await makeTemplate(desk, auth, [agent("开发", 0, true), agent("审查", 1, false)]);
    const taskId = await makeTask(desk, auth, project, "查询中换端点", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const ownerRun = desk.store.listStageRuns(taskId)[0]!;
    const delivering = deliverCurrent(desk, taskId);
    try {
      await until(() => previous.refreshCalls === 1);
      await retarget(desk, auth, connectionId);
    } finally {
      releaseInspect();
      await delivering;
    }
    expect(next.refreshCalls).toBe(0);
    expect(next.creates).toHaveLength(0);
    expect(desk.store.getStageRun(ownerRun.id)?.paseo_workspace_id).toBeNull();
    expect((await load(desk, auth, taskId)).runs.at(-1)?.error).toContain("端点已变更");
  });

  it("holds the run on a late quota receipt after a retarget, without querying or rebuilding on the new host", async () => {
    const previous = new FakeSession();
    previous.holdWaits = true;
    const next = new FakeSession();
    next.holdWaits = true;
    const desk = await boot(previous, next);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "重建换端点", connectionId, "/work/app");
    const templateId = await makeTemplate(desk, auth, [
      agent("开发", 0, true, {}, "agent", ["omp/viate/grok-4.7", "codex/gpt-6.1-sol"]),
    ]);
    const taskId = await makeTask(desk, auth, project, "重建换端点", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runId = desk.store.getTask(taskId)?.current_run_id ?? "";
    const originalTokens = desk.store.activeRunTokens(runId).map((row) => row.id);
    expect(originalTokens).toHaveLength(1);
    await retarget(desk, auth, connectionId);
    // 端点变了不等于已经终结：已经在跑的运行保留原样，等恢复后查证。
    previous.releaseWait({ status: "error", error: "429 insufficient_quota", lastMessage: null });
    await until(() => desk.store.getTask(taskId)?.workflow_state === "blocked");
    expect(desk.store.getTask(taskId)).toMatchObject({ status: "blocked", workflow_state: "blocked", current_run_id: runId });
    expect(desk.store.getStageRun(runId)).toMatchObject({ status: "running", error: null, candidate_index: 0 });
    expect(desk.store.getStageRun(runId)?.paseo_unreachable_at).toBeTruthy();
    expect(desk.store.activeRunTokens(runId).map((row) => row.id)).toEqual(originalTokens);
    expect(next.refreshCalls).toBe(0);
    expect(next.creates).toHaveLength(0);
  });

  it("reuses the owner worktree when a 429 replacement fails and the stage is rejected", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.serverId = "srv_anchor";
    session.createdWorkspaceId = "ws_anchor";
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "锚点", connectionId, "/work/app");
    const templateId = await makeTemplate(desk, auth, [
      agent("开发", 0, true, {}, "agent", ["omp/viate/grok-4.7", "codex/gpt-6.1-sol"]),
    ]);
    const taskId = await makeTask(desk, auth, project, "锚点", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    expect(session.creates[0]?.options.worktree?.mode).toBe("branch-off");
    expect(session.creates[0]?.options.workspaceId).toBeUndefined();
    session.failCreate = new Error("replacement failed");
    session.releaseWait({ status: "error", error: "429 insufficient_quota", lastMessage: "跨厂" });
    await until(async () => (await load(desk, auth, taskId)).task.workflowState === "failed");
    const owner = desk.store.listStageRuns(taskId)[0];
    expect(owner?.paseo_workspace_id).toBe("ws_anchor");
    expect(owner?.paseo_agent_id).toBeNull();
    expect((await load(desk, auth, taskId)).currentWorkspace).toBeNull();
    session.failCreate = null;
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${owner!.task_stage_id}/reject`, {
      reason: "切换失败后打回重做", expectedRunId: owner!.id,
    })).status).toBe(200);
    await until(() => session.creates.length === 2);
    expect(session.creates[1]?.options.workspaceId).toBe("ws_anchor");
    expect(session.creates[1]?.options.worktree).toBeUndefined();
  });

  it("inspects a missing workspace id, and fails the follower without creating an agent when inspect is empty", async () => {
    const found = new FakeSession();
    found.holdWaits = true;
    found.createdWorkspaceId = null;
    found.revealWorkspaceId = "ws_inspect";
    const desk = await boot(found);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "兜底", connectionId, "/work/app");
    const templateId = await makeTemplate(desk, auth, [agent("开发", 0, true), agent("审查", 1, false)]);
    const taskId = await makeTask(desk, auth, project, "兜底", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const ownerRun = desk.store.listStageRuns(taskId)[0];
    expect(ownerRun?.paseo_workspace_id).toBeNull();
    desk.store.updateStageRun(ownerRun!.id, { paseo_endpoint_generation: null, updated_at: new Date().toISOString() });
    await deliverCurrent(desk, taskId);
    await until(() => found.creates.length === 2);
    expect(found.creates[1]?.options.workspaceId).toBe("ws_inspect");
    expect(found.creates[1]?.options.worktree).toBeUndefined();
    expect(desk.store.getStageRun(ownerRun?.id ?? "")?.paseo_workspace_id).toBe("ws_inspect");

    const missing = new FakeSession();
    missing.holdWaits = true;
    missing.createdWorkspaceId = null;
    const missingDesk = await boot(missing);
    const missingAuth = await login(missingDesk.app, missingDesk.passphrase);
    const missingConnection = await connect(missingDesk, missingAuth);
    const missingProject = await makeProject(missingDesk, missingAuth, "缺失", missingConnection, "/work/app");
    const missingTemplate = await makeTemplate(missingDesk, missingAuth, [agent("开发", 0, true), agent("审查", 1, false)]);
    const missingTask = await makeTask(missingDesk, missingAuth, missingProject, "缺失", missingTemplate);
    expect((await json(missingDesk, missingAuth, "POST", `/api/tasks/${missingTask}/start`, {})).status).toBe(200);
    await deliverCurrent(missingDesk, missingTask);
    await until(async () => (await load(missingDesk, missingAuth, missingTask)).task.workflowState === "failed");
    expect(missing.creates).toHaveLength(1);
    const failed = await load(missingDesk, missingAuth, missingTask);
    expect(failed.task.status).toBe("blocked");
    expect(failed.runs.at(-1)?.error ?? "").toContain("没有 workspace");
  });

  it("does not reuse across hosts or directories, but merges a blank cwd with the project default at runtime", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.createdWorkspaceId = "ws_main";
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const left = await connect(desk, auth);
    const right = await connect(desk, auth);
    const project = await makeProject(desk, auth, "跨组", left, "/work/app");
    const otherDir = await makeTemplate(desk, auth, [
      agent("开发", 0, true),
      agent("文档", 1, true, { cwd: "/work/docs" }),
    ]);
    const otherHost = await makeTemplate(desk, auth, [
      agent("开发", 0, true),
      agent("远端", 1, false, { connectionId: right }),
    ]);
    const merged = await makeTemplate(desk, auth, [
      agent("开发", 0, true),
      agent("审查", 1, true, { cwd: "/work/app" }),
    ]);
    const plain = await makeTemplate(desk, auth, [agent("开发", 0, false)]);

    const docsTask = await makeTask(desk, auth, project, "别的目录", otherDir);
    expect((await json(desk, auth, "POST", `/api/tasks/${docsTask}/start`, {})).status).toBe(200);
    await deliverCurrent(desk, docsTask);
    await until(() => session.creates.length === 2);
    expect(session.creates[1]?.options.worktree?.mode).toBe("branch-off");
    expect(session.creates[1]?.options.workspaceId).toBeUndefined();

    const beforeHost = session.creates.length;
    const hostTask = await makeTask(desk, auth, project, "别的宿主机", otherHost);
    expect((await json(desk, auth, "POST", `/api/tasks/${hostTask}/start`, {})).status).toBe(200);
    await deliverCurrent(desk, hostTask);
    await until(() => session.creates.length === beforeHost + 2);
    const hostCreate = session.creates.at(-1)?.options;
    expect(hostCreate?.worktree).toBeUndefined();
    expect(hostCreate?.workspaceId).toBeUndefined();

    const beforeMerge = session.creates.length;
    const mergeTask = await makeTask(desk, auth, project, "运行时合并", merged);
    expect((await json(desk, auth, "POST", `/api/tasks/${mergeTask}/start`, {})).status).toBe(200);
    await deliverCurrent(desk, mergeTask);
    await until(() => session.creates.length === beforeMerge + 2);
    expect(session.creates.at(-1)?.options.workspaceId).toBe("ws_main");
    expect(session.creates.at(-1)?.options.worktree).toBeUndefined();

    const beforePlain = session.creates.length;
    const plainTask = await makeTask(desk, auth, project, "不开", plain);
    expect((await json(desk, auth, "POST", `/api/tasks/${plainTask}/start`, {})).status).toBe(200);
    expect(session.creates).toHaveLength(beforePlain + 1);
    expect(session.creates.at(-1)?.options.worktree).toBeUndefined();
    expect(session.creates.at(-1)?.options.workspaceId).toBeUndefined();
  });

  it("reuses the first agent stage when an old snapshot has two isolate flags in one group", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.createdWorkspaceId = "ws_legacy";
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "旧快照", connectionId, "/work/app");
    const templateId = await makeTemplate(desk, auth, [agent("开发", 0, true), agent("审查", 1, false)]);
    const taskId = await makeTask(desk, auth, project, "旧快照", templateId);
    desk.store.db.prepare("UPDATE task_stages SET isolate_workspace = 1 WHERE task_id = ? AND position = 1").run(taskId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    await deliverCurrent(desk, taskId);
    await until(() => session.creates.length === 2);
    expect(session.creates[1]?.options.workspaceId).toBe("ws_legacy");
    expect(session.creates[1]?.options.worktree).toBeUndefined();
  });
});

function agent(
  name: string,
  position: number,
  isolate: boolean,
  extra: { connectionId?: string | null; cwd?: string | null } = {},
  kind: "agent" = "agent",
  providers = ["omp/viate/grok-4.7"],
) {
  return {
    name,
    kind,
    position,
    promptTemplate: `${name}角色`,
    isolateWorkspace: isolate,
    autoAdvance: true,
    connectionId: extra.connectionId ?? null,
    cwd: extra.cwd ?? null,
    modelCandidates: providers.map((provider) => ({ provider, modeId: null, thinkingOptionId: null })),
  };
}

async function boot(session: FakeSession, replacement?: FakeSession): Promise<OpenedDesk & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-isolation-"));
  const dataDir = path.join(root, "desk");
  const desk = openDesk(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: ({ url }) => url === "ws://127.0.0.1:6768/ws" ? replacement ?? session : session, waitTimeoutMs: 30, timerPollMs: 0 },
  );
  const passphrase = (await readFile(path.join(dataDir, "owner-passphrase.txt"), "utf8")).trim();
  const openedDesk = { ...desk, root, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

async function connect(desk: OpenedDesk, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const id = await idOf(created, "connection");
  expect((await json(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function retarget(desk: OpenedDesk, auth: { cookie: string; csrf: string }, connectionId: string): Promise<void> {
  expect((await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { url: "ws://127.0.0.1:6768/ws" })).status).toBe(200);
  expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
}

async function makeProject(desk: OpenedDesk, auth: { cookie: string; csrf: string }, name: string, connectionId: string, cwd: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/projects", {
    name,
    defaultConnectionId: connectionId,
    defaultCwd: cwd,
    maxConcurrency: 0,
  });
  expect(response.status).toBe(201);
  return idOf(response, "project");
}

async function makeTemplate(desk: OpenedDesk, auth: { cookie: string; csrf: string }, stages: unknown[]): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/templates", { name: `模板-${stages.length}`, stages, catalogConnectionId: catalogConnectionFor(desk.store) });
  expect(response.status).toBe(201);
  return templateIdOf(response);
}

async function makeTask(desk: OpenedDesk, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", { projectId, title, templateId });
  expect(response.status).toBe(201);
  return idOf(response, "task");
}

function json(desk: OpenedDesk, auth: { cookie: string; csrf: string }, method: string, pathname: string, body: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, { method, body: JSON.stringify(body) })));
}

async function deliverCurrent(desk: OpenedDesk, taskId: string): Promise<void> {
  const task = desk.store.getTask(taskId);
  const runId = task?.current_run_id;
  if (!runId) throw new Error("missing run");
  await desk.engine.deliverStage(taskId, runId, { kind: "agent", name: "阶段", stageRunId: runId }, { summary: "交付" });
}

async function load(desk: OpenedDesk, auth: { cookie: string; csrf: string }, taskId: string) {
  const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  if (!body || typeof body !== "object") throw new Error("bad task");
  return body as {
    task: { status: string; workflowState: string };
    stages: Array<{ id: string; name: string }>;
    runs: Array<{ error: string | null }>;
    currentWorkspace: { url: string; workspaceId: string } | null;
  };
}

async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
  // Platform clock: stage waits use real timers. Fake timers would skip them.
  const deadline = Date.now() + 4000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for workflow");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function issueIdentity(desk: OpenedDesk, auth: { cookie: string; csrf: string }, name: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/identities", { displayName: name });
  expect(response.status).toBe(201);
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("identity" in body)) throw new Error("missing identity");
  const identity = body.identity;
  if (!identity || typeof identity !== "object" || !("agentKey" in identity) || typeof identity.agentKey !== "string") {
    throw new Error("missing identity");
  }
  return identity.agentKey;
}

async function issueToken(desk: OpenedDesk, auth: { cookie: string; csrf: string }, agentKey: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tokens", { agentKey, name: "管家", scope: "admin", canApproveHumanStages: false });
  expect(response.status).toBe(201);
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("secret" in body) || typeof body.secret !== "string") throw new Error("missing token");
  return body.secret;
}

async function rpc(desk: OpenedDesk, token: string, name: string, args: unknown): Promise<unknown> {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return response.json();
}

function toolCode(body: unknown): string | null {
  if (!body || typeof body !== "object" || !("result" in body)) return null;
  const result = body.result;
  if (!result || typeof result !== "object" || !("content" in result) || !Array.isArray(result.content)) return null;
  const text = result.content[0];
  if (!text || typeof text !== "object" || !("text" in text) || typeof text.text !== "string") return null;
  const parsed: unknown = JSON.parse(text.text);
  if (!parsed || typeof parsed !== "object" || !("code" in parsed) || typeof parsed.code !== "string") return null;
  return parsed.code;
}

async function errorOf(response: Response): Promise<{ code?: string; message?: string }> {
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("error" in body)) return {};
  const error = body.error;
  if (!error || typeof error !== "object") return {};
  return {
    code: "code" in error && typeof error.code === "string" ? error.code : undefined,
    message: "message" in error && typeof error.message === "string" ? error.message : undefined,
  };
}

async function templateIdOf(response: Response): Promise<string> {
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("template" in body)) throw new Error("missing template");
  const template = body.template;
  if (!template || typeof template !== "object" || !("id" in template) || typeof template.id !== "string") throw new Error("missing template");
  return template.id;
}

async function idOf(response: Response, key: "connection" | "project" | "task"): Promise<string> {
  const body: unknown = await response.json();
  const row = key === "connection"
    ? (body && typeof body === "object" && "connection" in body ? body.connection : null)
    : key === "project"
      ? (body && typeof body === "object" && "project" in body ? body.project : null)
      : (body && typeof body === "object" && "task" in body ? body.task : null);
  if (!row || typeof row !== "object" || !("id" in row) || typeof row.id !== "string") throw new Error(`missing ${key}`);
  return row.id;
}
