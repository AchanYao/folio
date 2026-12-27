import { afterEach, describe, expect, it, vi } from "vitest";
import { HUMAN_ACTOR_NAME } from "@shared/human-identity.js";
import type { OpenedFolio } from "../server/open.js";
import type { FolioStore } from "../server/store/index.js";
import { authed, boot, catalogConnectionFor, cleanup, FakeSession, login, setProjectConcurrencyPool } from "./helpers.js";

const STAMP = "2026-08-15T03:04:05.000Z";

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

describe("task update, delete, and start write the same rows from every entry", () => {
  it("stores the same task columns and updated activity from human, admin, and tool updates", async () => {
    const desk = await openFrozen();
    const auth = await login(desk.app, desk.passphrase);
    const token = await issueAdmin(desk, auth, "管家");
    const projectId = await makeProject(desk, auth, "更新");
    const templateId = await makeTemplate(desk, auth, [humanStage("做", 0)]);
    const ids = {
      human: await makeTask(desk, auth, projectId, "待改"),
      admin: await makeTask(desk, auth, projectId, "待改"),
      tool: await makeTask(desk, auth, projectId, "待改"),
    };
    const patch = {
      title: "同一张单",
      description: "说明正文",
      status: "blocked",
      priority: "high",
      ownerName: "负责人甲",
      reviewerName: "验收人乙",
      nextAction: "先核对字段",
      acceptanceCriteria: "三个入口一致",
      templateId,
      worktreeEnabled: false,
      worktreeBase: "/repo/same",
      role: "admin",
    };

    const human = await update(desk, auth, token, "human", ids.human, patch);
    const admin = await update(desk, auth, token, "admin", ids.admin, patch);
    const tool = await update(desk, auth, token, "tool", ids.tool, patch);
    expect(human.status).toBe(200);
    expect(admin.status).toBe(200);
    expect(tool.status).toBe(200);
    expect(taskOf(human.body).title).toBe("同一张单");
    expect(taskOf(admin.body)).toMatchObject({ title: "同一张单", status: "blocked", priority: "high" });
    expect(taskOf(admin.body)).not.toHaveProperty("role");
    expect(taskOf(tool.body)).toMatchObject({ title: "同一张单", ownerName: "负责人甲" });

    const humanRow = stored(desk.store, ids.human);
    const adminRow = stored(desk.store, ids.admin);
    const toolRow = stored(desk.store, ids.tool);
    expect(withoutId(adminRow)).toEqual(withoutId(humanRow));
    expect(withoutId(toolRow)).toEqual(withoutId(humanRow));
    expect(humanRow).toMatchObject({
      title: "同一张单",
      description: "说明正文",
      status: "blocked",
      priority: "high",
      owner_name: "负责人甲",
      reviewer_name: "验收人乙",
      next_action: "先核对字段",
      acceptance_criteria: "三个入口一致",
      template_id: templateId,
      worktree_enabled: 0,
      worktree_base: "/repo/same",
      project_id: projectId,
      updated_at: STAMP,
    });
    expect(updatedActivity(desk.store, ids.human)).toEqual({
      actor_type: "human",
      actor_name: HUMAN_ACTOR_NAME,
      kind: "updated",
      body: "更新了任务。",
      created_at: STAMP,
    });
    expect(updatedActivity(desk.store, ids.admin)).toEqual({
      actor_type: "agent",
      actor_name: "管家",
      kind: "updated",
      body: "更新了任务。",
      created_at: STAMP,
    });
    expect(updatedActivity(desk.store, ids.tool)).toEqual(updatedActivity(desk.store, ids.admin));

    const cleared = await update(desk, auth, token, "human", ids.human, { ownerName: null });
    const clearedAdmin = await update(desk, auth, token, "admin", ids.admin, { ownerName: null });
    const clearedTool = await update(desk, auth, token, "tool", ids.tool, { ownerName: null });
    expect(cleared.status).toBe(200);
    expect(stored(desk.store, ids.human).owner_name).toBe(HUMAN_ACTOR_NAME);
    expect(stored(desk.store, ids.admin).owner_name).toBe("管家");
    expect(stored(desk.store, ids.tool).owner_name).toBe("管家");
    expect(clearedAdmin.status).toBe(200);
    expect(clearedTool.status).toBe(200);
    expect(stored(desk.store, ids.human).reviewer_name).toBe("验收人乙");
  });

  it("rejects the same illegal update from every entry and writes nothing", async () => {
    const desk = await openFrozen();
    const auth = await login(desk.app, desk.passphrase);
    const token = await issueAdmin(desk, auth, "管家");
    const projectId = await makeProject(desk, auth, "校验");
    const ids = await Promise.all([0, 1, 2].map(() => makeTask(desk, auth, projectId, "原标题")));
    const cases = [
      { name: "done", body: { status: "done", priority: "nope" }, status: 403, code: "human_accept_required", message: "完成只能由人在待验收时点验收通过。", agentMessage: "Only a human can mark a task done by accepting it while it awaits acceptance." },
      { name: "closed", body: { status: "closed" }, status: 400, code: "bad_status", message: "请使用专用关闭操作。", agentMessage: "Use the dedicated close action." },
      { name: "unknown", body: { status: "nope" }, status: 400, code: "bad_status", message: "不认识的状态。", agentMessage: "Unknown status." },
      { name: "missing project", body: { projectId: "prj_missing", title: "不该写上" }, status: 400, code: "bad_project", message: "项目不存在。", agentMessage: "Project not found." },
      { name: "null reviewer", body: { reviewerName: null }, status: 400, code: "bad_field", message: "验收人需要是文字。", agentMessage: "Reviewer must be a string." },
    ];
    for (const [index, item] of cases.entries()) {
      const id = ids[index % ids.length]!;
      const before = stored(desk.store, id);
      const activities = desk.store.collaboration.listActivity(id).length;
      const human = await update(desk, auth, token, "human", id, item.body);
      const admin = await update(desk, auth, token, "admin", id, item.body);
      const tool = await update(desk, auth, token, "tool", id, item.body);
      expect(failureOf(human.status, human.body), item.name).toEqual({ status: item.status, code: item.code, message: item.message });
      expect(failureOf(admin.status, admin.body), item.name).toEqual({ status: item.status, code: item.code, message: item.agentMessage });
      expect(failureOf(tool.status, tool.body), item.name).toEqual({ status: item.status, code: item.code, message: item.agentMessage });
      expect(stored(desk.store, id), item.name).toEqual(before);
      expect(desk.store.collaboration.listActivity(id), item.name).toHaveLength(activities);
    }
    const missing = await update(desk, auth, token, "human", "tsk_missing", { title: "没有" });
    const missingAdmin = await update(desk, auth, token, "admin", "tsk_missing", { title: "没有" });
    const missingTool = await update(desk, auth, token, "tool", "tsk_missing", { title: "没有" });
    expect(failureOf(missing.status, missing.body)).toEqual({ status: 404, code: "not_found", message: "任务不存在。" });
    for (const result of [missingAdmin, missingTool]) {
      expect(failureOf(result.status, result.body)).toEqual({ status: 404, code: "not_found", message: "Task not found." });
    }
  });

  it("keeps workflow, closure, and stage-token update rules on their existing paths", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await open(session);
    const auth = await login(desk.app, desk.passphrase);
    const token = await issueAdmin(desk, auth, "管家");
    const projectId = await makeProject(desk, auth, "流程", { connection: true });
    const templateId = await makeTemplate(desk, auth, [humanStage("验收", 0)]);
    const editableId = await makeTemplate(desk, auth, [{ ...agentStage("实现", 0), allowAgentEditTask: true }]);
    const flowing = await makeTask(desk, auth, projectId, "流程中", templateId);
    expect((await start(desk, auth, token, "human", flowing, {})).status).toBe(200);
    const beforeFlowing = stored(desk.store, flowing);
    const review = await update(desk, auth, token, "human", flowing, { status: "awaiting_review" });
    const reviewAdmin = await update(desk, auth, token, "admin", flowing, { status: "awaiting_review" });
    const reviewTool = await update(desk, auth, token, "tool", flowing, { status: "awaiting_review" });
    expect(failureOf(review.status, review.body)).toEqual({
      status: 409,
      code: "workflow_managed",
      message: "有流程的任务不能直接改成待验收或完成。",
    });
    for (const result of [reviewAdmin, reviewTool]) {
      expect(failureOf(result.status, result.body)).toEqual({
        status: 409,
        code: "workflow_managed",
        message: "A workflow task cannot be set directly to awaiting acceptance or done.",
      });
    }
    expect(stored(desk.store, flowing)).toEqual(beforeFlowing);

    const finished = await makeTask(desk, auth, projectId, "已完成", templateId);
    expect((await start(desk, auth, token, "human", finished, {})).status).toBe(200);
    desk.store.tasks.updateTask(finished, { status: "done", workflow_state: "completed", updated_at: new Date().toISOString() });
    const beforeFinished = stored(desk.store, finished);
    const reopened = await update(desk, auth, token, "admin", finished, { status: "backlog" });
    const reopenedHuman = await update(desk, auth, token, "human", finished, { status: "backlog" });
    const reopenedTool = await update(desk, auth, token, "tool", finished, { status: "backlog" });
    expect(failureOf(reopenedHuman.status, reopenedHuman.body)).toEqual({
      status: 409,
      code: "workflow_managed",
      message: "已完成的流程任务不能从看板改状态，请打回阶段重开。",
    });
    for (const result of [reopened, reopenedTool]) {
      expect(failureOf(result.status, result.body)).toEqual({
        status: 409,
        code: "workflow_managed",
        message: "A completed workflow task cannot change status from the board. Send back a stage to reopen it.",
      });
    }
    expect(stored(desk.store, finished)).toEqual(beforeFinished);

    const closed = await makeTask(desk, auth, projectId, "已关闭");
    desk.store.tasks.updateTask(closed, { status: "closed", workflow_state: "closed", updated_at: new Date().toISOString() });
    const beforeClosed = stored(desk.store, closed);
    const closedPatch = await update(desk, auth, token, "tool", closed, { title: "不该改" });
    expect(failureOf(closedPatch.status, closedPatch.body).code).toBe("task_closed");
    expect(stored(desk.store, closed)).toEqual(beforeClosed);

    const editing = await makeTask(desk, auth, projectId, "阶段正文", editableId);
    expect((await start(desk, auth, token, "human", editing, {})).status).toBe(200);
    const runToken = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    expect(runToken.startsWith("folio_run_")).toBe(true);
    const illegal = await agentPatch(desk, runToken, editing, { title: "不该走管理更新", reason: "原因", status: "done" });
    expect(failureOf(illegal.status, illegal.body)).toMatchObject({ status: 403, code: "forbidden_field" });
    expect(stored(desk.store, editing).title).toBe("阶段正文");
    expect(desk.store.collaboration.listActivity(editing).some((item) => item.kind === "updated")).toBe(false);
    const edited = await agentPatch(desk, runToken, editing, { title: "阶段改过", reason: "补一句" });
    expect(edited.status).toBe(200);
    expect(stored(desk.store, editing).title).toBe("阶段改过");
    expect(desk.store.collaboration.listComments(editing).some((item) => item.body.includes("[需求正文变更]"))).toBe(true);
    expect(desk.store.collaboration.listActivity(editing).some((item) => item.kind === "updated" && item.body === "更新了任务。")).toBe(false);
  });

  it("moves a running task onto a full project and releases the source slot from every entry", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await open(session);
    const auth = await login(desk.app, desk.passphrase);
    const token = await issueAdmin(desk, auth, "管家");
    const templateId = await makeTemplate(desk, auth, [agentStage("实现", 0)]);
    const observed = [];
    for (const entry of ["human", "admin", "tool"] as const) {
      const source = await makeProject(desk, auth, `${entry}-源`, { connection: true, maxConcurrency: 1 });
      const dest = await makeProject(desk, auth, `${entry}-满`, { connection: true, maxConcurrency: 1 });
      const holder = await makeTask(desk, auth, dest, "占槽", templateId);
      const mover = await makeTask(desk, auth, source, "搬走", templateId);
      const queued = await makeTask(desk, auth, source, "排队", templateId);
      expect((await start(desk, auth, token, "human", holder, {})).status).toBe(200);
      expect((await start(desk, auth, token, "human", mover, {})).status).toBe(200);
      expect((await start(desk, auth, token, "human", queued, {})).status).toBe(200);
      expect(desk.store.tasks.getTask(holder)?.workflow_state).toBe("running");
      expect(desk.store.tasks.getTask(queued)?.workflow_state).toBe("waiting_slot");

      // Active resource-holding task cannot be moved across project pools (409 resource_claim_active across all entries).
      const blockedMove = await update(desk, auth, token, entry, mover, { projectId: dest, keepBoundWorkflow: true });
      if (entry === "tool") {
        expect(blockedMove.status, entry).toBe(200);
        expect((blockedMove.body.error as { code?: string } | undefined)?.code ?? blockedMove.body.code, entry).toBe("resource_claim_active");
      } else {
        expect(blockedMove.status, entry).toBe(409);
        expect((blockedMove.body.error as { code?: string } | undefined)?.code, entry).toBe("resource_claim_active");
      }
      expect(stored(desk.store, mover).project_id, entry).toBe(source);
      expect(desk.store.tasks.getTask(mover)?.workflow_state, entry).toBe("running");

      // Non-holding queued task can be moved into dest across all entries with identical state and project_moved activity.
      const moved = await update(desk, auth, token, entry, queued, { projectId: dest, keepBoundWorkflow: true });
      expect(moved.status, entry).toBe(200);
      expect(stored(desk.store, queued).project_id, entry).toBe(dest);
      expect(desk.store.tasks.getTask(queued)?.workflow_state, entry).toBe("waiting_slot");
      observed.push({
        mover: comparableTask(stored(desk.store, queued)),
        queued: desk.store.tasks.getTask(queued)?.workflow_state,
        updated: activityOf(desk.store, queued, "project_moved"),
      });
    }
    expect(observed[1]!.mover).toEqual(observed[0]!.mover);
    expect(observed[2]!.mover).toEqual(observed[0]!.mover);
    expect(observed[1]!.queued).toBe(observed[0]!.queued);
    expect(observed[2]!.queued).toBe(observed[0]!.queued);
    expect(observed[0]!.updated.actor_type).toBe("human");
    expect(observed[0]!.updated.body).toContain("已绑定的阶段与执行环境未变更");
    expect(observed[1]!.updated).toMatchObject({ actor_type: "agent", actor_name: "管家", kind: "project_moved" });
    expect(observed[1]!.updated.body).toContain("仅将所属项目调整为「admin-满」");
    expect(observed[2]!.updated).toMatchObject({ actor_type: "agent", actor_name: "管家", kind: "project_moved" });
    expect(observed[2]!.updated.body).toContain("仅将所属项目调整为「tool-满」");
  });

  it("deletes through human and admin with the same attachment queue, wake, and slot release", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await open(session);
    const auth = await login(desk.app, desk.passphrase);
    const token = await issueAdmin(desk, auth, "管家");
    const agentTemplate = await makeTemplate(desk, auth, [agentStage("实现", 0)]);
    const humanTemplate = await makeTemplate(desk, auth, [humanStage("等人", 0)]);
    const effects = [];
    for (const entry of ["human", "admin"] as const) {
      const projectId = await makeProject(desk, auth, `${entry}-删`, { connection: true, maxConcurrency: 1 });
      const holder = await makeTask(desk, auth, projectId, "占槽", agentTemplate);
      const queued = await makeTask(desk, auth, projectId, "排队", agentTemplate);
      const upstream = await makeTask(desk, auth, projectId, "上游");
      const downstream = await makeTask(desk, auth, projectId, "下游", humanTemplate);
      expect((await start(desk, auth, token, "human", holder, {})).status).toBe(200);
      expect((await start(desk, auth, token, "human", queued, {})).status).toBe(200);
      expect(desk.store.tasks.getTask(queued)?.workflow_state).toBe("waiting_slot");
      const link = await post(desk, auth, `/api/tasks/${upstream}/links`, { targetTaskId: downstream, relation: "blocks" });
      expect(link.status).toBe(201);
      expect((await start(desk, auth, token, "human", downstream, {})).status).toBe(200);
      expect(desk.store.tasks.getTask(downstream)?.workflow_state).toBe("waiting_dependencies");
      const localKey = `local/${entry}`;
      const remoteKey = `remote/${entry}`;
      attach(desk.store, upstream, "local", localKey);
      attach(desk.store, upstream, "s3", remoteKey);
      const removed = await remove(desk, auth, token, entry, upstream);
      expect(removed.status, entry).toBe(200);
      expect(removed.body).toEqual({ ok: true });
      expect(desk.store.tasks.getTask(upstream), entry).toBeNull();
      expect(desk.store.tasks.getTask(downstream)?.workflow_state, entry).toBe("waiting_human");
      await settledDeletes(desk.store, localKey, remoteKey);
      const released = await remove(desk, auth, token, entry, holder);
      expect(released.status, entry).toBe(200);
      expect(desk.store.tasks.getTask(queued)?.workflow_state, entry).toBe("running");
      effects.push({
        downstream: desk.store.tasks.getTask(downstream)?.workflow_state,
        queued: desk.store.tasks.getTask(queued)?.workflow_state,
        remote: { storage_backend: pending(desk.store, remoteKey)?.storage_backend, attempts: pending(desk.store, remoteKey)?.attempts },
      });
    }
    expect(effects[1]).toEqual(effects[0]);
    const missing = await remove(desk, auth, token, "human", "tsk_missing");
    const missingAdmin = await remove(desk, auth, token, "admin", "tsk_missing");
    expect(failureOf(missing.status, missing.body)).toEqual({ status: 404, code: "not_found", message: "任务不存在。" });
    expect(failureOf(missingAdmin.status, missingAdmin.body)).toEqual({ status: 404, code: "not_found", message: "Task not found." });
  });

  it("starts the same snapshot from every entry and keeps custom start on the admin side", async () => {
    const desk = await open();
    const auth = await login(desk.app, desk.passphrase);
    const token = await issueAdmin(desk, auth, "管家");
    const projectId = await makeProject(desk, auth, "启动");
    const templateId = await makeTemplate(desk, auth, [humanStage("验收", 0), humanStage("收尾", 1)]);
    const input = { templateId, worktreeEnabled: false, worktreeBase: "/repo/start" };
    const started = [];
    for (const entry of ["human", "admin", "tool"] as const) {
      const id = await makeTask(desk, auth, projectId, `标准${entry}`);
      const response = await start(desk, auth, token, entry, id, input);
      expect(response.status, entry).toBe(200);
      expect(taskOf(response.body).workflowState, entry).toBe("waiting_human");
      started.push({
        task: comparableTask(stored(desk.store, id)),
        stages: stageShape(desk.store, id),
        activities: activityShape(desk.store, id),
      });
    }
    expect(started[1]!.task).toEqual(started[0]!.task);
    expect(started[2]!.task).toEqual(started[0]!.task);
    expect(started[0]!.task).toMatchObject({
      template_id: templateId,
      worktree_enabled: 0,
      worktree_base: "/repo/start",
      workflow_state: "waiting_human",
      status: "awaiting_review",
    });
    expect(started[1]!.stages).toEqual(started[0]!.stages);
    expect(started[2]!.stages).toEqual(started[0]!.stages);
    expect(started[0]!.stages.map((stage) => stage.name)).toEqual(["验收", "收尾"]);
    expect(started[1]!.activities.map((item) => item.body)).toEqual(started[0]!.activities.map((item) => item.body));
    expect(started[2]!.activities.map((item) => item.body)).toEqual(started[0]!.activities.map((item) => item.body));
    expect(started[0]!.activities.every((item) => item.actor_type === "human" || item.actor_type === "system")).toBe(true);
    expect(started[1]!.activities.some((item) => item.actor_type === "agent" && item.actor_name === "管家")).toBe(true);

    const humanCustom = await makeTask(desk, auth, projectId, "人忽略定制", templateId);
    const humanIgnored = await start(desk, auth, token, "human", humanCustom, {
      templateId,
      stagePatches: "nope",
      stages: [humanStage("不该出现", 0)],
    });
    expect(humanIgnored.status).toBe(200);
    expect(stageShape(desk.store, humanCustom).map((stage) => stage.name)).toEqual(["验收", "收尾"]);

    const adminConflict = await makeTask(desk, auth, projectId, "管理拒绝定制");
    const conflict = await start(desk, auth, token, "admin", adminConflict, {
      templateId,
      stages: [humanStage("不该绑定", 0)],
    });
    expect(failureOf(conflict.status, conflict.body).code).toBe("bad_field");
    expect(desk.store.workflow.taskHasStages(adminConflict)).toBe(false);
    const adminPatches = await makeTask(desk, auth, projectId, "管理拒绝补丁", templateId);
    const badRest = await start(desk, auth, token, "admin", adminPatches, { stagePatches: "nope" });
    expect(failureOf(badRest.status, badRest.body)).toMatchObject({ status: 400, code: "bad_field", message: "stagePatches must be a list." });
    expect(desk.store.workflow.taskHasStages(adminPatches)).toBe(false);
    const toolPatches = await makeTask(desk, auth, projectId, "工具拒绝补丁", templateId);
    const badTool = await start(desk, auth, token, "tool", toolPatches, { stagePatches: "nope" });
    expect(failureOf(badTool.status, badTool.body)).toMatchObject({ status: 400, code: "bad_field", message: "stagePatches has the wrong type." });
    expect(desk.store.workflow.taskHasStages(toolPatches)).toBe(false);

    const custom = await makeTask(desk, auth, projectId, "管理自定义");
    const customStart = await start(desk, auth, token, "admin", custom, {
      stages: [humanStage("只此", 0)],
      reason: "定制",
    });
    expect(customStart.status).toBe(200);
    expect(stageShape(desk.store, custom).map((stage) => stage.name)).toEqual(["只此"]);
    expect(desk.store.collaboration.listActivity(custom).some((item) => item.kind === "workflow_customized" && item.body.includes("定制"))).toBe(true);

    const beforeIds = taskIds(desk.store);
    const rolledBack = await agentJson(desk, token, "POST", "/api/agent/v1/tasks", {
      projectId,
      title: "回滚400",
      autoStart: true,
      templateId,
      stages: [humanStage("冲突", 0)],
    });
    expect(failureOf(rolledBack.status, rolledBack.body).code).toBe("bad_field");
    const oneStage = await makeTemplate(desk, auth, [humanStage("唯一", 0)]);
    const only = templateStageId(desk.store, oneStage, "唯一");
    const rolledConflict = await toolCall(desk, token, "create_task", {
      projectId,
      title: "回滚409",
      autoStart: true,
      templateId: oneStage,
      stagePatches: [{ op: "remove_stage", stageId: only }],
    });
    expect(failureOf(rolledConflict.status, rolledConflict.body)).toMatchObject({ status: 409, code: "migration_no_remaining_stage" });
    expect(taskIds(desk.store)).toEqual(beforeIds);
  });
});

async function open(session?: FakeSession) {
  const desk = await boot(session ? { session } : undefined);
  opened.push(desk);
  return desk;
}

async function openFrozen() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(STAMP));
  return open();
}

async function makeProject(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  name: string,
  options?: { connection?: boolean; maxConcurrency?: number },
): Promise<string> {
  const body: Record<string, unknown> = { name };
  if (options?.connection) {
    const connectionId = catalogConnectionFor(desk.store);
    expect((await post(desk, auth, `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
    body.defaultConnectionId = connectionId;
    body.defaultCwd = "/work/app";
  }
  const response = await post(desk, auth, "/api/projects", body);
  expect(response.status).toBe(201);
  const project = response.body.project;
  if (!project || typeof project !== "object" || !("id" in project) || typeof project.id !== "string") throw new Error("missing project id");
  if ((options?.maxConcurrency ?? 0) > 0) setProjectConcurrencyPool(desk.store, project.id, options!.maxConcurrency!);
  return project.id;
}

async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, stages: object[]): Promise<string> {
  const connectionId = stages.some((stage) => "kind" in stage && stage.kind === "agent") ? catalogConnectionFor(desk.store) : undefined;
  const response = await post(desk, auth, "/api/templates", {
    name: `模板${stages.length}-${taskIds(desk.store).length}`,
    ...(connectionId ? { catalogConnectionId: connectionId } : {}),
    stages,
  });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  const template = response.body.template;
  if (!template || typeof template !== "object" || !("id" in template) || typeof template.id !== "string") throw new Error("missing template");
  return template.id;
}

function humanStage(name: string, position: number) {
  return { name, position, kind: "human_only", autoAdvance: false };
}

function agentStage(name: string, position: number) {
  return {
    name,
    position,
    kind: "agent",
    autoAdvance: true,
    modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
  };
}

async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId?: string): Promise<string> {
  const response = await post(desk, auth, "/api/tasks", { projectId, title, ...(templateId ? { templateId } : {}) });
  expect(response.status).toBe(201);
  return taskOf(response.body).id;
}

async function issueAdmin(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string): Promise<string> {
  const response = await post(desk, auth, "/api/tokens", { name });
  expect(response.status).toBe(201);
  const secret = response.body.secret;
  if (typeof secret !== "string") throw new Error("missing token");
  return secret;
}

type Entry = "human" | "admin" | "tool";

async function update(desk: OpenedFolio, auth: { cookie: string; csrf: string }, token: string, entry: Entry, id: string, body: Record<string, unknown>) {
  if (entry === "human") return send(desk, auth, "PATCH", `/api/tasks/${id}`, body);
  if (entry === "admin") return agentJson(desk, token, "PATCH", `/api/agent/v1/tasks/${id}`, body);
  return toolCall(desk, token, "update_task", { ...body, taskId: id });
}

async function remove(desk: OpenedFolio, auth: { cookie: string; csrf: string }, token: string, entry: "human" | "admin", id: string) {
  if (entry === "human") return send(desk, auth, "DELETE", `/api/tasks/${id}`);
  return agentJson(desk, token, "DELETE", `/api/agent/v1/tasks/${id}`);
}

async function start(desk: OpenedFolio, auth: { cookie: string; csrf: string }, token: string, entry: Entry, id: string, body: Record<string, unknown>) {
  if (entry === "human") return send(desk, auth, "POST", `/api/tasks/${id}/start`, body);
  if (entry === "admin") return agentJson(desk, token, "POST", `/api/agent/v1/tasks/${id}/start`, body);
  return toolCall(desk, token, "start_workflow", { ...body, taskId: id });
}

async function post(desk: OpenedFolio, auth: { cookie: string; csrf: string }, pathname: string, body?: unknown) {
  return send(desk, auth, "POST", pathname, body);
}

async function send(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown) {
  const response = await desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  return { status: response.status, body: await objectBody(response) };
}

async function agentJson(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown) {
  const response = await desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await objectBody(response) };
}

async function agentPatch(desk: OpenedFolio, token: string, id: string, body: Record<string, unknown>) {
  return agentJson(desk, token, "PATCH", `/api/agent/v1/tasks/${id}`, body);
}

async function toolCall(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return { status: response.status, body: toolBody(await objectBody(response)) };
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
  return parsed as Record<string, unknown>;
}

function taskOf(body: Record<string, unknown>): { id: string; title?: string; status?: string; priority?: string; ownerName?: string; workflowState?: string } {
  const task = body.task;
  if (!task || typeof task !== "object" || Array.isArray(task) || !("id" in task) || typeof task.id !== "string") throw new Error("missing task");
  return task as { id: string; title?: string; status?: string; priority?: string; ownerName?: string; workflowState?: string };
}

function stored(store: FolioStore, id: string): Record<string, unknown> {
  const row = store.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
  if (!row || typeof row !== "object") throw new Error("missing task row");
  return row as Record<string, unknown>;
}

function withoutId(row: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...row };
  delete copy.id;
  return copy;
}

function comparableTask(row: Record<string, unknown>): Record<string, unknown> {
  const copy = withoutId(row);
  for (const key of ["project_id", "title", "created_at", "updated_at", "current_stage_id", "current_run_id", "slot_wait_seq"]) delete copy[key];
  return copy;
}

function updatedActivity(store: FolioStore, taskId: string) {
  const row = store.collaboration.listActivity(taskId).find((item) => item.kind === "updated");
  if (!row) throw new Error("missing updated activity");
  return {
    actor_type: row.actor_type,
    actor_name: row.actor_name,
    kind: row.kind,
    body: row.body,
    created_at: row.created_at,
  };
}

function activityOf(store: FolioStore, taskId: string, kind: string) {
  const row = store.collaboration.listActivity(taskId).find((item) => item.kind === kind);
  if (!row) throw new Error(`missing ${kind} activity`);
  return {
    actor_type: row.actor_type,
    actor_name: row.actor_name,
    kind: row.kind,
    body: row.body,
    created_at: row.created_at,
  };
}

function stageShape(store: FolioStore, taskId: string) {
  return store.workflow.listTaskStages(taskId).map((stage) => ({
    position: stage.position,
    name: stage.name,
    kind: stage.kind,
    prompt_template: stage.prompt_template,
    auto_advance: stage.auto_advance,
    source_stage_id: stage.source_stage_id,
  }));
}

function activityShape(store: FolioStore, taskId: string) {
  return store.collaboration.listActivity(taskId).map((item) => ({
    actor_type: item.actor_type,
    actor_name: item.actor_name,
    kind: item.kind,
    body: item.body,
  })).sort((left, right) => `${left.kind}:${left.body}`.localeCompare(`${right.kind}:${right.body}`));
}

function templateStageId(store: FolioStore, templateId: string, name: string): string {
  const stage = store.templates.listWorkflowStages(templateId).find((item) => item.name === name);
  if (!stage) throw new Error(name);
  return stage.id;
}

function taskIds(store: FolioStore): string[] {
  return (store.db.prepare("SELECT id FROM tasks ORDER BY id").all() as Array<{ id: string }>).map((row) => row.id);
}

function attach(store: FolioStore, taskId: string, backend: "local" | "s3", storageKey: string): void {
  const stamp = new Date().toISOString();
  store.collaboration.insertAttachment({
    id: `att_${backend}_${storageKey.replaceAll("/", "_")}`,
    task_id: taskId,
    stage_run_id: null,
    filename: `${backend}.txt`,
    mime_type: "text/plain",
    size_bytes: 4,
    sha256: "abc123",
    storage_backend: backend,
    storage_key: storageKey,
    uploaded_by_type: "human",
    uploaded_by_name: HUMAN_ACTOR_NAME,
    created_at: stamp,
  });
}

function pending(store: FolioStore, storageKey: string): { storage_backend: string; storage_key: string; attempts: number } | undefined {
  return store.db.prepare("SELECT storage_backend, storage_key, attempts FROM pending_attachment_deletes WHERE storage_key = ?").get(storageKey) as {
    storage_backend: string;
    storage_key: string;
    attempts: number;
  } | undefined;
}

async function settledDeletes(store: FolioStore, localKey: string, remoteKey: string): Promise<void> {
  // The delete drain is armed with a real zero-delay timer on the storage gate. Fake timers would not prove that arming.
  const started = Date.now();
  while (Date.now() - started < 2000) {
    if (!pending(store, localKey) && pending(store, remoteKey)?.attempts === 0) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 15);
    await promise;
  }
  throw new Error(`attachment drain did not settle for ${localKey}`);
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
