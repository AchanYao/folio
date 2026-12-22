import { afterEach, describe, expect, it } from "vitest";
import { FOLIO_LANGUAGE_HEADER } from "../shared/dto/common.js";
import type { TemplateTaskMigrationPlan, TemplateTaskMigrationReport, WorkflowStageDto, WorkflowTemplateDto } from "../shared/dto/workflow.js";
import type { OpenedFolio } from "../server/open.js";
import { FakeSession, authed, bindRunToken, bindTaskSnapshot, boot, cleanup, login, withStoredRpcVersion, withStoredVersion } from "./helpers.js";

type Auth = { cookie: string; csrf: string };
type Desk = OpenedFolio & { root: string; passphrase: string; session: FakeSession; auth: Auth };
type Plan = TemplateTaskMigrationPlan;
type Report = TemplateTaskMigrationReport;

const opened: Desk[] = [];

afterEach(async () => {
  while (opened.length) {
    const desk = opened.pop();
    if (!desk) break;
    await desk.close();
    await cleanup(desk.root);
  }
});

describe("template batch migration", () => {
  it("classifies one template's tasks and migrates only the safe ones", async () => {
    const fixture = await build();
    const before = captures(fixture);
    const remote = remoteCount(fixture.desk);
    const plan = await preview(fixture.desk, fixture.template.id);
    expect(captures(fixture)).toEqual(before);
    expect(plan.results.map((item) => item.title)).toEqual([
      "unstarted", "paused", "running-prompt", "running-policy", "ambiguous", "queued", "current",
    ]);
    expect(summarize(plan)).toEqual([
      ["unstarted", "migrated", null],
      ["paused", "migrated", null],
      ["running-prompt", "migrated", null],
      ["running-policy", "migrated", null],
      ["ambiguous", "migrated", "migration_unaligned"],
      ["queued", "migrated", null],
      ["current", "up_to_date", "migration_no_changes"],
    ]);
    expect(plan.results.filter((item) => item.outcome === "migrated").every((item) => item.planToken)).toBe(true);
    expect(plan.results.filter((item) => item.outcome !== "migrated").every((item) => item.planToken === null && !Object.hasOwn(item, "scope"))).toBe(true);
    expect(plan.results.find((item) => item.title === "running-prompt")).toMatchObject({ skippedItems: [], patchSummary: { updatedStages: [{ name: "开发", fields: ["prompt_template"] }] } });
    expectCounts(plan.counts);

    const report = await apply(fixture.desk, fixture.template.id, entriesOf(plan));
    expect(summarize(report)).toEqual(summarize(plan).filter((row) => row[1] === "migrated"));
    expectCounts(report.counts);
    expect(remoteCount(fixture.desk)).toEqual(remote);
    expect(fixture.desk.store.runs.listStageRuns(fixture.tasks["running-prompt"]!).map((run) => run.status)).toEqual(before["running-prompt"]!.runStatuses);
    expect(fixture.desk.store.runs.listStageRuns(fixture.tasks["running-policy"]!).map((run) => run.status)).toEqual(before["running-policy"]!.runStatuses);

    expect(view(fixture, "unstarted")).toMatchObject({ prompt: "NEW", maxRejects: 9, workflow: "idle", migrated: 1 });
    expect(view(fixture, "paused")).toMatchObject({ prompt: "NEW", maxRejects: 9, workflow: "waiting_human", statuses: ["delivered", "pending"], migrated: 1 });
    expect(view(fixture, "running-prompt")).toMatchObject({ prompt: "NEW", maxRejects: 9, workflow: before["running-prompt"]!.workflow, migrated: 1 });
    expect(view(fixture, "running-policy")).toMatchObject({ prompt: "NEW", maxRejects: 9, workflow: before["running-policy"]!.workflow, migrated: 1 });
    expect(view(fixture, "ambiguous")).toEqual({ ...before.ambiguous, maxRejects: 9, migrated: 1 });
    expect(view(fixture, "queued")).toMatchObject({ prompt: "NEW", maxRejects: 9, workflow: "waiting_dependencies", migrated: 1 });
    expect(view(fixture, "current")).toEqual(before.current);
    expect(view(fixture, "closed")).toEqual(before.closed);
    expect(view(fixture, "completed")).toEqual(before.completed);
    expect(view(fixture, "unbound")).toEqual(before.unbound);
    expect(fixture.desk.store.workflow.listTaskStages(fixture.tasks.unbound!)).toEqual([]);
    for (const title of ["unstarted", "paused", "running-prompt", "queued"] as const) {
      expect(fixture.desk.store.collaboration.listActivity(fixture.tasks[title]!).some((row) => row.kind === "workflow_migrated" && row.actor_type === "human" && row.actor_name === "User")).toBe(true);
    }
    expect(report.results.find((item) => item.title === "ambiguous")).toMatchObject({ outcome: "migrated" });
    expect(report.results.find((item) => item.title === "ambiguous")?.skippedItems.map((reason) => reason.code)).toContain("migration_ambiguous_mapping");
  });

  it("treats a rename of a running current task as up to date, not skipped", async () => {
    const fixture = await build({ renameOnly: true });
    const before = captures(fixture);
    const plan = await preview(fixture.desk, fixture.template.id);
    expect(summarize(plan)).toEqual([
      ["unstarted", "up_to_date", "migration_no_changes"],
      ["running-prompt", "up_to_date", "migration_no_changes"],
    ]);
    expect(plan.counts).toMatchObject({ candidates: 2, migrated: 0, upToDate: 2, skipped: 0 });
    expect(captures(fixture)).toEqual(before);
  });

  it("keeps a stale task skipped without rolling back the tasks that migrated", async () => {
    const fixture = await build();
    const plan = await preview(fixture.desk, fixture.template.id);
    const entries = entriesOf(plan).map((entry) => entry.taskId === fixture.tasks.unstarted ? { ...entry, planToken: "stale-token" } : entry);
    const report = await apply(fixture.desk, fixture.template.id, entries);
    expect(report.results.find((item) => item.taskId === fixture.tasks.unstarted)).toMatchObject({
      outcome: "skipped", reasons: [{ code: "migration_stale_plan" }],
    });
    expect(view(fixture, "unstarted").prompt).toBe("OLD");
    expect(view(fixture, "paused").prompt).toBe("NEW");
    expect(view(fixture, "paused").maxRejects).toBe(9);
    expect(view(fixture, "queued")).toMatchObject({ prompt: "NEW", workflow: "waiting_dependencies" });
    expect(fixture.desk.store.templates.getWorkflowTemplate(fixture.template.id)?.max_rejects).toBe(9);
  });

  it("rejects a bad batch and leaves every snapshot untouched", async () => {
    const fixture = await build();
    const before = captures(fixture);
    const plan = await preview(fixture.desk, fixture.template.id);
    const [first, ...rest] = entriesOf(plan);
    for (const body of [{ entries: [] }, { entries: [first, first] }, { entries: [{ ...first, scope: "other" }] }, {}]) {
      expect(await errorCode(await humanJson(fixture.desk, "POST", `/api/templates/${fixture.template.id}/task-migration`, body))).toBe("bad_field");
    }
    expect(await errorCode(await humanJson(fixture.desk, "POST", "/api/templates/tpl_missing/task-migration/preview", {}))).toBe("not_found");
    expect(await errorCode(await humanJson(fixture.desk, "POST", "/api/templates/tpl_missing/task-migration", { entries: [first] }))).toBe("not_found");
    const foreign = await otherTemplateTask(fixture.desk);
    const mixed = await apply(fixture.desk, fixture.template.id, [{ taskId: foreign, planToken: first!.planToken }, ...rest]);
    expect(mixed.results[0]).toMatchObject({ taskId: foreign, outcome: "skipped", reasons: [{ code: "migration_stale_plan" }] });
    expect(fixture.desk.store.workflow.listTaskStages(foreign).map((stage) => stage.prompt_template)).not.toContain("NEW");
    expect(view(fixture, "paused").maxRejects).toBe(9);
    expect(view(fixture, "unstarted")).toEqual(before.unstarted);
  });

  it("requires a human session for preview and apply, and preview writes nothing", async () => {
    const fixture = await build();
    const before = captures(fixture);
    const path = `/api/templates/${fixture.template.id}/task-migration/preview`;
    const cookieOnly = await fixture.desk.app.request(`http://localhost${path}`, {
      method: "POST", headers: { cookie: fixture.desk.auth.cookie, origin: "http://localhost", "content-type": "application/json" }, body: "{}",
    });
    const crossOrigin = await fixture.desk.app.request(`http://localhost${path}`, {
      method: "POST",
      headers: { cookie: fixture.desk.auth.cookie, origin: "http://example.test", "x-desk-csrf": fixture.desk.auth.csrf, "content-type": "application/json" },
      body: "{}",
    });
    expect(cookieOnly.status).toBeGreaterThanOrEqual(400);
    expect(crossOrigin.status).toBeGreaterThanOrEqual(400);
    const english = await humanJson(fixture.desk, "POST", path, {}, { [FOLIO_LANGUAGE_HEADER]: "en" });
    const body = await responseJson<{ migration: Plan }>(english);
    const blocked = body.migration.results.find((item) => item.title === "ambiguous");
    expect(blocked?.reasons[0]?.messageByLanguage?.en).toBe(blocked?.reasons[0]?.message);
    expect(blocked?.reasons[0]?.message).toMatch(/match/i);
    expect(captures(fixture)).toEqual(before);
  });

  it("leaves task snapshots alone on human and admin REST template saves", async () => {
    const fixture = await build({ stopBeforePublish: true });
    const admin = await issueToken(fixture.desk, "管家");
    const stages = publishedStages(fixture.template);
    const humanSave = await humanJson(fixture.desk, "PATCH", `/api/templates/${fixture.template.id}`, { stages, maxRejects: 9 });
    expect(humanSave.status).toBe(200);
    const humanBody = await responseJson<Record<string, unknown>>(humanSave);
    expect(humanBody).not.toHaveProperty("migration");
    expect(Object.keys(humanBody).sort()).toEqual(["promptCheck", "template"]);
    expect(view(fixture, "unstarted").prompt).toBe("OLD");
    const adminSave = await agentJson(fixture.desk, admin, "PATCH", `/api/agent/v1/templates/${fixture.template.id}`, { name: "只改模板" });
    expect(adminSave.status).toBe(200);
    expect(await responseJson<Record<string, unknown>>(adminSave)).not.toHaveProperty("migration");
    expect(view(fixture, "unstarted").prompt).toBe("OLD");
    expect(fixture.desk.store.templates.getWorkflowTemplate(fixture.template.id)?.name).toBe("只改模板");
  });

  it("migrates from MCP by default and refuses a non-boolean or a stage token", async () => {
    const migrated = await build();
    const admin = await issueToken(migrated.desk, "管家");
    const listed = await rpc(migrated.desk, admin, "tools/list", {});
    const schema = listed.body.result?.tools?.find((tool) => tool.name === "update_template");
    expect(schema?.inputSchema.properties?.migrateTasks).toMatchObject({ type: "boolean" });
    expect(schema?.inputSchema.properties?.migrateTasks?.description).toMatch(/Defaults to true/);
    expect(JSON.stringify(schema?.inputSchema)).not.toMatch(/anyOf|oneOf/);
    expect(schema?.description).toMatch(/pass false to update only the template/);
    expect(schema?.inputSchema.properties?.maxRejects?.description).toMatch(/migrateTasks is false, applies only to new tasks/);
    const kept = await build();
    const keptAdmin = await issueToken(kept.desk, "只保存");
    const keptBefore = captures(kept);
    const savedOnly = toolJson<Record<string, unknown>>(await callUpdate(kept.desk, keptAdmin, { id: kept.template.id, name: "不迁移", migrateTasks: false }));
    expect(savedOnly).not.toHaveProperty("migration");
    expect(savedOnly.template).toMatchObject({ name: "不迁移" });
    expect(captures(kept)).toEqual(keptBefore);

    const omitted = toolJson<{ template: { name: string }; migration: Report }>(await callUpdate(migrated.desk, admin, {
      id: migrated.template.id, name: "默认迁移",
    }));
    expect(omitted.template.name).toBe("默认迁移");
    expect(summarize(omitted.migration).find((row) => row[0] === "unstarted")).toEqual(["unstarted", "migrated", null]);
    expectCounts(omitted.migration.counts);
    expect(view(migrated, "unstarted")).toMatchObject({ prompt: "NEW", maxRejects: 9 });
    expect(migrated.desk.store.collaboration.listActivity(migrated.tasks.unstarted!).some((row) => row.kind === "workflow_migrated" && row.actor_name === "管家")).toBe(true);

    const explicit = await build();
    const explicitAdmin = await issueToken(explicit.desk, "显式");
    const turnedOn = toolJson<{ migration: Report }>(await callUpdate(explicit.desk, explicitAdmin, {
      templateId: explicit.template.id, migrateTasks: true, description: "显式迁移",
    }));
    expect(turnedOn.migration.results.find((item) => item.title === "running-prompt")).toMatchObject({ outcome: "migrated", skippedItems: [] });
    expect(view(explicit, "running-policy").prompt).toBe("NEW");
    expect(view(explicit, "running-policy").maxRejects).toBe(9);

    for (const migrateTasks of ["false", null]) {
      const rejected = await build();
      const token = await issueToken(rejected.desk, "拒绝");
      const before = { template: rejected.desk.store.templates.getWorkflowTemplate(rejected.template.id), tasks: captures(rejected) };
      const result = await callUpdate(rejected.desk, token, { id: rejected.template.id, name: "不应写入", migrateTasks });
      expect(toolStatus(result)).toBe(400);
      expect(toolJson<{ code: string }>(result).code).toBe("bad_field");
      expect(rejected.desk.store.templates.getWorkflowTemplate(rejected.template.id)).toEqual(before.template);
      expect(captures(rejected)).toEqual(before.tasks);
    }

    const invalid = await build({ stopBeforePublish: true });
    const invalidAdmin = await issueToken(invalid.desk, "坏字段");
    const beforeInvalid = invalid.desk.store.templates.getWorkflowTemplate(invalid.template.id);
    const badName = await callUpdate(invalid.desk, invalidAdmin, { id: invalid.template.id, name: "", migrateTasks: true });
    expect(toolStatus(badName)).toBe(400);
    expect(invalid.desk.store.templates.getWorkflowTemplate(invalid.template.id)).toEqual(beforeInvalid);
    expect(view(invalid, "unstarted").prompt).toBe("OLD");

    const stageToken = bindRunToken(migrated.desk.store, migrated.desk.store.tasks.getTask(migrated.tasks["running-prompt"]!)!.current_run_id!);
    const stageList = await rpc(migrated.desk, stageToken, "tools/list", {});
    expect(stageList.body.result?.tools?.map((tool) => tool.name)).not.toContain("update_template");
    const denied = await callUpdate(migrated.desk, stageToken, { id: migrated.template.id, name: "阶段不能改" });
    expect(toolStatus(denied)).toBe(403);
    expect(migrated.desk.store.templates.getWorkflowTemplate(migrated.template.id)?.name).toBe("默认迁移");
  });

  it("matches MCP default migration with the web preview plus one-click apply", async () => {
    const mcpDesk = await build();
    const webDesk = await build();
    const admin = await issueToken(mcpDesk.desk, "对照");
    const mcpReport = toolJson<{ migration: Report }>(await callUpdate(mcpDesk.desk, admin, {
      id: mcpDesk.template.id,
      stages: publishedStages(mcpDesk.template),
      maxRejects: 9,
    })).migration;
    const plan = await preview(webDesk.desk, webDesk.template.id);
    const webReport = await apply(webDesk.desk, webDesk.template.id, entriesOf(plan));
    const webByTitle = new Map(webReport.results.map((item) => [item.title, item]));
    for (const planned of plan.results) {
      const mcpItem = mcpReport.results.find((item) => item.title === planned.title);
      const webItem = planned.outcome === "migrated" ? webByTitle.get(planned.title) : planned;
      expect(mcpItem?.outcome).toBe(planned.outcome);
      expect(mcpItem?.reasons[0]?.code ?? null).toBe(planned.reasons[0]?.code ?? null);
      expect({ outcome: webItem?.outcome, code: webItem?.reasons[0]?.code ?? null }).toEqual({
        outcome: mcpItem?.outcome, code: mcpItem?.reasons[0]?.code ?? null,
      });
      expect(view(webDesk, planned.title as TaskName)).toEqual(view(mcpDesk, planned.title as TaskName));
    }
    expect(mcpReport.results.map((item) => item.title)).toEqual(plan.results.map((item) => item.title));
  });

  it("migrates the blocked task before remapping the upstream unlock stage", async () => {
    const web = await blockedPair();
    const plan = await preview(web.desk, web.template.id);
    expect(plan.results.map((item) => [item.title, item.outcome])).toEqual([
      ["上游", "migrated"],
      ["下游", "migrated"],
    ]);
    const report = await apply(web.desk, web.template.id, entriesOf(plan));
    expect(summarize(report)).toEqual([
      ["上游", "migrated", null],
      ["下游", "migrated", null],
    ]);
    expect(web.desk.store.workflow.listTaskStages(web.upstream)[0]?.prompt_template).toBe("NEW");
    expect(web.desk.store.workflow.listTaskStages(web.downstream)[0]?.prompt_template).toBe("NEW");
    expect(activeUnlock(web.desk, web.upstream)?.task_id).toBe(web.upstream);

    const mcp = await blockedPair();
    const admin = await issueToken(mcp.desk, "解锁");
    const migration = toolJson<{ migration: Report }>(await callUpdate(mcp.desk, admin, {
      id: mcp.template.id,
      stages: mcp.template.stages.map((stage) => stageBody(stage, stage.promptTemplate)),
    })).migration;
    expect(summarize(migration)).toEqual([
      ["上游", "migrated", null],
      ["下游", "migrated", null],
    ]);
    expect(activeUnlock(mcp.desk, mcp.upstream)?.task_id).toBe(mcp.upstream);
    expect(mcp.desk.store.workflow.listTaskStages(mcp.downstream)[0]?.prompt_template).toBe("NEW");
  });

  it("rejects the old token when the unlock link changes outside the batch", async () => {
    const fixture = await blockedPair();
    const plan = await preview(fixture.desk, fixture.template.id);
    const link = fixture.desk.store.tasks.listTaskLinks(fixture.upstream).find((item) => item.relation === "blocks");
    fixture.desk.store.db.prepare("UPDATE task_links SET unlock_stage_id = NULL WHERE id = ?").run(link!.id);
    const report = await apply(fixture.desk, fixture.template.id, entriesOf(plan));
    expect(summarize(report)).toEqual([
      ["上游", "skipped", "migration_stale_plan"],
      ["下游", "migrated", null],
    ]);
    expect(fixture.desk.store.workflow.listTaskStages(fixture.upstream)[0]?.prompt_template).toBe("OLD");
    expect(fixture.desk.store.workflow.listTaskStages(fixture.downstream)[0]?.prompt_template).toBe("NEW");
  });

  it("records a task closed after preview as a stale plan and still closes it on the single-task route", async () => {
    const fixture = await blockedPair();
    const plan = await preview(fixture.desk, fixture.template.id);
    const downstream = plan.results.find((item) => item.title === "下游")!;
    const now = "2026-12-06T03:00:00.000Z";
    fixture.desk.store.tasks.updateTask(fixture.downstream, {
      status: "closed", workflow_state: "closed", closed_at: now, closed_by: "测试", close_reason: "不再需要", updated_at: now,
    });
    const report = await apply(fixture.desk, fixture.template.id, entriesOf(plan));
    expect(report.results.find((item) => item.taskId === fixture.downstream)).toMatchObject({
      outcome: "skipped", reasons: [{ code: "migration_stale_plan" }],
    });
    expect(report.results.find((item) => item.taskId === fixture.upstream)).toMatchObject({ outcome: "migrated" });
    expect(fixture.desk.store.workflow.listTaskStages(fixture.downstream)[0]?.prompt_template).toBe("OLD");
    expect(fixture.desk.store.workflow.listTaskStages(fixture.upstream)[0]?.prompt_template).toBe("NEW");
    const single = await humanJson(fixture.desk, "POST", `/api/tasks/${fixture.downstream}/template-migration`, {
      planToken: downstream.planToken,
    });
    expect(single.status).toBe(409);
    expect(await errorCode(single)).toBe("migration_task_closed");
    expect(fixture.desk.store.workflow.listTaskStages(fixture.downstream)[0]?.prompt_template).toBe("OLD");
  });

  it("skips a task with only a conflicting change instead of calling it current", async () => {
    const desk = await bootDesk();
    const project = await projectId(desk, "冲突项目");
    const created = await responseJson<{ template: WorkflowTemplateDto }>(await humanJson(desk, "POST", "/api/templates", {
      name: "冲突模板", maxRejects: 3,
      stages: [
        { name: "当前", kind: "human_only", position: 0, promptTemplate: "当前提示", autoAdvance: true },
        { name: "后续", kind: "human_only", position: 1, promptTemplate: "后续提示", autoAdvance: false },
      ],
    }));
    const templateId = created.template.id;
    const task = await responseJson<{ task: { id: string } }>(await humanJson(desk, "POST", "/api/tasks", {
      projectId: project, title: "删当前", description: "正文", templateId,
    }));
    bindTaskSnapshot(desk.store, task.task.id, templateId);
    const stages = desk.store.workflow.listTaskStages(task.task.id);
    desk.store.workflow.updateTaskStage(stages[0]!.id, { status: "active", updated_at: "run" });
    desk.store.tasks.updateTask(task.task.id, { workflow_state: "running", current_stage_id: stages[0]!.id, updated_at: "run" });
    const kept = created.template.stages[1]!;
    expect((await humanJson(desk, "PATCH", `/api/templates/${templateId}`, { stages: [{ ...kept, position: 0 }] })).status).toBe(200);
    const removed = await preview(desk, templateId);
    expect(removed.counts).toMatchObject({ candidates: 1, migrated: 0, partial: 0, upToDate: 0, skipped: 1 });
    expect(removed.results[0]).toMatchObject({ outcome: "skipped", title: "删当前" });
    expect(removed.results[0]?.reasons.map((reason) => reason.code)).toContain("migration_current_stage_removed");
    const before = desk.store.workflow.listTaskStages(task.task.id).map((stage) => [stage.id, stage.name, stage.prompt_template]);
    const denied = await humanJson(desk, "POST", `/api/tasks/${task.task.id}/template-migration`, { planToken: `wp1_${"ab".repeat(32)}` });
    expect(denied.status).toBe(409);
    expect(desk.store.workflow.listTaskStages(task.task.id).map((stage) => [stage.id, stage.name, stage.prompt_template])).toEqual(before);

    const pausedTemplate = await responseJson<{ template: WorkflowTemplateDto }>(await humanJson(desk, "POST", "/api/templates", {
      name: "暂停模板",
      stages: [
        { name: "已交付", kind: "human_only", position: 0, promptTemplate: "停", autoAdvance: false },
        { name: "未开始", kind: "human_only", position: 1, promptTemplate: "后", autoAdvance: true },
      ],
    }));
    const pausedTask = await responseJson<{ task: { id: string } }>(await humanJson(desk, "POST", "/api/tasks", {
      projectId: project, title: "删光后续", description: "正文", templateId: pausedTemplate.template.id,
    }));
    bindTaskSnapshot(desk.store, pausedTask.task.id, pausedTemplate.template.id);
    const pausedStages = desk.store.workflow.listTaskStages(pausedTask.task.id);
    desk.store.workflow.updateTaskStage(pausedStages[0]!.id, { status: "delivered", updated_at: "done" });
    desk.store.tasks.updateTask(pausedTask.task.id, { workflow_state: "waiting_human", current_stage_id: pausedStages[0]!.id, updated_at: "pause" });
    expect((await humanJson(desk, "PATCH", `/api/templates/${pausedTemplate.template.id}`, {
      stages: [{ ...pausedTemplate.template.stages[0]!, position: 0 }],
    })).status).toBe(200);
    const emptied = await preview(desk, pausedTemplate.template.id);
    expect(emptied.counts).toMatchObject({ candidates: 1, migrated: 0, partial: 0, upToDate: 0, skipped: 1 });
    expect(emptied.results[0]?.reasons.map((reason) => reason.code)).toContain("migration_no_remaining_stage");
    expect(desk.store.workflow.listTaskStages(pausedTask.task.id)).toHaveLength(2);

    const bare = await responseJson<{ template: WorkflowTemplateDto }>(await humanJson(desk, "POST", "/api/templates", {
      name: "空模板", stages: [{ name: "仅有", kind: "human_only", position: 0, promptTemplate: "有", autoAdvance: true }],
    }));
    const bareTask = await responseJson<{ task: { id: string } }>(await humanJson(desk, "POST", "/api/tasks", {
      projectId: project, title: "模板空了", description: "正文", templateId: bare.template.id,
    }));
    bindTaskSnapshot(desk.store, bareTask.task.id, bare.template.id);
    desk.store.db.prepare("UPDATE workflow_stages SET archived_at = ? WHERE template_id = ?").run("gone", bare.template.id);
    const unavailable = await preview(desk, bare.template.id);
    expect(unavailable.counts).toMatchObject({ candidates: 1, migrated: 0, partial: 0, upToDate: 0, skipped: 1 });
    expect(unavailable.results[0]?.reasons.map((reason) => reason.code)).toContain("migration_template_unavailable");

    const same = await responseJson<{ template: WorkflowTemplateDto }>(await humanJson(desk, "POST", "/api/templates", {
      name: "无差异", stages: [{ name: "不变", kind: "human_only", position: 0, promptTemplate: "一样", autoAdvance: true }],
    }));
    const sameTask = await responseJson<{ task: { id: string } }>(await humanJson(desk, "POST", "/api/tasks", {
      projectId: project, title: "已是最新", description: "正文", templateId: same.template.id,
    }));
    bindTaskSnapshot(desk.store, sameTask.task.id, same.template.id);
    const current = await preview(desk, same.template.id);
    expect(current.counts).toMatchObject({ candidates: 1, migrated: 0, partial: 0, upToDate: 1, skipped: 0 });
    expect(current.results[0]).toMatchObject({ outcome: "up_to_date", reasons: [{ code: "migration_no_changes" }] });
  });
});

const TASKS = ["unstarted", "paused", "running-prompt", "running-policy", "ambiguous", "queued", "current", "closed", "completed", "unbound"] as const;
type TaskName = typeof TASKS[number];

function summarize(report: { results: Report["results"] }) {
  return report.results.map((item) => [item.title, item.outcome, item.reasons[0]?.code ?? null]);
}

function expectCounts(counts: Report["counts"]) {
  expect(counts.partial).toBeLessThanOrEqual(counts.migrated);
  expect(counts.candidates).toBe(counts.migrated + counts.upToDate + counts.skipped);
}

function entriesOf(plan: Plan) {
  return plan.results.filter((item) => item.outcome === "migrated" && item.planToken).map((item) => ({
    taskId: item.taskId, planToken: item.planToken,
  }));
}

type Capture = {
  prompt: string | null;
  names: string[];
  maxRejects: number;
  workflow: string;
  status: string;
  statuses: string[];
  runStatuses: string[];
  migrated: number;
};

function view(fixture: Fixture, title: TaskName): Capture {
  const id = fixture.tasks[title]!;
  const task = fixture.desk.store.tasks.getTask(id)!;
  const stages = fixture.desk.store.workflow.listTaskStages(id);
  return {
    prompt: stages.find((stage) => stage.kind === "agent")?.prompt_template ?? stages[0]?.prompt_template ?? null,
    names: stages.map((stage) => stage.name),
    maxRejects: task.max_rejects,
    workflow: task.workflow_state,
    status: task.status,
    statuses: stages.map((stage) => stage.status),
    runStatuses: fixture.desk.store.runs.listStageRuns(id).map((run) => run.status),
    migrated: fixture.desk.store.collaboration.listActivity(id).filter((row) => row.kind === "workflow_migrated").length,
  };
}

function captures(fixture: Fixture): Record<TaskName, Capture> {
  return Object.fromEntries(TASKS.map((title) => [title, view(fixture, title)])) as Record<TaskName, Capture>;
}

function remoteCount(desk: Desk) {
  return { creates: desk.session.creates.length, sends: desk.session.sends.length };
}

type Fixture = {
  desk: Desk;
  template: WorkflowTemplateDto;
  tasks: Record<TaskName, string>;
};

async function build(options?: { renameOnly?: boolean; stopBeforePublish?: boolean }): Promise<Fixture> {
  const session = new FakeSession();
  session.holdWaits = true;
  const desk = await bootDesk(session);
  const connection = await responseJson<{ connection: { id: string } }>(await humanJson(desk, "POST", "/api/connections", { name: "Fake Paseo", url: "ws://127.0.0.1:6767/ws" }));
  expect((await humanJson(desk, "POST", `/api/connections/${connection.connection.id}/watch`, {})).status).toBe(200);
  const project = await projectId(desk, "批量项目", connection.connection.id);
  const other = await projectId(desk, "另一个项目", connection.connection.id);
  const created = await responseJson<{ template: WorkflowTemplateDto }>(await humanJson(desk, "POST", "/api/templates", {
    name: "批量模板", catalogConnectionId: connection.connection.id, maxRejects: 3,
    stages: [
      { name: "开发", kind: "agent", position: 0, promptTemplate: "OLD", autoAdvance: false, connectionId: connection.connection.id, cwd: "/repo", provider: "codex/gpt-6.1-sol" },
      { name: "验收", kind: "human_only", position: 1, promptTemplate: "", autoAdvance: false },
    ],
  }));
  const template = created.template;
  const tasks = {} as Record<TaskName, string>;
  async function add(title: TaskName, projectKey = project, bind = true) {
    const response = await humanJson(desk, "POST", "/api/tasks", { projectId: projectKey, title, templateId: template.id });
    expect(response.status).toBe(201);
    const id = (await responseJson<{ task: { id: string } }>(response)).task.id;
    if (bind) bindTaskSnapshot(desk.store, id, template.id);
    tasks[title] = id;
    return id;
  }
  if (options?.renameOnly) {
    await add("unstarted");
    await add("running-prompt");
    expect((await humanJson(desk, "POST", `/api/tasks/${tasks["running-prompt"]}/start`, {})).status).toBe(200);
    for (const title of TASKS) if (!tasks[title]) tasks[title] = tasks.unstarted!;
    expect((await humanJson(desk, "PATCH", `/api/templates/${template.id}`, { name: "只改名字" })).status).toBe(200);
    stamp(desk, [tasks.unstarted!, tasks["running-prompt"]!]);
    return { desk, template: { ...template, name: "只改名字" }, tasks };
  }
  for (const title of ["unstarted", "paused", "running-prompt", "running-policy", "ambiguous", "closed", "completed"] as const) await add(title);
  await add("queued", other);
  const now = "2026-12-06T00:00:00.000Z";
  const pausedStage = desk.store.workflow.listTaskStages(tasks.paused!)[0]!;
  desk.store.workflow.updateTaskStage(pausedStage.id, { status: "delivered", updated_at: now });
  desk.store.tasks.updateTask(tasks.paused!, { workflow_state: "waiting_human", current_stage_id: pausedStage.id, updated_at: now });
  const policyStage = desk.store.workflow.listTaskStages(tasks["running-policy"]!).find((stage) => stage.kind === "agent")!;
  desk.store.db.prepare("UPDATE task_stages SET prompt_template = ? WHERE id = ?").run("NEW", policyStage.id);
  for (const stage of desk.store.workflow.listTaskStages(tasks.ambiguous!)) {
    desk.store.db.prepare("UPDATE task_stages SET source_stage_id = NULL, name = ?, kind = 'agent' WHERE id = ?").run("开发", stage.id);
  }
  const ambiguousStage = desk.store.workflow.listTaskStages(tasks.ambiguous!)[0]!;
  desk.store.workflow.updateTaskStage(ambiguousStage.id, { status: "delivered", updated_at: now });
  desk.store.tasks.updateTask(tasks.ambiguous!, { workflow_state: "waiting_human", current_stage_id: ambiguousStage.id, updated_at: now });
  desk.store.tasks.updateTask(tasks.closed!, { status: "closed", workflow_state: "closed", closed_at: now, closed_by: "测试", close_reason: "不再需要", updated_at: now });
  desk.store.tasks.updateTask(tasks.completed!, { status: "done", workflow_state: "completed", completed_at: now, updated_at: now });
  desk.store.tasks.updateTask(tasks.queued!, { workflow_state: "waiting_dependencies", updated_at: now });
  for (const title of ["running-prompt", "running-policy"] as const) {
    expect((await humanJson(desk, "POST", `/api/tasks/${tasks[title]}/start`, {})).status).toBe(200);
  }
  if (!options?.stopBeforePublish) {
    const saved = await responseJson<{ template: WorkflowTemplateDto }>(await humanJson(desk, "PATCH", `/api/templates/${template.id}`, {
      stages: publishedStages(template), maxRejects: 9,
    }));
    expect(saved.template.stages[0]?.promptTemplate).toBe("NEW");
    Object.assign(template, saved.template);
  }
  await add("current", project, !options?.stopBeforePublish);
  await add("unbound", project, false);
  stamp(desk, ["unstarted", "paused", "running-prompt", "running-policy", "ambiguous", "queued", "current"].map((title) => tasks[title as TaskName]!));
  return { desk, template, tasks };
}

function publishedStages(template: WorkflowTemplateDto) {
  return template.stages.map((stage) => stageBody(stage, stage.position === 0 ? "NEW" : stage.promptTemplate));
}

function stageBody(stage: WorkflowStageDto, promptTemplate: string) {
  return {
    id: stage.id, position: stage.position, name: stage.name, kind: stage.kind, promptTemplate,
    connectionId: stage.connectionId, cwd: stage.cwd, provider: stage.provider, modeId: stage.modeId,
    thinkingOptionId: stage.thinkingOptionId, modelCandidates: stage.modelCandidates, isolateWorkspace: stage.isolateWorkspace,
    autoAdvance: stage.autoAdvance, delaySeconds: stage.delaySeconds, waitUntil: stage.waitUntil,
    waitUntilTime: stage.waitUntilTime, waitTimezone: stage.waitTimezone, defaultRejectPosition: stage.defaultRejectPosition,
    allowAgentEditTask: stage.allowAgentEditTask,
  };
}

function stamp(desk: Desk, ids: string[]) {
  ids.forEach((id, index) => {
    desk.store.db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run(`2026-12-06T00:00:0${index}.000Z`, id);
  });
}

async function blockedPair() {
  const desk = await bootDesk();
  const project = await projectId(desk, "解锁顺序");
  const created = await responseJson<{ template: WorkflowTemplateDto }>(await humanJson(desk, "POST", "/api/templates", {
    name: "解锁",
    stages: [
      { name: "澄清", kind: "human_only", position: 0, promptTemplate: "OLD", autoAdvance: false },
      { name: "验收", kind: "human_only", position: 1, promptTemplate: "", autoAdvance: false },
    ],
  }));
  async function task(title: string) {
    const response = await humanJson(desk, "POST", "/api/tasks", { projectId: project, title, templateId: created.template.id });
    expect(response.status).toBe(201);
    const id = (await responseJson<{ task: { id: string } }>(response)).task.id;
    bindTaskSnapshot(desk.store, id, created.template.id);
    return id;
  }
  const upstream = await task("上游");
  const downstream = await task("下游");
  stamp(desk, [upstream, downstream]);
  const unlock = desk.store.workflow.listTaskStages(upstream)[0]!.id;
  expect((await humanJson(desk, "POST", `/api/tasks/${upstream}/links`, {
    targetTaskId: downstream, relation: "blocks", unlockStageId: unlock,
  })).status).toBe(201);
  const saved = await responseJson<{ template: WorkflowTemplateDto }>(await humanJson(desk, "PATCH", `/api/templates/${created.template.id}`, {
    stages: created.template.stages.map((stage) => stageBody(stage, stage.position === 0 ? "NEW" : stage.promptTemplate)),
  }));
  return { desk, template: saved.template, upstream, downstream };
}

function activeUnlock(desk: Desk, upstreamId: string) {
  const link = desk.store.tasks.listTaskLinks(upstreamId).find((item) => item.relation === "blocks" && item.unlock_stage_id);
  return link?.unlock_stage_id ? desk.store.workflow.getActiveTaskStage(link.unlock_stage_id) : null;
}

async function otherTemplateTask(desk: Desk): Promise<string> {
  const project = await projectId(desk, "旁路项目");
  const template = await responseJson<{ template: WorkflowTemplateDto }>(await humanJson(desk, "POST", "/api/templates", {
    name: "旁路", stages: [{ name: "旁路", kind: "human_only", position: 0, promptTemplate: "KEEP", autoAdvance: false }],
  }));
  const task = await responseJson<{ task: { id: string } }>(await humanJson(desk, "POST", "/api/tasks", { projectId: project, title: "旁路任务", templateId: template.template.id }));
  bindTaskSnapshot(desk.store, task.task.id, template.template.id);
  return task.task.id;
}

async function projectId(desk: Desk, name: string, connectionId?: string): Promise<string> {
  const response = await humanJson(desk, "POST", "/api/projects", { name, defaultConnectionId: connectionId, defaultCwd: "/repo" });
  expect(response.status).toBe(201);
  return (await responseJson<{ project: { id: string } }>(response)).project.id;
}

async function preview(desk: Desk, templateId: string): Promise<Plan> {
  const response = await humanJson(desk, "POST", `/api/templates/${templateId}/task-migration/preview`, {});
  expect(response.status).toBe(200);
  return (await responseJson<{ migration: Plan }>(response)).migration;
}

async function apply(desk: Desk, templateId: string, entries: unknown): Promise<Report> {
  const response = await humanJson(desk, "POST", `/api/templates/${templateId}/task-migration`, { entries });
  expect(response.status).toBe(200);
  return (await responseJson<{ migration: Report }>(response)).migration;
}

async function bootDesk(session = new FakeSession()): Promise<Desk> {
  const desk = await boot({ session });
  const ready = { ...desk, auth: await login(desk.app, desk.passphrase) };
  opened.push(ready);
  return ready;
}

async function issueToken(desk: Desk, name: string): Promise<string> {
  const response = await humanJson(desk, "POST", "/api/tokens", { name });
  expect(response.status).toBe(201);
  return (await responseJson<{ secret: string }>(response)).secret;
}

async function humanJson(desk: Desk, method: string, pathname: string, body?: unknown, headers?: HeadersInit): Promise<Response> {
  const payload = withStoredVersion(desk.store, method, pathname, body);
  return desk.app.request(`http://localhost${pathname}`, authed(desk.auth, {
    method, headers, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  }));
}

async function agentJson(desk: Desk, token: string, method: string, pathname: string, body?: unknown): Promise<Response> {
  const payload = withStoredVersion(desk.store, method, pathname, body);
  return desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(payload === undefined ? {} : { "content-type": "application/json" }) },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
}

type RpcBody = { result?: { tools?: Array<{ name: string; description?: string; inputSchema: { properties?: Record<string, { type?: string; description?: string }>; required?: string[] } }>; content?: Array<{ text?: string }>; isError?: boolean } };

async function rpc(desk: Desk, token: string, method: string, params: unknown): Promise<{ body: RpcBody }> {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: withStoredRpcVersion(desk.store, method, params) }),
  });
  return { body: await responseJson<RpcBody>(response) };
}

async function callUpdate(desk: Desk, token: string, arguments_: Record<string, unknown>): Promise<RpcBody> {
  return (await rpc(desk, token, "tools/call", { name: "update_template", arguments: arguments_ })).body;
}

function toolJson<T>(body: RpcBody): T {
  return JSON.parse(body.result?.content?.[0]?.text ?? "{}") as T;
}

function toolStatus(body: RpcBody): number {
  if (!body.result?.isError) return 200;
  const parsed = toolJson<{ status?: number }>(body);
  return typeof parsed.status === "number" ? parsed.status : 500;
}

async function responseJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

async function errorCode(response: Response): Promise<string> {
  const body = await responseJson<{ error: { code: string } }>(response);
  return body.error.code;
}
