import { afterEach, describe, expect, it, vi } from "vitest";
import { HUMAN_ACTOR_NAME } from "@shared/human-identity.js";
import type { ScheduleRecordRaw, ScheduleRunRaw } from "../server/paseo/schedule-session.js";
import type { OpenedFolio } from "../server/open.js";
import { type FolioStore } from "../server/store/index.js";
import { STANDARD_TEMPLATE_ID, type WorkflowStageInput } from "../server/store/templates.js";
import { insertSpawnedChildren } from "../server/domain/child-tasks.js";
import { ingestExternalEvent } from "../server/domain/events.js";
import { buildTaskRow } from "../server/domain/tasks/factory.js";
import type { WorkflowEngine } from "../server/domain/workflow/engine.js";
import { authed, boot, cleanup, FakeSession, login } from "./helpers.js";

const STAMP = "2026-08-15T03:04:05.000Z";
const EARLIER = "2026-08-15T02:14:05.000Z";

const TASK_COLUMNS = [
  "id",
  "project_id",
  "title",
  "description",
  "status",
  "priority",
  "task_type_id",
  "owner_type",
  "owner_name",
  "owner_agent_key",
  "reviewer_name",
  "next_action",
  "acceptance_criteria",
  "acceptance_checklist_revision",
  "template_id",
  "archive_agent_on_stage_deliver",
  "archive_workspace_on_workflow_complete",
  "reuse_stage_agent",
  "current_stage_id",
  "workflow_state",
  "completed_at",
  "closed_at",
  "closed_by",
  "close_reason",
  "pending_stage_rejection_json",
  "max_rejects",
  "reject_limit_prompt",
  "external_ref",
  "external_url",
  "external_source_id",
  "worktree_enabled",
  "worktree_base",
  "worktree_frozen",
  "created_at",
  "updated_at",
  "current_run_id",
  "external_namespace",
  "auto_reject_count",
  "auto_reject_source_stage_id",
  "next_comment_seq",
  "external_namespace_archived",
  "resource_template_id",
  "slot_wait_seq",
  "slot_continuation",
] as const;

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

describe("task row persistence", () => {
  it("stores every default column when a person creates a task with only a title", async () => {
    const desk = await open();
    const auth = await login(desk.app, desk.passphrase);
    const projectId = await createProject(desk, auth, "行工厂");
    const id = await createHumanTask(desk, auth, { projectId, title: "只写标题" });
    expectStored(desk.store, id, fresh({
      id,
      project_id: projectId,
      title: "只写标题",
      owner_name: HUMAN_ACTOR_NAME,
      reviewer_name: HUMAN_ACTOR_NAME,
    }));
  });

  it("stores explicit human create fields without binding the preferred template", async () => {
    const desk = await open();
    const auth = await login(desk.app, desk.passphrase);
    const projectId = await createProject(desk, auth, "行工厂");
    insertTemplate(desk.store, "tpl_pref", { max_rejects: 9, reject_limit_prompt: "不要套用" });
    const id = await createHumanTask(desk, auth, {
      projectId,
      title: "写全的任务",
      description: "说明正文",
      status: "blocked",
      priority: "high",
      ownerName: "记录员",
      reviewerName: "验收人",
      nextAction: "先看字段",
      acceptanceCriteria: "每一列都对",
      templateId: "tpl_pref",
      worktreeEnabled: false,
      worktreeBase: "/repo/base",
    });
    expectStored(desk.store, id, fresh({
      id,
      project_id: projectId,
      title: "写全的任务",
      description: "说明正文",
      status: "blocked",
      priority: "high",
      owner_name: "记录员",
      reviewer_name: "验收人",
      next_action: "先看字段",
      acceptance_criteria: "每一列都对",
      template_id: "tpl_pref",
      resource_template_id: null,
      max_rejects: 3,
      reject_limit_prompt: "",
      worktree_enabled: 0,
      worktree_base: "/repo/base",
    }));
    expect(desk.store.workflow.taskHasStages(id)).toBe(false);
  });

  it("stores every default column when an admin token creates a task with only a title", async () => {
    const desk = await open();
    const auth = await login(desk.app, desk.passphrase);
    const projectId = await createProject(desk, auth, "行工厂");
    const token = await issueAdmin(desk, auth, "管家");
    const id = await createAdminTask(desk, token, { projectId, title: "管理端只写标题" });
    expectStored(desk.store, id, fresh({
      id,
      project_id: projectId,
      title: "管理端只写标题",
      owner_name: "管家",
      reviewer_name: "管家",
    }));
  });

  it("stores explicit admin create fields without binding the preferred template", async () => {
    const desk = await open();
    const auth = await login(desk.app, desk.passphrase);
    const projectId = await createProject(desk, auth, "行工厂");
    insertTemplate(desk.store, "tpl_admin", { max_rejects: 8, reject_limit_prompt: "管理端不套用" });
    const token = await issueAdmin(desk, auth, "管家");
    const id = await createAdminTask(desk, token, {
      projectId,
      title: "管理端写全",
      description: "管理说明",
      priority: "medium",
      ownerName: "代理主人",
      reviewerName: "代理验收",
      nextAction: "核对管理入口",
      acceptanceCriteria: "列值与人入口一致",
      templateId: "tpl_admin",
      worktreeEnabled: true,
      worktreeBase: "/admin/base",
    });
    expectStored(desk.store, id, fresh({
      id,
      project_id: projectId,
      title: "管理端写全",
      description: "管理说明",
      priority: "medium",
      owner_name: "代理主人",
      reviewer_name: "代理验收",
      next_action: "核对管理入口",
      acceptance_criteria: "列值与人入口一致",
      template_id: "tpl_admin",
      resource_template_id: null,
      max_rejects: 3,
      worktree_enabled: 1,
      worktree_base: "/admin/base",
    }));
    expect(desk.store.workflow.taskHasStages(id)).toBe(false);
  });

  it("stores an inbound event as a fresh task and ignores the event priority", async () => {
    const desk = await open();
    const auth = await login(desk.app, desk.passphrase);
    const projectId = await createProject(desk, auth, "事件项目");
    desk.store.settings.setSetting("human_name", "事件负责人");
    const engine = { startWorkflow: async () => undefined } as unknown as WorkflowEngine;
    const created = await ingestExternalEvent(desk.store, engine, {
      sourceId: null,
      sourceType: "github",
      externalKey: "folio#9",
      deliveryId: "del-1",
      eventType: "issue.opened",
      title: "外部来的任务",
      body: "事件正文",
      externalUrl: "https://example.com/issues/9",
      author: "",
      labels: [],
      priority: "urgent",
      projectId,
      templateId: null,
      autoStart: false,
      payload: {},
    });
    const id = created.task?.id;
    if (!id) throw new Error("missing ingested task");
    expectStored(desk.store, id, fresh({
      id,
      project_id: projectId,
      title: "外部来的任务",
      description: "事件正文",
      owner_name: "事件负责人",
      reviewer_name: "事件负责人",
      priority: "none",
      external_ref: "github:folio#9",
      external_url: "https://example.com/issues/9",
      external_namespace: "direct:github",
    }));
  });

  it("stores a spawned child with inherited owners and template policy applied on top", async () => {
    const desk = await open();
    const auth = await login(desk.app, desk.passphrase);
    const projectId = await createProject(desk, auth, "父项目");
    const parentId = await createHumanTask(desk, auth, { projectId, title: "父任务" });
    desk.store.tasks.updateTask(parentId, {
      owner_type: "agent",
      owner_name: "代理甲",
      owner_agent_key: "key-1",
      reviewer_name: "复核人",
      updated_at: STAMP,
    });
    insertTemplate(desk.store, "tpl_child_row", {
      max_rejects: 7,
      reject_limit_prompt: "到此停止",
      archive_agent_on_stage_deliver: 1,
      archive_workspace_on_workflow_complete: 1,
      reuse_stage_agent: 1,
    });
    desk.store.transaction(() => desk.store.workflow.bindTaskTemplate(parentId, "tpl_child_row", STAMP));
    const stage = desk.store.workflow.listTaskStages(parentId)[0];
    if (!stage) throw new Error("missing parent stage");
    desk.store.runs.insertStageRun({
      id: "run_parent",
      task_id: parentId,
      task_stage_id: stage.id,
      attempt: 1,
      kind: "agent",
      status: "running",
      connection_id: null,
      paseo_agent_id: null,
      paseo_agent_title: null,
      paseo_workspace_id: null,
      paseo_endpoint_generation: null,
      provider: null,
      candidate_index: 0,
      fallback_history_json: "[]",
      spawn_nonce: null,
      unreconciled_nonce: null,
      pending_switch_json: null,
      cwd: null,
      wake_at: null,
      delivery_summary: null,
      delivered_by: null,
      last_message: null,
      error: null,
      started_at: STAMP,
      finished_at: null,
      updated_at: STAMP,
      auto_reject_parked: 0,
    });
    const parent = desk.store.tasks.getTask(parentId);
    if (!parent) throw new Error("missing parent");
    const spawned = insertSpawnedChildren(
      desk.store,
      parent,
      stage,
      "run_parent",
      "阶段代理",
      [{ title: "子任务", description: "需要跟进", templateId: "tpl_child_row", waitForCompletion: false }],
      [],
      STAMP,
    );
    const id = spawned.ids[0];
    if (!id) throw new Error("missing child");
    expectStored(desk.store, id, fresh({
      id,
      project_id: projectId,
      title: "子任务",
      description: "需要跟进",
      owner_type: "agent",
      owner_name: "代理甲",
      owner_agent_key: "key-1",
      reviewer_name: "复核人",
      template_id: "tpl_child_row",
      resource_template_id: "tpl_child_row",
      archive_agent_on_stage_deliver: 1,
      archive_workspace_on_workflow_complete: 1,
      reuse_stage_agent: 1,
      max_rejects: 7,
      reject_limit_prompt: "到此停止",
    }));
  });

  it("stores the setup task with reuse enabled and worktree disabled", async () => {
    const desk = await open();
    const auth = await login(desk.app, desk.passphrase);
    const response = await post(desk, auth, "/api/setup-task", { autoStart: false, reuseExisting: false });
    expect(response.status).toBe(201);
    const id = (await response.json() as { task: { id: string } }).task.id;
    expectStored(desk.store, id, fresh({
      id,
      project_id: "prj_folio_task",
      title: "分析历史会话并拟定流程模板",
      description: [
        "这张任务按下面的范围只读分析你在 Paseo 上的历史会话，归纳常交给 Agent 的工作以及审查和验收习惯，并提交一份可勾选的流程模板方案。本次不提议也不创建项目，确认前不会创建或修改任何流程。",
        "",
        "读取范围（可直接改正文；分析阶段不能改这段）：",
        "- 允许读取历史会话：是",
        "- 宿主机：全部已连接宿主机",
        "- 时间范围：最近 30 天",
        "- 读取会话正文：否",
        "- 排除项目或目录：无",
      ].join("\n"),
      owner_name: HUMAN_ACTOR_NAME,
      reviewer_name: HUMAN_ACTOR_NAME,
      next_action: "确认读取范围后开始分析流程模板。",
      acceptance_criteria: "评论写清实际读取范围、主要工作习惯，以及每个建议流程模板的理由。只有你在页面上确认后才会创建流程，不会创建项目。",
      reuse_stage_agent: 1,
      worktree_enabled: 0,
    }));
    expect(desk.store.tasks.getTask(id)?.workflow_state).toBe("idle");
  });

  it("stores a schedule import as an unstarted backlog task", async () => {
    const session = new FakeSession();
    const desk = await open(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth, "早报机");
    session.schedules.push(scheduleWith(succeededRun()));
    const projectId = await createProject(desk, auth, "跟进项目");
    const preview = await readPreview(desk, auth, connectionId);
    const created = await confirm(desk, auth, connectionId, {
      projectId,
      title: "跟进登录页",
      previewToken: preview.previewToken,
    });
    expect(created.status).toBe(201);
    const id = (await created.json() as { task: { id: string } }).task.id;
    expectStored(desk.store, id, fresh({
      id,
      project_id: projectId,
      title: "跟进登录页",
      description: preview.draft.description,
      owner_name: HUMAN_ACTOR_NAME,
      reviewer_name: HUMAN_ACTOR_NAME,
      external_ref: `paseo-schedule:${encodeURIComponent(connectionId)}/${encodeURIComponent("sch_morning")}/${encodeURIComponent("run_ok")}`,
    }));
    expect(desk.store.workflow.taskHasStages(id)).toBe(false);
  });

  it("stores every demo seed task column", async () => {
    const desk = await open(undefined, true);
    const projects = desk.store.tasks.listProjects();
    const folio = projects.find((project) => project.name === "Folio");
    const samples = projects.find((project) => project.name === "示例 · 对外账号");
    if (!folio || !samples) throw new Error("missing demo projects");
    const tasks = desk.store.db.prepare("SELECT * FROM tasks").all() as Array<Record<string, unknown>>;
    expect(tasks.map((task) => task.title).sort()).toEqual([
      "抖音选题表只作为示例",
      "给受信任的客户端签发管理令牌",
      "核对空状态是否会假装有代理在线",
      "权限请求留在 Paseo 里处理",
      "把标准研发流程挂到任务详情上",
      "整理一条 X 时间线周报的格式",
    ].sort());
    const byTitle = new Map(tasks.map((task) => [task.title, task]));
    const sources = desk.store.db.prepare("SELECT id FROM event_sources").all() as Array<{ id: string }>;
    expect(sources).toHaveLength(1);
    const sourceId = sources[0]!.id;
    const flow = byTitle.get("把标准研发流程挂到任务详情上");
    if (!flow || typeof flow.id !== "string") throw new Error("missing flow task");
    const humanStage = desk.store.workflow.listTaskStages(flow.id).find((stage) => stage.kind === "human_only");
    const humanRun = desk.store.runs.listStageRuns(flow.id).find((run) => run.kind === "human_only");
    if (!humanStage || !humanRun) throw new Error("missing demo human stage");

    expect(byTitle.get("核对空状态是否会假装有代理在线")).toEqual(demoTask(folio.id, {
      id: byTitle.get("核对空状态是否会假装有代理在线")!.id,
      title: "核对空状态是否会假装有代理在线",
      description: "断开 Paseo 时，代理目录应该是干净的空状态，不能填示例会话。",
      status: "awaiting_review",
      owner_name: "记录员",
      next_action: "打开代理页，确认没有伪造的实时活动。",
      acceptance_criteria: "未连接时目录为空，并写明这不是实时心跳。人验收后才算完成。",
      created_at: EARLIER,
      updated_at: STAMP,
    }));
    expect(byTitle.get("权限请求留在 Paseo 里处理")).toEqual(demoTask(folio.id, {
      id: byTitle.get("权限请求留在 Paseo 里处理")!.id,
      title: "权限请求留在 Paseo 里处理",
      description: "代理碰到工具权限时，Folio 只标出需要人处理，不代为同意。",
      status: "blocked",
      next_action: "到 Paseo 里批准或拒绝。",
      acceptance_criteria: "没有任何自动同意。",
      created_at: EARLIER,
      updated_at: STAMP,
    }));
    expect(byTitle.get("给受信任的客户端签发管理令牌")).toEqual(demoTask(folio.id, {
      id: byTitle.get("给受信任的客户端签发管理令牌")!.id,
      title: "给受信任的客户端签发管理令牌",
      description: "命名客户端令牌可管理全局并代过纯人工阶段，操作以令牌名署名。",
      owner_name: "记录员",
      next_action: "在宿主机的令牌页查看权限说明，只向完全信任的客户端签发。",
      acceptance_criteria: "令牌明文只显示一次；无流程任务仍只能由人验收。",
      created_at: EARLIER,
      updated_at: EARLIER,
    }));
    expect(byTitle.get("整理一条 X 时间线周报的格式")).toEqual(demoTask(samples.id, {
      id: byTitle.get("整理一条 X 时间线周报的格式")!.id,
      title: "整理一条 X 时间线周报的格式",
      description: "示例任务。Folio 不连接 X，也不发帖。",
      next_action: "先写验收标准，再决定要不要派给某个本机代理。",
      acceptance_criteria: "只约定格式，不包含发布动作。",
      created_at: EARLIER,
      updated_at: EARLIER,
    }));
    expect(byTitle.get("抖音选题表只作为示例")).toEqual(demoTask(samples.id, {
      id: byTitle.get("抖音选题表只作为示例")!.id,
      title: "抖音选题表只作为示例",
      description: "用来确认示例项目和真实项目可以同时出现在看板上。",
      status: "done",
      next_action: "",
      acceptance_criteria: "界面上能看出这是示例，而不是写死的业务。",
      completed_at: EARLIER,
      created_at: EARLIER,
      updated_at: EARLIER,
    }));
    expect(flow).toEqual(demoTask(folio.id, {
      id: flow.id,
      next_comment_seq: 2,
      title: "把标准研发流程挂到任务详情上",
      description: "示例流程停在最后的人工验收，前面几次运行只为看进度条和模型切换记录。",
      status: "awaiting_review",
      next_action: "看进度条，通过或打回最后一段。",
      acceptance_criteria: "人点过人工验收之后才算完成。",
      template_id: STANDARD_TEMPLATE_ID,
      resource_template_id: STANDARD_TEMPLATE_ID,
      reuse_stage_agent: 1,
      current_stage_id: humanStage.id,
      workflow_state: "waiting_human",
      current_run_id: humanRun.id,
      external_ref: "github:github:example/folio#128",
      external_url: "https://github.com/example/folio/pull/128",
      external_source_id: sourceId,
      external_namespace: `src:${sourceId}`,
      created_at: EARLIER,
      updated_at: STAMP,
    }));
    expect((desk.store.db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>).map((column) => column.name)).toEqual([...TASK_COLUMNS]);
  });
});

describe("buildTaskRow", () => {
  const required = {
    id: "tsk_row",
    project_id: "prj_row",
    title: "标题",
    owner_name: "甲",
    reviewer_name: "乙",
    created_at: STAMP,
    updated_at: STAMP,
  };

  it("fills every create default", () => {
    expect(buildTaskRow(required)).toEqual({
      ...required,
      description: "",
      status: "backlog",
      priority: "none",
      owner_type: "human",
      owner_agent_key: null,
      next_action: "",
      acceptance_criteria: "",
      acceptance_checklist_revision: 0,
      template_id: null,
      archive_agent_on_stage_deliver: 0,
      archive_workspace_on_workflow_complete: 0,
      reuse_stage_agent: 0,
      current_stage_id: null,
      workflow_state: "idle",
      completed_at: null,
      closed_at: null,
      closed_by: null,
      close_reason: null,
      external_ref: null,
      external_url: "",
      external_source_id: null,
      external_namespace: null,
      external_namespace_archived: null,
      current_run_id: null,
      max_rejects: 3,
      reject_limit_prompt: "",
      auto_reject_count: 0,
      auto_reject_source_stage_id: null,
      worktree_enabled: null,
      worktree_base: null,
      worktree_frozen: 0,
      task_type_id: null,
    });
  });

  it("keeps explicit overrides, including zero and an empty string", () => {
    expect(buildTaskRow({
      ...required,
      description: "",
      status: "done",
      priority: "high",
      owner_type: "agent",
      owner_agent_key: "key-1",
      next_action: "下一步",
      acceptance_criteria: "验收",
      acceptance_checklist_revision: 2,
      template_id: "tpl_row",
      archive_agent_on_stage_deliver: 1,
      archive_workspace_on_workflow_complete: 1,
      reuse_stage_agent: 1,
      current_stage_id: "stg_row",
      workflow_state: "running",
      completed_at: STAMP,
      closed_at: STAMP,
      closed_by: "甲",
      close_reason: "关闭",
      external_ref: "github:1",
      external_url: "https://example.com/1",
      external_source_id: "src_row",
      external_namespace: "src:src_row",
      current_run_id: "run_row",
      max_rejects: 7,
      reject_limit_prompt: "到此停止",
      auto_reject_count: 0,
      auto_reject_source_stage_id: "stg_row",
      worktree_enabled: 0,
      worktree_base: "",
    })).toMatchObject({
      description: "",
      status: "done",
      priority: "high",
      owner_type: "agent",
      owner_agent_key: "key-1",
      auto_reject_count: 0,
      worktree_enabled: 0,
      worktree_base: "",
      completed_at: STAMP,
      template_id: "tpl_row",
    });
  });

  it("does not let undefined replace a default", () => {
    expect(buildTaskRow({
      ...required,
      description: undefined,
      status: undefined,
      priority: undefined,
      owner_type: undefined,
      owner_agent_key: undefined,
      auto_reject_count: undefined,
      worktree_enabled: undefined,
      template_id: undefined,
      external_url: undefined,
    })).toMatchObject({
      description: "",
      status: "backlog",
      priority: "none",
      owner_type: "human",
      owner_agent_key: null,
      auto_reject_count: 0,
      worktree_enabled: null,
      template_id: null,
      external_url: "",
    });
  });
});

function fresh(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    description: "",
    status: "backlog",
    priority: "none",
    owner_type: "human",
    owner_agent_key: null,
    next_action: "",
    acceptance_criteria: "",
    acceptance_checklist_revision: 0,
    template_id: null,
    archive_agent_on_stage_deliver: 0,
    archive_workspace_on_workflow_complete: 0,
    reuse_stage_agent: 0,
    current_stage_id: null,
    workflow_state: "idle",
    completed_at: null,
    closed_at: null,
    closed_by: null,
    close_reason: null,
    pending_stage_rejection_json: null,
    max_rejects: 3,
    reject_limit_prompt: "",
    external_ref: null,
    external_url: "",
    external_source_id: null,
    external_namespace: null,
    external_namespace_archived: null,
    worktree_enabled: null,
    worktree_base: null,
    worktree_frozen: 0,
    created_at: STAMP,
    updated_at: STAMP,
    current_run_id: null,
    auto_reject_count: 0,
    auto_reject_source_stage_id: null,
    next_comment_seq: 1,
    task_type_id: null,
    resource_template_id: null,
    slot_wait_seq: null,
    slot_continuation: 0,
    ...overrides,
  };
}

function demoTask(projectId: string, overrides: Record<string, unknown>): Record<string, unknown> {
  return fresh({
    project_id: projectId,
    owner_name: HUMAN_ACTOR_NAME,
    reviewer_name: HUMAN_ACTOR_NAME,
    ...overrides,
  });
}

function expectStored(store: FolioStore, id: string, expected: Record<string, unknown>): void {
  const columns = (store.db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>).map((column) => column.name);
  expect(columns).toEqual([...TASK_COLUMNS]);
  const row = store.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Record<string, unknown>;
  expect(row).toEqual(expected);
  expect(Object.keys(expected).sort()).toEqual([...columns].sort());
}

function insertTemplate(store: FolioStore, id: string, policy: {
  max_rejects: number;
  reject_limit_prompt: string;
  archive_agent_on_stage_deliver?: number;
  archive_workspace_on_workflow_complete?: number;
  reuse_stage_agent?: number;
}): void {
  const stage: WorkflowStageInput = {
    position: 0,
    name: "做",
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
  };
  store.templates.insertWorkflowTemplate({
    id,
    name: id,
    description: "",
    catalog_connection_id: null,
    max_rejects: policy.max_rejects,
    reject_limit_prompt: policy.reject_limit_prompt,
    archive_agent_on_stage_deliver: policy.archive_agent_on_stage_deliver ?? 0,
    archive_workspace_on_workflow_complete: policy.archive_workspace_on_workflow_complete ?? 0,
    reuse_stage_agent: policy.reuse_stage_agent ?? 0,
    created_at: STAMP,
    updated_at: STAMP,
  }, [stage]);
}

async function open(session?: FakeSession, demo = false) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(STAMP));
  const desk = await boot({ demo, session });
  opened.push(desk);
  return desk;
}

async function createProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string): Promise<string> {
  const response = await post(desk, auth, "/api/projects", { name });
  expect(response.status).toBe(201);
  return (await response.json() as { project: { id: string } }).project.id;
}

async function createHumanTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, body: Record<string, unknown>): Promise<string> {
  const response = await post(desk, auth, "/api/tasks", body);
  expect(response.status).toBe(201);
  return (await response.json() as { task: { id: string } }).task.id;
}

async function createAdminTask(desk: OpenedFolio, token: string, body: Record<string, unknown>): Promise<string> {
  const response = await desk.app.request("http://localhost/api/agent/v1/tasks", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(201);
  return (await response.json() as { task: { id: string } }).task.id;
}

async function issueAdmin(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string): Promise<string> {
  const response = await post(desk, auth, "/api/tokens", { name });
  expect(response.status).toBe(201);
  return (await response.json() as { secret: string }).secret;
}

function post(desk: OpenedFolio, auth: { cookie: string; csrf: string }, pathname: string, body: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method: "POST",
    body: JSON.stringify(body),
  })));
}

async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string): Promise<string> {
  const created = await post(desk, auth, "/api/connections", { name, url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const id = (await created.json() as { connection: { id: string } }).connection.id;
  expect((await post(desk, auth, `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function readPreview(desk: OpenedFolio, auth: { cookie: string; csrf: string }, connectionId: string) {
  const response = await desk.app.request(
    `http://localhost/api/connections/${connectionId}/schedules/sch_morning/runs/run_ok/task-preview`,
    authed(auth, { method: "GET" }),
  );
  expect(response.status).toBe(200);
  return response.json() as Promise<{ previewToken: string; draft: { description: string } }>;
}

function confirm(desk: OpenedFolio, auth: { cookie: string; csrf: string }, connectionId: string, body: Record<string, unknown>): Promise<Response> {
  return post(desk, auth, `/api/connections/${connectionId}/schedules/sch_morning/runs/run_ok/task`, body);
}

function succeededRun(): ScheduleRunRaw {
  return {
    id: "run_ok",
    scheduledFor: "2026-12-01T01:00:00.000Z",
    startedAt: "2026-12-01T01:00:01.000Z",
    endedAt: "2026-12-01T01:00:09.000Z",
    status: "succeeded",
    agentId: "agt_import",
    workspaceId: "ws_import",
    output: "发现登录页文案过期，需要跟进。",
    error: null,
  };
}

function scheduleWith(run: ScheduleRunRaw): ScheduleRecordRaw {
  return {
    id: "sch_morning",
    name: "早报",
    prompt: "汇总今天的变更",
    cadence: { type: "cron", expression: "0 9 * * *", timezone: "Asia/Shanghai" },
    target: { type: "agent", agentId: "agt_target" },
    status: "active",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    nextRunAt: null,
    lastRunAt: run.startedAt,
    pausedAt: null,
    expiresAt: null,
    maxRuns: null,
    runs: [run],
  };
}
