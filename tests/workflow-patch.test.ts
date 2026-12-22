import { afterEach, describe, expect, it } from "vitest";
import type { TaskTemplateMigrationPreview, WorkflowStageDto } from "../shared/dto/workflow.js";
import { applyWorkflowPatch } from "../server/domain/workflow-patch.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindTaskSnapshot, boot, cleanup, login, withStoredVersion } from "./helpers.js";

const opened: (OpenedFolio & { root: string })[] = [];
afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

async function fixture(names = ["已交付", "当前", "后续"]) {
  const desk = await boot();
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const request = (path: string, method = "GET", body?: unknown) => {
    const payload = withStoredVersion(desk.store, method, `/api${path}`, body);
    return desk.app.request(`http://localhost/api${path}`, authed(auth, {
      method, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    }));
  };
  const created = await (await request("/templates", "POST", {
    name: "补丁模板", maxRejects: 3,
    stages: names.map((name, position) => ({ name, position, kind: "human_only", promptTemplate: `提示-${name}`, autoAdvance: position !== 0 })),
  })).json() as { template: { id: string; stages: WorkflowStageDto[] } };
  const { project } = await (await request("/projects", "POST", { name: "补丁项目" })).json();
  const { task } = await (await request("/tasks", "POST", { projectId: project.id, title: "在途", description: "正文", templateId: created.template.id })).json();
  bindTaskSnapshot(desk.store, task.id, created.template.id);
  return { desk, request, template: created.template, taskId: task.id as string, projectId: project.id as string };
}

describe("workflow patch", () => {
  it("updates, inserts, removes, reorders, and changes policy without resetting the send-back count", () => {
    return fixture().then(async (f) => {
      const stages = f.desk.store.workflow.listTaskStages(f.taskId);
      f.desk.store.tasks.updateTask(f.taskId, { auto_reject_count: 2, updated_at: "count" });
      f.desk.store.workflow.updateTaskStage(stages[0]!.id, { status: "delivered", updated_at: "done" });
      f.desk.store.tasks.updateTask(f.taskId, { workflow_state: "waiting_human", current_stage_id: stages[0]!.id, updated_at: "pause" });
      const inserted = "tstg_patch_inserted";
      const result = applyWorkflowPatch(f.desk.store, f.taskId, [
        { op: "update_stage", stageId: stages[2]!.id, fields: { prompt_template: "新提示", name: "后续改" } },
        { op: "remove_stage", stageId: stages[1]!.id },
        { op: "insert_stage", at: 2, id: inserted, stage: { name: "插入", kind: "human_only", prompt_template: "插" } },
        { op: "reorder_stages", stageIds: [inserted, stages[2]!.id] },
        { op: "update_policy", max_rejects: 5 },
      ], { kind: "human", name: "测试" });
      expect(result.stages.map((stage) => [stage.id, stage.name, stage.position])).toEqual([
        [stages[0]!.id, "已交付", 0],
        [inserted, "插入", 1],
        [stages[2]!.id, "后续改", 2],
      ]);
      expect(result.stages[2]?.prompt_template).toBe("新提示");
      expect(f.desk.store.workflow.getTaskStage(stages[1]!.id)?.archived_at).toBeTruthy();
      expect(result.task.auto_reject_count).toBe(2);
      expect(result.task.max_rejects).toBe(5);
      expect(result.task.current_run_id).toBeNull();
    });
  });

  it("rejects delivered edits, current deletion, kind changes, closure, completion, and an empty snapshot without writing", async () => {
    const f = await fixture();
    const stages = f.desk.store.workflow.listTaskStages(f.taskId);
    stages.slice(0, 1).forEach((stage) => f.desk.store.workflow.updateTaskStage(stage.id, { status: "delivered", updated_at: "done" }));
    f.desk.store.tasks.updateTask(f.taskId, { workflow_state: "waiting_human", current_stage_id: stages[0]!.id, updated_at: "pause" });
    const before = f.desk.store.workflow.listTaskStages(f.taskId).map((stage) => stage.prompt_template);
    applyWorkflowPatch(f.desk.store, f.taskId, [{ op: "update_stage", stageId: stages[0]!.id, fields: { prompt_template: "暂停可改" } }], { kind: "human", name: "测试" });
    expect(f.desk.store.workflow.getTaskStage(stages[0]!.id)?.prompt_template).toBe("暂停可改");
    before[0] = "暂停可改";
    f.desk.store.tasks.updateTask(f.taskId, { workflow_state: "running", current_stage_id: stages[1]!.id, updated_at: "past" });
    expect(() => applyWorkflowPatch(f.desk.store, f.taskId, [{ op: "update_stage", stageId: stages[0]!.id, fields: { prompt_template: "不许" } }], { kind: "human", name: "测试" })).toThrow(/已交付/);
    f.desk.store.tasks.updateTask(f.taskId, { workflow_state: "running", current_stage_id: stages[1]!.id, updated_at: "run" });
    f.desk.store.workflow.updateTaskStage(stages[1]!.id, { status: "active", updated_at: "run" });
    expect(() => applyWorkflowPatch(f.desk.store, f.taskId, [{ op: "remove_stage", stageId: stages[1]!.id }], { kind: "human", name: "测试" })).toThrow(/当前阶段/);
    expect(() => applyWorkflowPatch(f.desk.store, f.taskId, [{ op: "update_stage", stageId: stages[1]!.id, fields: { kind: "agent" } as never }], { kind: "human", name: "测试" })).toThrow(/类型/);
    expect(f.desk.store.workflow.listTaskStages(f.taskId).map((stage) => stage.prompt_template)).toEqual(before);
    f.desk.store.tasks.updateTask(f.taskId, { status: "closed", workflow_state: "closed", closed_at: "now", updated_at: "closed" });
    expect(() => applyWorkflowPatch(f.desk.store, f.taskId, [{ op: "update_policy", max_rejects: 4 }], { kind: "human", name: "测试" })).toThrow(/关闭/);
  });

  it("keeps a pending stage after a delivered pause and refuses to remove an unlock stage", async () => {
    const f = await fixture();
    const stages = f.desk.store.workflow.listTaskStages(f.taskId);
    f.desk.store.workflow.updateTaskStage(stages[0]!.id, { status: "delivered", updated_at: "done" });
    f.desk.store.tasks.updateTask(f.taskId, { workflow_state: "waiting_human", current_stage_id: stages[0]!.id, updated_at: "pause" });
    expect(() => applyWorkflowPatch(f.desk.store, f.taskId, [
      { op: "remove_stage", stageId: stages[1]!.id },
      { op: "remove_stage", stageId: stages[2]!.id },
    ], { kind: "human", name: "测试" })).toThrow(/未开始/);
    expect(f.desk.store.workflow.listTaskStages(f.taskId)).toHaveLength(3);
    const { task: peer } = await (await f.request("/tasks", "POST", { projectId: f.projectId, title: "下游", description: "等" })).json();
    expect((await f.request(`/tasks/${f.taskId}/links`, "POST", { targetTaskId: peer.id, relation: "blocks", unlockStageId: stages[2]!.id })).status).toBe(201);
    expect(() => applyWorkflowPatch(f.desk.store, f.taskId, [{ op: "remove_stage", stageId: stages[2]!.id }], { kind: "human", name: "测试" })).toThrow(/解锁/);
    expect(f.desk.store.workflow.getActiveTaskStage(stages[2]!.id)?.name).toBe("后续");
  });

  it("migrates current and future patches while keeping a rewritten delivered prefix", async () => {
    const f = await fixture();
    const stages = f.desk.store.workflow.listTaskStages(f.taskId);
    f.desk.store.workflow.updateTaskStage(stages[0]!.id, { status: "delivered", updated_at: "done" });
    f.desk.store.workflow.updateTaskStage(stages[1]!.id, { status: "active", updated_at: "run" });
    f.desk.store.tasks.updateTask(f.taskId, { workflow_state: "running", current_stage_id: stages[1]!.id, current_run_id: null, updated_at: "run" });
    const [, current, later] = f.template.stages;
    const { id: _laterId, ...laterRest } = later!;
    const templateStages = [
      { ...current!, name: "当前新", promptTemplate: "当前提示", autoAdvance: false },
      { ...laterRest, name: "新增", promptTemplate: "新阶段" },
    ].map((stage, position) => ({ ...stage, position }));
    expect((await f.request(`/templates/${f.template.id}`, "PATCH", { stages: templateStages, maxRejects: 4 })).status).toBe(200);
    const denied = await f.request(`/tasks/${f.taskId}/template-migration/preview`, "POST", { scope: "full" });
    expect(denied.status).toBe(400);
    const preview = await (await f.request(`/tasks/${f.taskId}/template-migration/preview`, "POST", {})).json() as TaskTemplateMigrationPreview;
    expect(preview.canMigrate).toBe(true);
    expect(preview.planToken).toMatch(/^wp1_/);
    expect(preview.policyDiff.maxRejects).toEqual({ before: 3, after: 4 });
    expect(preview.policyDiff.autoRejectCount).toEqual({ before: 0, after: 0 });
    const confirmed = await f.request(`/tasks/${f.taskId}/template-migration`, "POST", { planToken: preview.planToken });
    expect(confirmed.status).toBe(200);
    const after = f.desk.store.workflow.listTaskStages(f.taskId);
    expect(after.map((stage) => stage.name)).toEqual(["已交付", "当前新", "新增"]);
    expect(after[0]).toMatchObject({ id: stages[0]!.id, status: "delivered", prompt_template: "提示-已交付" });
    expect(after[1]).toMatchObject({ id: stages[1]!.id, prompt_template: "当前提示", auto_advance: 0 });
    expect(f.desk.store.tasks.getTask(f.taskId)).toMatchObject({ max_rejects: 4, auto_reject_count: 0, current_stage_id: stages[1]!.id });
    const stale = await f.request(`/tasks/${f.taskId}/template-migration`, "POST", { planToken: preview.planToken });
    expect(stale.status).toBe(409);
    expect(f.desk.store.workflow.listTaskStages(f.taskId).map((stage) => stage.name)).toEqual(["已交付", "当前新", "新增"]);
  });

  it("reorders future stages and inserts one between them without touching the delivered stage", async () => {
    const f = await fixture(["已交付", "当前", "后甲", "后乙"]);
    const stages = f.desk.store.workflow.listTaskStages(f.taskId);
    f.desk.store.workflow.updateTaskStage(stages[0]!.id, { status: "delivered", updated_at: "done" });
    f.desk.store.workflow.updateTaskStage(stages[1]!.id, { status: "active", updated_at: "run" });
    f.desk.store.tasks.updateTask(f.taskId, { workflow_state: "running", current_stage_id: stages[1]!.id, updated_at: "run" });
    const [delivered, current, first, second] = f.template.stages;
    const { id: _stageId, ...withoutId } = second!;
    const inserted = { ...withoutId, name: "插入", promptTemplate: "中" };
    expect((await f.request(`/templates/${f.template.id}`, "PATCH", {
      stages: [delivered, current, second, inserted, first].map((stage, position) => ({ ...stage, position })),
    })).status).toBe(200);
    const preview = await (await f.request(`/tasks/${f.taskId}/template-migration/preview`, "POST", {})).json() as TaskTemplateMigrationPreview;
    expect(preview.canMigrate, JSON.stringify(preview.blockingReasons.concat(preview.skippedItems))).toBe(true);
    expect((await f.request(`/tasks/${f.taskId}/template-migration`, "POST", { planToken: preview.planToken })).status).toBe(200);
    expect(f.desk.store.workflow.listTaskStages(f.taskId).map((stage) => stage.name)).toEqual(["已交付", "当前", "后乙", "插入", "后甲"]);
    expect(f.desk.store.workflow.listTaskStages(f.taskId)[0]?.id).toBe(stages[0]!.id);
    expect(f.desk.store.workflow.listTaskStages(f.taskId)[1]?.id).toBe(stages[1]!.id);
    expect(f.desk.store.tasks.getTask(f.taskId)?.current_stage_id).toBe(stages[1]!.id);
  });

  it("reshapes an unstarted snapshot in place and keeps matched stage ids", async () => {
    const f = await fixture(["甲", "乙"]);
    const stages = f.desk.store.workflow.listTaskStages(f.taskId);
    const [first, second] = f.template.stages;
    const { id: _id, ...fresh } = second!;
    expect((await f.request(`/templates/${f.template.id}`, "PATCH", {
      stages: [{ ...second, promptTemplate: "乙新" }, { ...fresh, name: "丙" }, { ...first, name: "甲改" }].map((stage, position) => ({ ...stage, position })),
    })).status).toBe(200);
    const preview = await (await f.request(`/tasks/${f.taskId}/template-migration/preview`, "POST", {})).json() as TaskTemplateMigrationPreview;
    expect(preview.canMigrate, JSON.stringify({ blocking: preview.blockingReasons, skipped: preview.skippedItems })).toBe(true);
    expect((await f.request(`/tasks/${f.taskId}/template-migration`, "POST", { planToken: preview.planToken })).status).toBe(200);
    const after = f.desk.store.workflow.listTaskStages(f.taskId);
    expect(after.map((stage) => [stage.name, stage.prompt_template])).toEqual([["乙", "乙新"], ["丙", "提示-乙"], ["甲改", "提示-甲"]]);
    expect(after[0]?.id).toBe(stages[1]!.id);
    expect(after[2]?.id).toBe(stages[0]!.id);
    expect(f.desk.store.tasks.getTask(f.taskId)?.workflow_state).toBe("idle");
  });
});
