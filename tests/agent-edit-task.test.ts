import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { FolioStore } from "../server/store/index.js";
import { seedStandardWorkflowTemplate, STANDARD_TEMPLATE_ID } from "../server/store/templates.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { fixturePassphrase, authed, bindTaskSnapshot, catalogConnectionFor, cleanup, FakeSession, login, withStoredVersion } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("agent edit task content", () => {
  it("adds the column as off, copies it onto a task, and keeps later template edits away from that snapshot", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-edit-task-"));
    const file = path.join(root, "desk.sqlite");
    const raw = new Database(file);
    raw.exec(OLD_STAGE_SCHEMA);
    raw.prepare("INSERT INTO workflow_templates(id, name, description, created_at, updated_at) VALUES ('tpl_old', '旧', '', 't0', 't0')").run();
    raw.prepare(`INSERT INTO workflow_stages(
      id, template_id, position, name, kind, prompt_template, created_at, updated_at
    ) VALUES ('stg_old', 'tpl_old', 0, '评审', 'agent', '', 't0', 't0')`).run();
    raw.prepare(`INSERT INTO tasks(
      id, project_id, title, description, status, owner_type, owner_name, reviewer_name, next_action, acceptance_criteria, created_at, updated_at
    ) VALUES ('tsk_old', 'prj_old', '旧任务', '', 'backlog', 'human', '负责人', '负责人', '', '', 't0', 't0')`).run();
    raw.prepare(`INSERT INTO task_stages(
      id, task_id, position, name, kind, prompt_template, status, created_at, updated_at
    ) VALUES ('tstg_old', 'tsk_old', 0, '评审', 'agent', '', 'pending', 't0', 't0')`).run();
    raw.close();

    const store = new FolioStore(file);
    expect(columnDefault(store, "workflow_stages")).toBe(0);
    expect(columnDefault(store, "task_stages")).toBe(0);
    expect(store.templates.listWorkflowStages("tpl_old")[0]?.allow_agent_edit_task).toBe(0);
    expect(store.workflow.listTaskStages("tsk_old")[0]?.allow_agent_edit_task).toBe(0);
    store.close();
    const again = new FolioStore(file);
    expect(again.templates.listWorkflowStages("tpl_old")[0]?.allow_agent_edit_task).toBe(0);
    again.close();
    rmSync(root, { recursive: true, force: true });

    const fresh = new FolioStore(":memory:");
    expect(seedStandardWorkflowTemplate(fresh.templates).created).toBe(true);
    expect(fresh.templates.listWorkflowStages(STANDARD_TEMPLATE_ID).every((stage) => stage.allow_agent_edit_task === 0)).toBe(true);
    fresh.close();

    const session = new FakeSession();
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const created = await json(desk, auth, "POST", "/api/templates", {
      name: "可改需求",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [stage("评审", 0), stage("开发", 1)],
    });
    expect(created.status).toBe(201);
    const template = (await created.json()) as { template: { id: string; stages: Array<{ id: string; allowAgentEditTask: boolean }> } };
    expect(template.template.stages.map((item) => item.allowAgentEditTask)).toEqual([false, false]);
    const turnedOn = await json(desk, auth, "PATCH", `/api/templates/${template.template.id}`, {
      stages: [{ ...stage("评审", 0), allowAgentEditTask: true }, stage("开发", 1)],
    });
    expect(turnedOn.status).toBe(200);
    expect(((await turnedOn.json()) as { template: { stages: Array<{ allowAgentEditTask: boolean }> } }).template.stages[0]?.allowAgentEditTask).toBe(true);
    const before = desk.store.templates.listWorkflowStages(template.template.id).map((item) => item.allow_agent_edit_task);
    for (const allowAgentEditTask of ["true", 1, null]) {
      const rejected = await json(desk, auth, "PATCH", `/api/templates/${template.template.id}`, {
        stages: [{ ...stage("评审", 0), allowAgentEditTask }, stage("开发", 1)],
      });
      expect(rejected.status).toBe(400);
      expect(((await rejected.json()) as { error: { code: string } }).error.code).toBe("bad_field");
    }
    expect(desk.store.templates.listWorkflowStages(template.template.id).map((item) => item.allow_agent_edit_task)).toEqual(before);

    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, connectionId);
    const taskId = await makeTask(desk, auth, projectId, "深拷贝", template.template.id, "原说明", "原验收");
    bindTaskSnapshot(desk.store, taskId, template.template.id);
    expect(desk.store.workflow.listTaskStages(taskId)[0]?.allow_agent_edit_task).toBe(1);
    expect((await json(desk, auth, "PATCH", `/api/templates/${template.template.id}`, {
      stages: [stage("评审", 0), stage("开发", 1)],
    })).status).toBe(200);
    expect(desk.store.templates.listWorkflowStages(template.template.id)[0]?.allow_agent_edit_task).toBe(0);
    expect(desk.store.workflow.listTaskStages(taskId)[0]?.allow_agent_edit_task).toBe(1);

    const reviewId = desk.store.workflow.listTaskStages(taskId)[1]?.id ?? "";
    const onlyEdit = await json(desk, auth, "PATCH", `/api/tasks/${taskId}/stages/${reviewId}`, { allowAgentEditTask: true });
    expect(onlyEdit.status).toBe(200);
    const onlyBody = (await onlyEdit.json()) as { stage: { allowAgentEditTask: boolean } };
    expect(onlyBody.stage.allowAgentEditTask).toBe(true);
    expect(onlyBody.stage).not.toHaveProperty("allowAgentReject");
    const both = await json(desk, auth, "PATCH", `/api/tasks/${taskId}/stages/${reviewId}`, { allowAgentReject: false, allowAgentEditTask: false });
    expect(both.status).toBe(200);
    expect(((await both.json()) as { stage: object }).stage).not.toHaveProperty("allowAgentReject");
    expect(desk.store.workflow.getTaskStage(reviewId)?.allow_agent_edit_task).toBe(0);
    expect((await json(desk, auth, "PATCH", `/api/tasks/${taskId}/stages/${reviewId}`, {})).status).toBe(400);
    expect((await json(desk, auth, "PATCH", `/api/tasks/${taskId}/stages/${reviewId}`, { allowAgentEditTask: "true" })).status).toBe(400);
    expect(desk.store.workflow.getTaskStage(reviewId)?.allow_agent_edit_task).toBe(0);
    const missingCsrf = await desk.app.request(`http://localhost/api/tasks/${taskId}/stages/${reviewId}`, {
      method: "PATCH",
      headers: { cookie: auth.cookie, origin: "http://localhost", "content-type": "application/json" },
      body: JSON.stringify({ allowAgentEditTask: true }),
    });
    expect(missingCsrf.status).toBe(403);
    const client = await issueToken(desk, auth, "外部客户端");
    const agentPatch = await agent(desk, client, "PATCH", `/api/tasks/${taskId}/stages/${reviewId}`, { allowAgentEditTask: true });
    expect(agentPatch.status).toBe(401);
    expect((await json(desk, auth, "PATCH", `/api/tasks/${taskId}/stages/tstg_missing`, { allowAgentEditTask: true })).status).toBe(404);
    expect(desk.store.workflow.getTaskStage(reviewId)?.allow_agent_edit_task).toBe(0);
  });

  it("hides and refuses the tool while the stage switch is off, and leaves admin and human updates alone", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, connectionId);
    const templateId = await makeTemplate(desk, auth, [stage("评审", 0), stage("开发", 1)]);
    const taskId = await makeTask(desk, auth, projectId, "关着", templateId, "原说明", "原验收");
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const token = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const created = session.creates.at(-1)?.options;
    expect(created?.prompt).not.toContain("update_task");
    expect(preapproved(created)).not.toContain("update_task");
    const listed = await mcp(desk, token, "tools/list", {});
    expect(listed.result?.tools?.map((item) => item.name)).not.toContain("update_task");
    const before = snapshot(desk, taskId);
    const called = await mcp(desk, token, "tools/call", { name: "update_task", arguments: { title: "不该写上", reason: "原因", status: "done" } });
    expect(toolError(called).code).toBe("agent_edit_task_disabled");
    expect(toolError(called).status).toBe(403);
    const patched = await agent(desk, token, "PATCH", `/api/agent/v1/tasks/${taskId}`, { title: "不该写上", reason: "原因" });
    expect(patched.status).toBe(403);
    expect(((await patched.json()) as { error: { code: string } }).error.code).toBe("agent_edit_task_disabled");
    expect(snapshot(desk, taskId)).toEqual(before);
    const context = await agent(desk, token, "GET", `/api/agent/v1/tasks/${taskId}/context`);
    expect(context.status).toBe(200);

    const admin = await issueToken(desk, auth, "admin");
    const adminList = await mcp(desk, admin, "tools/list", {});
    const adminTool = adminList.result?.tools?.find((item) => item.name === "update_task");
    expect(adminTool?.inputSchema.properties?.projectId).toBeTruthy();
    expect(adminTool?.inputSchema.properties?.status).toBeTruthy();
    expect(adminTool?.inputSchema.required).toContain("taskId");
    expect(adminTool?.inputSchema.required).not.toContain("reason");
    const adminPatch = await agent(desk, admin, "PATCH", `/api/agent/v1/tasks/${taskId}`, { title: "管理员改了", nextAction: "继续", status: "blocked" });
    expect(adminPatch.status).toBe(200);
    const adminBody = (await adminPatch.json()) as { task: { title: string; nextAction: string; status: string } };
    expect(adminBody.task).toMatchObject({ title: "管理员改了", nextAction: "继续", status: "blocked" });
    expect(desk.store.collaboration.listComments(taskId).some((item) => item.body.includes("[需求正文变更]"))).toBe(false);

    const humanPatch = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { title: "人改了" });
    expect(humanPatch.status).toBe(200);
    expect(((await humanPatch.json()) as { task: { title: string } }).task.title).toBe("人改了");
    expect(desk.store.collaboration.listActivity(taskId).some((item) => item.kind === "task_content_updated")).toBe(false);
  });

  it("lets the open run edit the requirement text, rejects everything else, and shows the new text downstream", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, connectionId);
    const templateId = await makeTemplate(desk, auth, [
      { ...stage("评审", 0), allowAgentEditTask: true },
      stage("开发", 1),
    ]);
    const taskId = await makeTask(desk, auth, projectId, "旧标题", templateId, "旧说明", "旧验收");
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const first = session.creates.at(-1)?.options;
    const token = first?.env?.FOLIO_TOKEN ?? "";
    const view = toolPayload(await mcp(desk, token, "tools/call", { name: "get_task_context", arguments: { mode: "stage" } }));
    expect(view).toMatchObject({ rules: {
      folioMcpInjected: true,
      canEditTask: true, editableFields: ["title", "description", "acceptanceCriteria"],
      editGuidance: expect.stringMatching(/update_task.*reason is required.*recorded automatically/),
    } });
    expect(preapproved(first)).toContain("update_task");
    const listed = await mcp(desk, token, "tools/list", {});
    const tool = listed.result?.tools?.find((item) => item.name === "update_task");
    expect(tool?.inputSchema.type).toBe("object");
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual(["acceptanceCriteria", "description", "reason", "taskId", "title"]);
    expect(tool?.inputSchema.required).toEqual(["reason"]);
    assertFlatSchema(tool?.inputSchema);

    const updated = await mcp(desk, token, "tools/call", {
      name: "update_task",
      arguments: { title: "新标题", description: "", acceptanceCriteria: "新验收", reason: "评审定稿" },
    });
    expect(updated.result?.isError).not.toBe(true);
    const payload = toolPayload(updated) as { changedFields: string[]; revisionCommentId: string; task: { title: string; description: string; acceptanceCriteria: string } };
    expect(payload.changedFields).toEqual(["title", "description", "acceptanceCriteria"]);
    expect(payload.task).toMatchObject({ title: "新标题", description: "", acceptanceCriteria: "新验收" });
    const comment = desk.store.collaboration.getComment(payload.revisionCommentId);
    expect(comment?.actor_type).toBe("agent");
    expect(comment?.stage_run_id).toBe(desk.store.tasks.getTask(taskId)?.current_run_id);
    expect(comment?.body).toContain("[需求正文变更] 原因：评审定稿");
    expect(comment?.body).toContain("改前：\n旧说明");
    expect(comment?.body).toContain("改后：\n（空）");
    expect(desk.store.collaboration.listActivity(taskId).some((item) => item.kind === "task_content_updated" && item.body.includes("评审定稿"))).toBe(true);
    const context = toolPayload(await mcp(desk, token, "tools/call", { name: "get_task_context", arguments: {} })) as { task: { title: string; description: string; acceptanceCriteria: string } };
    expect(context.task).toMatchObject({ title: "新标题", description: "", acceptanceCriteria: "新验收" });

    const rest = await agent(desk, token, "PATCH", `/api/agent/v1/tasks/${taskId}`, { description: "补上说明", reason: "补描述" });
    expect(rest.status).toBe(200);
    expect(((await rest.json()) as { changedFields: string[] }).changedFields).toEqual(["description"]);
    const delivered = await mcp(desk, token, "tools/call", { name: "deliver_stage", arguments: { summary: "定稿完成" } });
    expect(delivered.result?.isError).not.toBe(true);
    const nextToken = session.creates.at(-1)!.options.env!.FOLIO_TOKEN!;
    const nextView = toolPayload(await mcp(desk, nextToken, "tools/call", { name: "get_task_context", arguments: { mode: "stage" } }));
    expect(nextView).toMatchObject({
      task: { title: "新标题", description: "补上说明", acceptanceCriteria: "新验收" },
      currentStage: { allowAgentEditTask: false },
      rules: { folioMcpInjected: true, canEditTask: false, editableFields: [], editGuidance: null },
    });

    const closed = new FakeSession();
    closed.holdWaits = true;
    const quiet = await boot(closed);
    const quietAuth = await login(quiet.app, quiet.passphrase);
    const quietConnection = await connect(quiet, quietAuth, false);
    const quietProject = await makeProject(quiet, quietAuth, quietConnection);
    const quietTemplate = await makeTemplate(quiet, quietAuth, [{ ...stage("评审", 0), allowAgentEditTask: true }]);
    const quietTask = await makeTask(quiet, quietAuth, quietProject, "不注入", quietTemplate, "说明", "验收");
    expect((await json(quiet, quietAuth, "POST", `/api/tasks/${quietTask}/start`, {})).status).toBe(200);
    const quietOptions = closed.creates.at(-1)?.options;
    expect(quietOptions?.mcpServers).toBeUndefined();
    expect(quietOptions?.toolPolicy).toBeUndefined();
    expect(quietOptions?.env?.FOLIO_TOKEN).toBeUndefined();
    expect(quietOptions?.prompt).not.toContain("update_task");
    const quietAdmin = await issueToken(quiet, quietAuth, "不注入首读");
    const quietRead = await agent(quiet, quietAdmin, "GET", `/api/agent/v1/tasks/${quietTask}/context?mode=stage`);
    expect(quietRead.status).toBe(200);
    const quietView = await quietRead.json() as {
      currentStage: { allowAgentEditTask: boolean };
      rules: { folioMcpInjected: boolean; canEditTask: boolean; editableFields: string[]; editGuidance: string | null };
    };
    expect(quietView.currentStage.allowAgentEditTask).toBe(true);
    expect(quietView.rules).toMatchObject({ folioMcpInjected: false, canEditTask: false, editableFields: [] });
    expect(quietView.rules.editGuidance).toMatch(/did not inject a stage token/i);
    expect(quietView.rules.editGuidance).not.toMatch(/Use the current stage token/);
    expect(quietView.rules.editGuidance).not.toMatch(/\p{Script=Han}/u);
  });

  it("rejects malformed, unchanged, foreign, and stale edits without writing a trail", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, connectionId);
    const templateId = await makeTemplate(desk, auth, [{ ...stage("评审", 0), allowAgentEditTask: true }, stage("开发", 1)]);
    const taskId = await makeTask(desk, auth, projectId, "旧标题", templateId, "旧说明", "旧验收");
    const otherId = await makeTask(desk, auth, projectId, "另一张", templateId, "别的", "别的验收");
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const token = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const runId = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    const unchangedAt = desk.store.tasks.getTask(taskId)?.updated_at;

    const cases: Array<Record<string, unknown>> = [
      { title: "新标题" },
      { title: "新标题", reason: "   " },
      { title: "新标题", reason: "长".repeat(2001) },
      { reason: "只有原因" },
      { title: "旧标题", reason: "没变" },
      { title: "", reason: "空标题" },
      { title: "标".repeat(161), reason: "标题太长" },
      { description: "说".repeat(20001), reason: "说明太长" },
      { acceptanceCriteria: "验".repeat(4001), reason: "验收太长" },
      { title: null, reason: "空值" },
      { title: 1, reason: "数字" },
      { description: ["不是文字"], reason: "数组" },
    ];
    for (const arguments_ of cases) {
      const called = await mcp(desk, token, "tools/call", { name: "update_task", arguments: arguments_ });
      expect(toolError(called).status).toBe(400);
    }
    expect(toolError(await mcp(desk, token, "tools/call", { name: "update_task", arguments: { title: "旧标题", reason: "没变" } })).code).toBe("no_change");
    for (const key of ["status", "projectId", "ownerType", "ownerName", "ownerAgentKey", "reviewerName", "nextAction", "externalRef", "taskStages", "priority"]) {
      const called = await mcp(desk, token, "tools/call", { name: "update_task", arguments: { title: "新标题", reason: "越权", [key]: "x" } });
      expect(toolError(called)).toMatchObject({ status: 403, code: "forbidden_field" });
      expect(toolError(called).message).toContain(key);
    }
    const priorityRest = await agent(desk, token, "PATCH", `/api/agent/v1/tasks/${taskId}`, { priority: "urgent", reason: "越权" });
    expect(priorityRest.status).toBe(403);
    expect(((await priorityRest.json()) as { error: { code: string } }).error.code).toBe("forbidden_field");
    expect(desk.store.tasks.getTask(taskId)?.priority).toBe("none");
    expect(toolError(await mcp(desk, token, "tools/call", { name: "update_task", arguments: { taskId: otherId, title: "跨任务", reason: "不行" } })).code).toBe("forbidden");
    const cross = await agent(desk, token, "PATCH", `/api/agent/v1/tasks/${otherId}`, { title: "跨任务", reason: "不行", status: "done" });
    expect(cross.status).toBe(403);
    expect(((await cross.json()) as { error: { code: string } }).error.code).toBe("forbidden");
    expect(desk.store.tasks.getTask(taskId)?.updated_at).toBe(unchangedAt);
    expect(desk.store.collaboration.listComments(taskId)).toHaveLength(0);

    desk.store.auth.revokeRunTokens(runId, new Date().toISOString());
    const revoked = await mcpResponse(desk, token, "tools/call", { name: "update_task", arguments: { title: "吊销后", reason: "晚了" } });
    expect(revoked.status).toBe(401);
  });

  it("keeps the full before and after text, including a second edit and the downstream preview", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, connectionId);
    const templateId = await makeTemplate(desk, auth, [
      { ...stage("评审", 0), allowAgentEditTask: true },
      stage("开发", 1),
    ]);
    const before = `${"甲".repeat(5000)}BEFORE-END`;
    const after = `${"乙".repeat(5000)}AFTER-END`;
    const taskId = await makeTask(desk, auth, projectId, "原稿标题", templateId, before, "验收");
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const token = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const runId = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    const first = toolPayload(await mcp(desk, token, "tools/call", {
      name: "update_task",
      arguments: { description: after, reason: "换成定稿" },
    })) as { revisionCommentId: string; changedFields: string[] };
    expect(first.changedFields).toEqual(["description"]);
    const comment = desk.store.collaboration.getComment(first.revisionCommentId);
    expect(comment?.body.startsWith("[需求正文变更] 原因：换成定稿")).toBe(true);
    expect(comment?.body).toContain(before);
    expect(comment?.body).toContain(after);
    expect(comment?.body).not.toContain("【标题】");
    expect(comment?.body).not.toContain("【验收标准】");
    const detail = await json(desk, auth, "GET", `/api/tasks/${taskId}`);
    const detailBody = (await detail.json()) as { comments: Array<{ id: string; body: string }> };
    expect(detailBody.comments.find((item) => item.id === first.revisionCommentId)?.body).toBe(comment?.body);
    const full = toolPayload(await mcp(desk, token, "tools/call", {
      name: "get_task_comments",
      arguments: { commentId: first.revisionCommentId },
    })) as { comment: { body: string } };
    expect(full.comment.body).toBe(comment?.body);

    const second = toolPayload(await mcp(desk, token, "tools/call", {
      name: "update_task",
      arguments: { title: "定稿标题", reason: "改标题" },
    })) as { revisionCommentId: string };
    const secondBody = desk.store.collaboration.getComment(second.revisionCommentId)?.body ?? "";
    expect(secondBody).toContain("改前：\n原稿标题");
    expect(secondBody).toContain("改后：\n定稿标题");
    expect(secondBody).not.toContain("BEFORE-END");
    expect(desk.store.collaboration.listComments(taskId)).toHaveLength(2);
    expect(desk.store.collaboration.listActivity(taskId).filter((item) => item.kind === "task_content_updated")).toHaveLength(2);

    expect((await mcp(desk, token, "tools/call", { name: "deliver_stage", arguments: { summary: "交付" } })).result?.isError).not.toBe(true);
    const nextToken = session.creates.at(-1)!.options.env!.FOLIO_TOKEN!;
    const nextView = toolPayload(await mcp(desk, nextToken, "tools/call", { name: "get_task_context", arguments: { mode: "stage" } }));
    expect(nextView).toMatchObject({ task: { title: "定稿标题", description: after }, historySummary: { commentsTotal: 2 } });
    expect(JSON.stringify(nextView)).not.toMatch(/\[需求正文变更\]|BEFORE-END/);
    expect(desk.store.runs.getStageRun(runId)?.status).toBe("delivered");
    const finished = await mcpResponse(desk, token, "tools/call", { name: "update_task", arguments: { title: "结束后", reason: "晚了" } });
    const finishedBody = await finished.json() as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
    expect(finished.status === 401 || toolError(finishedBody).status === 401).toBe(true);
  });
});

function columnDefault(store: FolioStore, table: "workflow_stages" | "task_stages"): number | undefined {
  const columns = store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; dflt_value: string | null }>;
  return Number(columns.find((column) => column.name === "allow_agent_edit_task")?.dflt_value);
}

function snapshot(desk: OpenedFolio, taskId: string) {
  const task = desk.store.tasks.getTask(taskId);
  return {
    title: task?.title,
    description: task?.description,
    acceptance: task?.acceptance_criteria,
    updatedAt: task?.updated_at,
    comments: desk.store.collaboration.listComments(taskId).length,
  };
}

function preapproved(options: { toolPolicy?: unknown } | undefined): string[] {
  const policy = options?.toolPolicy as { preapproved?: Array<{ tool?: string }> } | undefined;
  return (policy?.preapproved ?? []).map((item) => item.tool ?? "");
}

function assertFlatSchema(value: unknown): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) assertFlatSchema(item);
    return;
  }
  const record = value as Record<string, unknown>;
  for (const key of ["oneOf", "anyOf", "allOf", "not"]) expect(record[key]).toBeUndefined();
  for (const item of Object.values(record)) assertFlatSchema(item);
}

function stage(name: string, position: number) {
  return {
    name,
    kind: "agent" as const,
    position,
    modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
    autoAdvance: true,
  };
}

async function boot(session: FakeSession): Promise<OpenedFolio & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-edit-task-"));
  const dataDir = path.join(root, "desk");
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
  );
  const passphrase = fixturePassphrase(desk.store);
  const openedDesk = { ...desk, root, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }, inject = true): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws", injectFolioMcp: inject });
  expect(created.status).toBe(201);
  const id = ((await created.json()) as { connection: { id: string } }).connection.id;
  expect((await json(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, connectionId: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/projects", { name: "案牍", defaultConnectionId: connectionId, defaultCwd: "/work/app" });
  expect(response.status).toBe(201);
  return ((await response.json()) as { project: { id: string } }).project.id;
}

async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, stages: unknown[]): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/templates", { name: `模板-${Math.random()}`, stages, catalogConnectionId: catalogConnectionFor(desk.store) });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
}

async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string, description = "", acceptanceCriteria = ""): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", { projectId, title, templateId, description, acceptanceCriteria });
  expect(response.status).toBe(201);
  return ((await response.json()) as { task: { id: string } }).task.id;
}

async function issueToken(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string): Promise<string> {
  const token = await json(desk, auth, "POST", "/api/tokens", { name });
  expect(token.status).toBe(201);
  return ((await token.json()) as { secret: string }).secret;
}

function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(withStoredVersion(desk.store, method, pathname, body)) }),
  })));
}

function agent(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

async function mcp(desk: OpenedFolio, token: string, method: string, params: unknown) {
  const response = await mcpResponse(desk, token, method, params);
  return response.json() as Promise<{
    result?: {
      isError?: boolean;
      tools?: Array<{ name: string; inputSchema: { type?: string; properties?: Record<string, unknown>; required?: string[] } }>;
      content?: Array<{ text?: string }>;
    };
  }>;
}

function mcpResponse(desk: OpenedFolio, token: string, method: string, params: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }));
}

function toolPayload(body: { result?: { content?: Array<{ text?: string }> } }): unknown {
  return JSON.parse(body.result?.content?.[0]?.text ?? "{}") as unknown;
}

function toolError(body: { result?: { isError?: boolean; content?: Array<{ text?: string }> } }): { status: number; code: string; message: string } {
  return toolPayload(body) as { status: number; code: string; message: string };
}

const OLD_STAGE_SCHEMA = `
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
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
  template_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('agent', 'human_only', 'delay')),
  prompt_template TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  owner_type TEXT NOT NULL,
  owner_name TEXT NOT NULL,
  reviewer_name TEXT NOT NULL,
  next_action TEXT NOT NULL DEFAULT '',
  acceptance_criteria TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE task_stages (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('agent', 'human_only', 'delay')),
  prompt_template TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;
