import { afterEach, describe, expect, it } from "vitest";
import { FOLIO_LANGUAGE_HEADER } from "../shared/dto/common.js";
import { callTool } from "../cli/mcp-tools.js";
import type { OpenedFolio } from "../server/open.js";
import { FakeSession, authed, bindRunToken, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, login, withStoredRpcVersion, withStoredVersion } from "./helpers.js";

type Auth = { cookie: string; csrf: string };
type Desk = OpenedFolio & { root: string; passphrase: string; session: FakeSession; auth: Auth };

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("task template migration API", () => {
  it.each([
    ["旧角色\n\t  indent  \n\nEND", "新角色\r\n  R&D <b>  \n\n" + "x".repeat(19_982)],
    ["", "新角色\n  keep  \nEND"],
    ["旧角色\n  keep  \nEND", ""],
  ])("previews stored stage prompts verbatim through human, admin REST and admin MCP (%#)", async (before, after) => {
    const desk = await bootDesk();
    const project = await createProject(desk, "阶段提示词迁移");
    const stage = { name: "审查", kind: "human_only" as const, position: 0, autoAdvance: false };
    const template = await createTemplate(desk, [{ ...stage, promptTemplate: before }]);
    const task = await createTask(desk, project, "迁移预览", template.id);
    await patchTemplate(desk, template.id, [{ ...stage, id: template.stages[0]!.id, promptTemplate: after }]);
    const original = snapshot(desk, task.id);
    const admin = await issueToken(desk, "管家");
    const human = await responseJson<PreviewBody>(await humanJson(desk, "POST", `/api/tasks/${task.id}/template-migration/preview`, {}));
    const rest = await responseJson<PreviewBody>(await agentJson(desk, admin, "GET", `/api/agent/v1/tasks/${task.id}/template-migration/preview`));
    const mcp = await rpc(desk, admin, 1, "tools/call", { name: "preview_task_template_migration", arguments: { taskId: task.id } });
    expect(toolFailed(mcp.body)).toBe(false);
    for (const [result, expectedWarning] of [
      [human, "迁移后保持未启动，请手动启动流程。"],
      [rest, "The workflow will stay unstarted after migration. Start it manually."],
      [toolJson<PreviewBody>(mcp.body), "The workflow will stay unstarted after migration. Start it manually."],
    ] as const) {
      expect(result).toMatchObject({ canMigrate: true, hasChanges: true, planToken: expect.any(String), stageDiff: [{
        action: "updated", configurationChanged: true, otherConfigurationChanged: false,
        previous: { id: desk.store.workflow.listTaskStages(task.id)[0]!.id, name: stage.name },
        next: { id: desk.store.workflow.listTaskStages(task.id)[0]!.id, name: stage.name }, promptDiff: { before, after },
      }] });
      expect(result.warnings).toContain(expectedWarning);
    }
    expect(snapshot(desk, task.id)).toEqual(original);
  });

  it("keeps stage actions independent of prompt diffs when reordering, editing, removing and adding stages", async () => {
    const desk = await bootDesk();
    const project = await createProject(desk, "混合迁移");
    const stages = ["Move", "Rename", "Keep", "Remove"].map((name, position) => ({
      name, position, kind: "human_only" as const, autoAdvance: false, promptTemplate: `${name} original`,
    }));
    const template = await createTemplate(desk, stages);
    const task = await createTask(desk, project, "迁移预览", template.id);
    const [move, rename, keep, remove] = stages.map((stage, i) => ({ ...stage, id: template.stages[i]!.id }));
    await patchTemplate(desk, template.id, [
      { ...remove!, name: "New", id: undefined, position: 0, promptTemplate: "New stage prompt" },
      { ...rename!, name: "Renamed", autoAdvance: true }, keep!,
      { ...move!, position: 3, autoAdvance: true, promptTemplate: "Move updated" },
    ]);
    expect(await previewTask(desk, task.id)).toMatchObject({ canMigrate: true, hasChanges: true, stageDiff: [
      { action: "updated", previous: { name: "Move", position: 0 }, next: { name: "Move", position: 3 },
        configurationChanged: true, otherConfigurationChanged: true, promptDiff: { before: "Move original", after: "Move updated" } },
      { action: "updated", previous: { name: "Rename" }, next: { name: "Renamed" }, configurationChanged: true, otherConfigurationChanged: true, promptDiff: null },
      { action: "unchanged", previous: { name: "Keep" }, configurationChanged: false, otherConfigurationChanged: false, promptDiff: null },
      { action: "removed", previous: { name: "Remove" }, next: null, promptDiff: null },
      { action: "added", previous: null, next: { name: "New" }, promptDiff: null },
    ] });
  });

  it("applies settings-only changes as a patch, rejects explicit scopes, and allows admin confirmation on both surfaces", async () => {
    const desk = await bootDesk();
    const project = await createProject(desk, "Patch migration");
    const template = await createTemplate(desk, [{ name: "Before", kind: "human_only", position: 0, promptTemplate: "old", autoAdvance: false }]);
    const task = await createTask(desk, project, "REST", template.id);
    const peer = await createTask(desk, project, "MCP", template.id);
    const stage = { id: template.stages[0]!.id, name: "After", kind: "human_only" as const, position: 0, autoAdvance: true, promptTemplate: "old" };
    expect((await humanJson(desk, "PATCH", `/api/templates/${template.id}`, { stages: [stage], maxRejects: 9 })).status).toBe(200);
    const admin = await issueToken(desk, "管家");
    const path = `/api/tasks/${task.id}/template-migration`;
    const agent = `/api/agent/v1/tasks/${task.id}/template-migration`;
    const original = snapshot(desk, task.id);
    expect(await previewTask(desk, task.id)).toMatchObject({
      canMigrate: true, hasChanges: true, stageDiff: [{ action: "updated", promptDiff: null }],
      policyDiff: { maxRejects: { before: 3, after: 9 } },
    });
    const denied = await humanJson(desk, "POST", path, { planToken: "not-a-plan" });
    expect(denied.status).toBe(409);
    expect(await errorCode(denied)).toBe("migration_stale_plan");
    for (const response of [
      await humanJson(desk, "POST", `${path}/preview`, { scope: null }),
      await humanJson(desk, "POST", path, { scope: "", planToken: "anything" }),
      await humanJson(desk, "POST", `${path}/preview`, { scope: "full" }),
      await agentJson(desk, admin, "GET", `${agent}/preview?scope=unknown`),
      await agentJson(desk, admin, "POST", agent, { scope: 42, planToken: "anything" }),
    ]) {
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe("bad_field");
    }
    for (const [name, extra] of [["preview_task_template_migration", {}], ["migrate_task_template", { planToken: "anything" }]] as const) {
      const result = await rpc(desk, admin, 1, "tools/call", { name, arguments: { taskId: task.id, scope: "unknown", ...extra } });
      expect(toolFailed(result.body)).toBe(true);
      expect(toolErrorCode(result.body)).toBe("bad_field");
    }
    expect(snapshot(desk, task.id)).toEqual(original);
    await patchTemplate(desk, template.id, [{ ...stage, promptTemplate: "new" }]);
    const plan = await responseJson<PreviewBody>(await agentJson(desk, admin, "GET", `${agent}/preview`));
    const migrated = await agentJson(desk, admin, "POST", agent, { planToken: plan.planToken });
    expect(migrated.status).toBe(200);
    expect(await migrated.json()).toMatchObject({ task: { maxRejects: 9 }, stages: [{ name: "After", promptTemplate: "new", autoAdvance: true }] });
    const mcp = await rpc(desk, admin, 1, "tools/call", { name: "preview_task_template_migration", arguments: { taskId: peer.id } });
    const confirmed = await rpc(desk, admin, 2, "tools/call", { name: "migrate_task_template",
      arguments: { taskId: peer.id, planToken: toolJson<PreviewBody>(mcp.body).planToken } });
    expect(toolFailed(confirmed.body)).toBe(false);
    expect(toolJson(confirmed.body)).toMatchObject({ task: { maxRejects: 9 }, stages: [{ name: "After", promptTemplate: "new", autoAdvance: true }] });
  });

  it("previews and migrates a prompt-only change without resetting the send-back count", async () => {
    const desk = await bootDesk();
    const project = await createProject(desk, "Prompt migration");
    const template = await createTemplate(desk, [
      { name: "Review", kind: "human_only", position: 0, promptTemplate: "", autoAdvance: true },
    ]);
    const task = await createTask(desk, project, "Migrate this task", template.id);
    const other = await createTask(desk, project, "Do not migrate this task", template.id);
    desk.store.tasks.updateTask(task.id, { auto_reject_count: 2, updated_at: new Date().toISOString() });
    const path = `/api/tasks/${task.id}/template-migration`;
    const guidance = "请先复核验收标准。\nKeep this line unchanged.";

    expect((await humanJson(desk, "PATCH", `/api/templates/${template.id}`, { rejectLimitPrompt: guidance })).status).toBe(200);
    const before = snapshot(desk, task.id);
    const result = await humanJson(desk, "POST", `${path}/preview`);
    expect(result.status).toBe(200);
    const preview = await responseJson<PreviewBody>(result);
    expect(preview).toMatchObject({
      canMigrate: true, hasChanges: true, planToken: expect.any(String),
      policyDiff: { rejectLimitPrompt: { before: "", after: guidance }, autoRejectCount: { before: 2, after: 2 } },
    });
    expect(snapshot(desk, task.id)).toEqual(before);

    const migrated = await humanJson(desk, "POST", path, { planToken: preview.planToken });
    expect(migrated.status).toBe(200);
    expect(await migrated.json()).toMatchObject({ task: { id: task.id, rejectLimitPrompt: guidance, autoRejectCount: 2 } });
    expect(desk.store.tasks.getTask(task.id)).toMatchObject({ reject_limit_prompt: guidance, auto_reject_count: 2, workflow_state: "idle", current_run_id: null });
    expect(desk.store.tasks.getTask(other.id)).toMatchObject({ reject_limit_prompt: "" });

    expect((await humanJson(desk, "PATCH", `/api/templates/${template.id}`, { rejectLimitPrompt: null })).status).toBe(200);
    const clear = await responseJson<PreviewBody>(await humanJson(desk, "POST", `${path}/preview`));
    expect(clear).toMatchObject({ hasChanges: true, policyDiff: { rejectLimitPrompt: { before: guidance, after: "" } } });
    const cleared = await humanJson(desk, "POST", path, { planToken: clear.planToken });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({ task: { rejectLimitPrompt: "", autoRejectCount: 2 } });
  });

  it("keeps stage ids on PATCH and ignores supplied ids on create", async () => {
    const desk = await bootDesk();
    const template = await createTemplate(desk, [
      { name: "A", kind: "human_only", position: 0, promptTemplate: "a", autoAdvance: true },
      { name: "B", kind: "human_only", position: 1, promptTemplate: "b", autoAdvance: true },
    ]);
    const original = template.stages;
    expect(original).toHaveLength(2);

    const patched = await humanJson(desk, "PATCH", `/api/templates/${template.id}`, {
      stages: [
        { id: original[1]!.id, name: "B 改名", kind: "human_only", position: 0, promptTemplate: "b2", autoAdvance: true },
        { name: "C 新增", kind: "human_only", position: 1, promptTemplate: "c", autoAdvance: true },
      ],
    });
    expect(patched.status).toBe(200);
    const saved = await responseJson<TemplateBody>(patched);
    expect(saved.template.stages[0]?.id).toBe(original[1]!.id);
    expect(saved.template.stages[0]?.name).toBe("B 改名");
    expect(saved.template.stages[1]?.id).toMatch(/^stg_/);
    expect(saved.template.stages[1]?.id).not.toBe(original[0]!.id);
    expect(saved.template.stages.some((stage) => stage.id === original[0]!.id)).toBe(false);

    const beforeBadSave = await responseJson<TemplateBody>(await humanJson(desk, "GET", `/api/templates/${template.id}`));
    const badId = await humanJson(desk, "PATCH", `/api/templates/${template.id}`, {
      stages: [{ id: "stg_not_here", name: "X", kind: "human_only", position: 0, promptTemplate: "", autoAdvance: true }],
    });
    expect(badId.status).toBe(400);
    expect(await errorCode(badId)).toBe("bad_stages");
    const duplicate = await humanJson(desk, "PATCH", `/api/templates/${template.id}`, {
      stages: [
        { id: original[1]!.id, name: "X", kind: "human_only", position: 0, promptTemplate: "", autoAdvance: true },
        { id: original[1]!.id, name: "Y", kind: "human_only", position: 1, promptTemplate: "", autoAdvance: true },
      ],
    });
    expect(duplicate.status).toBe(400);
    expect(await errorCode(duplicate)).toBe("bad_stages");
    const afterBadSave = await responseJson<TemplateBody>(await humanJson(desk, "GET", `/api/templates/${template.id}`));
    expect(afterBadSave.template.stages.map((stage) => stage.id)).toEqual(beforeBadSave.template.stages.map((stage) => stage.id));

    const created = await humanJson(desk, "POST", "/api/templates", {
      name: "带伪造 id 的模板",
      stages: [{ id: "stg_forged", name: "只有一段", kind: "human_only", position: 0, promptTemplate: "", autoAdvance: true }],
    });
    expect(created.status).toBe(201);
    const createdBody = await responseJson<TemplateBody>(created);
    expect(createdBody.template.stages[0]?.id).toMatch(/^stg_/);
    expect(createdBody.template.stages[0]?.id).not.toBe("stg_forged");

    const admin = await issueToken(desk, "模板管理员");
    const adminResponse = await agentJson(desk, admin, "PATCH", `/api/agent/v1/templates/${template.id}`, {
      stages: [{ id: saved.template.stages[1]!.id, name: "C 管理改名", kind: "human_only", position: 0, promptTemplate: "c2", autoAdvance: true }],
    });
    expect(adminResponse.status).toBe(200);
    const adminBody = await responseJson<TemplateBody>(adminResponse);
    expect(adminBody.template.stages[0]?.id).toBe(saved.template.stages[1]!.id);
    expect(adminBody.template.stages[0]?.name).toBe("C 管理改名");

    const editorResponse = await humanJson(desk, "PATCH", `/api/templates/${template.id}`, {
      stages: [{ id: adminBody.template.stages[0]!.id, name: "C 编辑器改名", kind: "human_only", position: 0, promptTemplate: "c3", autoAdvance: true }],
    });
    expect(editorResponse.status).toBe(200);
    const editorBody = await responseJson<TemplateBody>(editorResponse);
    expect(editorBody.template.stages[0]?.id).toBe(adminBody.template.stages[0]!.id);
    expect(editorBody.template.stages[0]?.name).toBe("C 编辑器改名");
  });

  it("previews over human POST with CSRF and never writes", async () => {
    const desk = await bootDesk();
    const project = await createProject(desk, "迁移项目");
    const template = await createTemplate(desk, [
      { name: "需求", kind: "human_only", position: 0, promptTemplate: "需求", autoAdvance: true },
      { name: "验收", kind: "human_only", position: 1, promptTemplate: "验收", autoAdvance: true },
    ]);
    const task = await createTask(desk, project, "待迁移任务", template.id);
    await patchTemplate(desk, template.id, [
      { id: template.stages[0]!.id, name: "需求（新版）", kind: "human_only", position: 0, promptTemplate: "需求 2", autoAdvance: true },
      { id: template.stages[1]!.id, name: "验收", kind: "human_only", position: 1, promptTemplate: "验收", autoAdvance: true },
    ]);

    const before = snapshot(desk, task.id);
    const cookieOnly = await desk.app.request(`http://localhost/api/tasks/${task.id}/template-migration/preview`, {
      method: "POST",
      headers: { cookie: desk.auth.cookie, origin: "http://localhost" },
    });
    expect(cookieOnly.status).toBe(403);
    expect(await errorCode(cookieOnly)).toBe("csrf");
    const crossOrigin = await desk.app.request(`http://localhost/api/tasks/${task.id}/template-migration/preview`, {
      method: "POST",
      headers: { cookie: desk.auth.cookie, origin: "http://evil.test", "x-desk-csrf": desk.auth.csrf },
    });
    expect(crossOrigin.status).toBe(403);
    expect(await errorCode(crossOrigin)).toBe("origin");

    const previewResponse = await humanJson(desk, "POST", `/api/tasks/${task.id}/template-migration/preview`);
    expect(previewResponse.status).toBe(200);
    const preview = await responseJson<PreviewBody>(previewResponse);
    expect(preview.canMigrate).toBe(true);
    expect(preview.hasChanges).toBe(true);
    expect(preview.taskCategory).toBe("unstarted");
    expect(typeof preview.planToken).toBe("string");
    expect(preview.planToken?.length ?? 0).toBeGreaterThan(0);
    expect(preview.blockingReasons).toEqual([]);
    expect(preview.nextStage).toMatchObject({ position: 0, name: "需求（新版）", kind: "human_only" });
    expect(Array.isArray(preview.stageDiff)).toBe(true);
    expect(preview.policyDiff).toBeTruthy();
    expect(preview.policyDiff.autoRejectCount.before).toBe(preview.policyDiff.autoRejectCount.after);
    expect(Array.isArray(preview.warnings)).toBe(true);
    expect(snapshot(desk, task.id)).toEqual(before);

    const getPreview = await desk.app.request(`http://localhost/api/tasks/${task.id}/template-migration/preview`, authed(desk.auth));
    expect(getPreview.status).toBe(404);
  });

  it("requires a plan token and migrates an unstarted task onto the new snapshot", async () => {
    const desk = await bootDesk();
    const project = await createProject(desk, "迁移项目");
    const template = await createTemplate(desk, [
      { name: "需求", kind: "human_only", position: 0, promptTemplate: "需求", autoAdvance: true },
      { name: "验收", kind: "human_only", position: 1, promptTemplate: "验收", autoAdvance: true },
    ]);
    const task = await createTask(desk, project, "待迁移任务", template.id);
    await patchTemplate(desk, template.id, [
      { id: template.stages[0]!.id, name: "需求（新版）", kind: "human_only", position: 0, promptTemplate: "需求 2", autoAdvance: false },
      { name: "上线通知", kind: "human_only", position: 1, promptTemplate: "通知", autoAdvance: true },
    ]);
    const preview = await previewTask(desk, task.id);
    expect(preview.canMigrate).toBe(true);
    expect(preview.planToken).toBeTruthy();

    const missing = await humanJson(desk, "POST", `/api/tasks/${task.id}/template-migration`, {});
    expect(missing.status).toBe(400);
    expect(await errorCode(missing)).toBe("bad_field");

    const before = snapshot(desk, task.id);
    for (const [headers, code] of [
      [{ origin: "http://localhost" }, "csrf"],
      [{ origin: "http://evil.test", "x-desk-csrf": desk.auth.csrf }, "origin"],
    ] as const) {
      const denied = await desk.app.request(`http://localhost/api/tasks/${task.id}/template-migration`, {
        method: "POST",
        headers: { cookie: desk.auth.cookie, "content-type": "application/json", ...headers },
        body: JSON.stringify({ planToken: preview.planToken }),
      });
      expect(denied.status).toBe(403);
      expect(await errorCode(denied)).toBe(code);
    }
    expect(snapshot(desk, task.id)).toEqual(before);

    const confirmed = await humanJson(desk, "POST", `/api/tasks/${task.id}/template-migration`, { planToken: preview.planToken });
    expect(confirmed.status).toBe(200);
    const body = await responseJson<{ task: TaskBody; stages: StageBody[] }>(confirmed);
    expect(body.task.id).toBe(task.id);
    expect(body.task.templateId).toBe(template.id);
    expect(body.task.workflowState).toBe("idle");
    expect(body.task.currentStageId).toBeNull();
    expect(body.stages.map((stage) => stage.name)).toEqual(["需求（新版）", "上线通知"]);
    expect(body.stages.every((stage) => stage.status === "pending")).toBe(true);
    expect(desk.store.tasks.getTask(task.id)?.id).toBe(task.id);
    expect(desk.store.workflow.listTaskStages(task.id)).toHaveLength(2);

    const again = await previewTask(desk, task.id);
    expect(again.hasChanges).toBe(false);
    expect(again.planToken).toBeNull();
  });

  it("rejects a stale plan after the template changes again", async () => {
    const desk = await bootDesk();
    const project = await createProject(desk, "迁移项目");
    const template = await createTemplate(desk, [
      { name: "需求", kind: "human_only", position: 0, promptTemplate: "需求", autoAdvance: true },
      { name: "验收", kind: "human_only", position: 1, promptTemplate: "验收", autoAdvance: true },
    ]);
    const task = await createTask(desk, project, "待迁移任务", template.id);
    await patchTemplate(desk, template.id, [
      { id: template.stages[0]!.id, name: "需求 v2", kind: "human_only", position: 0, promptTemplate: "需求", autoAdvance: true },
      { id: template.stages[1]!.id, name: "验收", kind: "human_only", position: 1, promptTemplate: "验收", autoAdvance: true },
    ]);
    const preview = await previewTask(desk, task.id);
    expect(preview.planToken).toBeTruthy();
    const english = await humanJson(desk, "POST", `/api/tasks/${task.id}/template-migration/preview`, {}, { [FOLIO_LANGUAGE_HEADER]: "en" });
    expect(await english.json()).toMatchObject({
      planToken: preview.planToken, nextStage: { name: "需求 v2" }, warnings: ["The workflow will stay unstarted after migration. Start it manually."],
    });
    await patchTemplate(desk, template.id, [
      { id: template.stages[0]!.id, name: "需求 v2", kind: "human_only", position: 0, promptTemplate: "需求 v3 新提示词", autoAdvance: true },
      { id: template.stages[1]!.id, name: "验收", kind: "human_only", position: 1, promptTemplate: "验收", autoAdvance: true },
    ]);
    const before = snapshot(desk, task.id);

    const confirmed = await humanJson(desk, "POST", `/api/tasks/${task.id}/template-migration`, { planToken: preview.planToken });
    expect(confirmed.status).toBe(409);
    expect(await errorCode(confirmed)).toBe("migration_stale_plan");
    const englishConflict = await humanJson(desk, "POST", `/api/tasks/${task.id}/template-migration`, { planToken: preview.planToken }, { [FOLIO_LANGUAGE_HEADER]: "en" });
    expect(englishConflict.status).toBe(409);
    expect(await englishConflict.json()).toMatchObject({ error: { code: "migration_stale_plan", message: "The preview expired because the template, task state, or unlock links changed. Preview again before confirming." } });
    expect(snapshot(desk, task.id)).toEqual(before);
    expect(desk.session.creates).toHaveLength(0);
  });

  it("refuses completed tasks in preview and confirm", async () => {
    const desk = await bootDesk();
    const project = await createProject(desk, "迁移项目");
    const template = await createTemplate(desk, [
      { name: "需求", kind: "human_only", position: 0, promptTemplate: "需求", autoAdvance: true },
    ]);
    const task = await createTask(desk, project, "已完成任务", template.id);
    desk.store.tasks.updateTask(task.id, { status: "done", workflow_state: "completed", updated_at: new Date().toISOString() });

    const preview = await previewTask(desk, task.id);
    expect(preview.canMigrate).toBe(false);
    expect(preview.taskCategory).toBe("completed");
    expect(preview.blockingReasons.some((reason) => reason.code === "migration_task_completed")).toBe(true);
    expect(preview.planToken).toBeNull();

    const english = await humanJson(desk, "POST", `/api/tasks/${task.id}/template-migration/preview`, {}, { [FOLIO_LANGUAGE_HEADER]: "en" });
    expect(await english.json()).toMatchObject({ canMigrate: false, blockingReasons: [{ code: "migration_task_completed", message: "Completed tasks cannot migrate directly. Send the task back and reach a safe stopping point, or create a new task." }] });

    const confirmed = await humanJson(desk, "POST", `/api/tasks/${task.id}/template-migration`, { planToken: "anything" });
    expect(confirmed.status).toBe(409);
    expect(await errorCode(confirmed)).toBe("migration_task_completed");
  });

  it("refuses closed tasks even after a prompt-only template update", async () => {
    const desk = await bootDesk();
    const project = await createProject(desk, "迁移项目");
    const stage = { name: "Review", kind: "human_only" as const, position: 0, promptTemplate: "Old role", autoAdvance: false };
    const template = await createTemplate(desk, [stage]);
    const task = await createTask(desk, project, "已关闭任务", template.id);
    expect((await humanJson(desk, "POST", `/api/tasks/${task.id}/close`, { reason: "No longer needed", expectedRunId: null })).status).toBe(200);
    await patchTemplate(desk, template.id, [{ ...stage, id: template.stages[0]!.id, promptTemplate: "New role" }]);
    const before = snapshot(desk, task.id);
    expect(await previewTask(desk, task.id)).toMatchObject({ canMigrate: false, hasChanges: false, planToken: null,
      blockingReasons: [{ code: "migration_task_closed" }] });
    const response = await humanJson(desk, "POST", `/api/tasks/${task.id}/template-migration`, { planToken: "not-a-plan" });
    expect(response.status).toBe(409);
    expect(await errorCode(response)).toBe("migration_task_closed");
    expect(snapshot(desk, task.id)).toEqual(before);
    expect(desk.session.creates).toHaveLength(0);
  });

  it("opens migration only to admin REST and MCP, and proxies it from the CLI", async () => {
    const session = new FakeSession();
    const desk = await bootDesk(session);
    const project = await createProject(desk, "迁移项目");
    const template = await createTemplate(desk, [
      { name: "需求", kind: "human_only", position: 0, promptTemplate: "需求", autoAdvance: true },
    ]);
    const task = await createTask(desk, project, "代理迁移", template.id);
    await patchTemplate(desk, template.id, [
      { name: "新需求", kind: "human_only", position: 0, promptTemplate: "需求 2", autoAdvance: true },
    ]);
    const stageTask = await createTask(desk, project, "单阶段权限夹具", template.id);
    expect((await humanJson(desk, "POST", `/api/tasks/${stageTask.id}/start`, {})).status).toBe(200);
    const stageToken = bindRunToken(desk.store, desk.store.tasks.getTask(stageTask.id)!.current_run_id!);
    const admin = await issueToken(desk, "管家");

    expect((await agentJson(desk, stageToken, "GET", `/api/agent/v1/tasks/${task.id}/template-migration/preview`)).status).toBe(403);
    expect((await agentJson(desk, stageToken, "POST", `/api/agent/v1/tasks/${task.id}/template-migration`, { planToken: "x" })).status).toBe(403);
    const stageListResult = await rpc(desk, stageToken, 1, "tools/list", {});
    const stageNames = toolNames(stageListResult.body);
    expect(stageNames).not.toContain("preview_task_template_migration");
    expect(stageNames).not.toContain("migrate_task_template");
    const stageCall = await rpc(desk, stageToken, 2, "tools/call", {
      name: "migrate_task_template",
      arguments: { taskId: task.id, planToken: "x" },
    });
    expect(toolFailed(stageCall.body)).toBe(true);
    expect(toolErrorCode(stageCall.body)).toBe("forbidden");

    const adminPreview = await agentJson(desk, admin, "GET", `/api/agent/v1/tasks/${task.id}/template-migration/preview`);
    expect(adminPreview.status).toBe(200);
    const adminBody = await responseJson<PreviewBody>(adminPreview);
    expect(adminBody.canMigrate).toBe(true);

    const adminList = await rpc(desk, admin, 3, "tools/list", {});
    const adminTools = adminList.body.result?.tools ?? [];
    expect(adminTools.map((tool) => tool.name)).toEqual(expect.arrayContaining([
      "preview_task_template_migration",
      "migrate_task_template",
    ]));
    const previewSchema = adminTools.find((tool) => tool.name === "preview_task_template_migration");
    expect(previewSchema?.inputSchema?.required).toEqual(["taskId"]);
    expect(previewSchema?.inputSchema?.properties).not.toHaveProperty("scope");
    const migrateSchema = adminTools.find((tool) => tool.name === "migrate_task_template");
    expect(migrateSchema?.inputSchema?.required).toEqual(["taskId", "planToken"]);
    expect(migrateSchema?.inputSchema?.properties).not.toHaveProperty("scope");
    const updateTemplate = adminTools.find((tool) => tool.name === "update_template");
    const stagesProperty = updateTemplate?.inputSchema?.properties?.stages;
    const stageList = stagesProperty && typeof stagesProperty === "object"
      ? stagesProperty as { items?: { properties?: Record<string, unknown> } }
      : undefined;
    const stagesItems = stageList?.items;
    expect(stagesItems?.properties?.id).toBeTruthy();

    const mcpPreview = await rpc(desk, admin, 4, "tools/call", {
      name: "preview_task_template_migration",
      arguments: { taskId: task.id },
    });
    expect(toolFailed(mcpPreview.body)).toBe(false);
    const previewPayload = toolJson<PreviewBody>(mcpPreview.body);
    expect(previewPayload.planToken).toBeTruthy();
    const mcpMigrate = await rpc(desk, admin, 5, "tools/call", {
      name: "migrate_task_template",
      arguments: { taskId: task.id, planToken: previewPayload.planToken },
    });
    expect(toolFailed(mcpMigrate.body)).toBe(false);
    const migrated = toolJson<{ task: TaskBody; stages: StageBody[] }>(mcpMigrate.body);
    expect(migrated.task.id).toBe(task.id);
    expect(migrated.stages.map((stage) => stage.name)).toEqual(["新需求"]);
    expect(migrated.stages[0]?.status).toBe("pending");

    const forwarded: unknown[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      forwarded.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(JSON.stringify({ result: { content: [{ type: "text", text: "{\"preview\":{}}" }] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const env = { base: "http://folio.test", token: admin, fetchImpl };
    expect(await callTool("preview_task_template_migration", { taskId: task.id }, env)).toBe("{\"preview\":{}}");
    expect(forwarded[0]).toMatchObject({
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: "preview_task_template_migration", arguments: { taskId: task.id } },
    });
  });

  it("hides migration from stage run tokens and returns 403", async () => {
    const desk = await bootDesk();
    const projectId = await createProject(desk, "运行中项目");
    const template = await createTemplate(desk, [
      { name: "开发", kind: "human_only", position: 0, promptTemplate: "开发", autoAdvance: true },
    ]);
    const task = await createTask(desk, projectId, "运行中的任务", template.id);
    expect((await humanJson(desk, "POST", `/api/tasks/${task.id}/start`, {})).status).toBe(200);
    const runToken = bindRunToken(desk.store, desk.store.tasks.getTask(task.id)!.current_run_id!);
    expect(runToken).toMatch(/^folio_run_/);

    expect((await agentJson(desk, runToken, "GET", `/api/agent/v1/tasks/${task.id}/template-migration/preview`)).status).toBe(403);
    expect((await agentJson(desk, runToken, "POST", `/api/agent/v1/tasks/${task.id}/template-migration`, { planToken: "x" })).status).toBe(403);
    const listed = await rpc(desk, runToken, 1, "tools/list", {});
    const names = toolNames(listed.body);
    expect(names).not.toContain("preview_task_template_migration");
    expect(names).not.toContain("migrate_task_template");
    const call = await rpc(desk, runToken, 2, "tools/call", {
      name: "preview_task_template_migration",
      arguments: { taskId: task.id },
    });
    expect(toolFailed(call.body)).toBe(true);
    expect(toolErrorCode(call.body)).toBe("forbidden");
    expect((await agentJson(desk, runToken, "GET", `/api/agent/v1/tasks/${task.id}/template-migration/preview`)).status).toBe(403);
    expect((await agentJson(desk, runToken, "POST", `/api/agent/v1/tasks/${task.id}/template-migration`, { planToken: "x" })).status).toBe(403);
    for (const name of ["preview_task_template_migration", "migrate_task_template"]) {
      const denied = await rpc(desk, runToken, 3, "tools/call", { name, arguments: { taskId: task.id, planToken: "x" } });
      expect(toolFailed(denied.body)).toBe(true);
      expect(toolErrorCode(denied.body)).toBe("forbidden");
    }
  });
});

type TemplateBody = {
  template: { id: string; stages: Array<{ id: string; name: string }> };
};
type StageBody = { name: string; status: string };
type TaskBody = {
  id: string;
  templateId: string | null;
  workflowState: string;
  currentStageId: string | null;
};
type ErrorBody = { error: { code: string; message: string } };
type PreviewBody = {
  canMigrate: boolean;
  hasChanges: boolean;
  planToken: string | null;
  taskCategory: "unstarted" | "in_progress" | "completed";
  blockingReasons: Array<{ code: string; message: string }>;
  stageDiff: unknown[];
  nextStage: { id: string; position: number; name: string; kind: string } | null;
  policyDiff: {
    maxRejects: { before: number; after: number };
    archiveAgentOnStageDeliver: { before: boolean; after: boolean };
    archiveWorkspaceOnWorkflowComplete: { before: boolean; after: boolean };
    autoRejectCount: { before: number; after: number };
  };
  affectedUnlockLinks: unknown[];
  warnings: string[];
};

type StageInput = {
  id?: string;
  name: string;
  kind: "agent" | "human_only" | "delay";
  position: number;
  promptTemplate: string;
  autoAdvance: boolean;
};

async function responseJson<T>(response: Response): Promise<T> {
  // Test boundary: the response shapes are the API contracts asserted by each caller.
  return (await response.json()) as T;
}

async function errorCode(response: Response): Promise<string> {
  const body = await responseJson<ErrorBody>(response);
  return body.error.code;
}

async function bootDesk(session = new FakeSession()): Promise<Desk> {
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  return { ...desk, auth };
}

async function createProject(desk: Desk, name: string): Promise<string> {
  const response = await humanJson(desk, "POST", "/api/projects", { name });
  expect(response.status).toBe(201);
  const body = await responseJson<{ project: { id: string } }>(response);
  return body.project.id;
}

async function createTemplate(desk: Desk, stages: StageInput[]): Promise<TemplateBody["template"]> {
  const response = await humanJson(desk, "POST", "/api/templates", {
    name: `模板-${Math.random().toString(36).slice(2, 8)}`,
    ...(stages.some((stage) => stage.kind === "agent") ? { catalogConnectionId: catalogConnectionFor(desk.store) } : {}),
    stages,
  });
  expect(response.status).toBe(201);
  const body = await responseJson<TemplateBody>(response);
  return body.template;
}

async function patchTemplate(desk: Desk, id: string, stages: StageInput[]): Promise<void> {
  const response = await humanJson(desk, "PATCH", `/api/templates/${id}`, { stages });
  expect(response.status).toBe(200);
}

async function createTask(desk: Desk, projectId: string, title: string, templateId: string): Promise<TaskBody> {
  const response = await humanJson(desk, "POST", "/api/tasks", { projectId, title, templateId });
  expect(response.status).toBe(201);
  const body = await responseJson<{ task: TaskBody }>(response);
  bindTaskSnapshot(desk.store, body.task.id, templateId);
  return body.task;
}

async function previewTask(desk: Desk, taskId: string): Promise<PreviewBody> {
  const response = await humanJson(desk, "POST", `/api/tasks/${taskId}/template-migration/preview`);
  expect(response.status).toBe(200);
  return responseJson<PreviewBody>(response);
}

async function issueToken(desk: Desk, name: string): Promise<string> {
  const response = await humanJson(desk, "POST", "/api/tokens", { name });
  expect(response.status).toBe(201);
  const body = await responseJson<{ secret: string }>(response);
  return body.secret;
}

async function humanJson(desk: Desk, method: string, pathname: string, body?: unknown, headers?: HeadersInit): Promise<Response> {
  const payload = withStoredVersion(desk.store, method, pathname, body);
  return desk.app.request(`http://localhost${pathname}`, authed(desk.auth, {
    method,
    headers,
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  }));
}

async function agentJson(desk: Desk, token: string, method: string, pathname: string, body?: unknown): Promise<Response> {
  const payload = withStoredVersion(desk.store, method, pathname, body);
  return desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(payload === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
}

type RpcBody = {
  result?: { tools?: ToolSchema[]; content?: Array<{ text?: string }>; isError?: boolean };
  error?: { message?: string };
};

type RpcResult = { status: number; body: RpcBody };

async function rpc(desk: Desk, token: string, id: number, method: string, params: unknown): Promise<RpcResult> {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: withStoredRpcVersion(desk.store, method, params) }),
  });
  return { status: response.status, body: await responseJson<RpcBody>(response) };
}

type ToolSchema = {
  name: string;
  inputSchema?: { properties?: Record<string, unknown>; required?: string[] };
};

function toolNames(body: RpcBody): string[] {
  return (body.result?.tools ?? []).map((tool) => tool.name);
}

function toolJson<T = Record<string, unknown>>(body: RpcBody): T {
  // Test boundary: the MCP text payload shape is the server contract asserted by each caller.
  return JSON.parse(body.result?.content?.[0]?.text ?? "{}") as T;
}

function toolFailed(body: RpcBody): boolean {
  return body.result?.isError === true;
}

function toolErrorCode(body: RpcBody): string | undefined {
  const code = toolJson(body).code;
  return typeof code === "string" ? code : undefined;
}

function snapshot(desk: Desk, taskId: string) {
  return JSON.stringify({
    task: desk.store.tasks.getTask(taskId),
    stages: desk.store.workflow.listTaskStages(taskId),
    runs: desk.store.runs.listStageRuns(taskId),
    activity: desk.store.collaboration.listActivity(taskId),
  });
}
