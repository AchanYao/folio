import { HUMAN_ACTOR_NAME } from "@shared/human-identity.js";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import { newId } from "./crypto.js";
import { type FolioStore } from "./store/index.js";
import { seedStandardWorkflowTemplate } from "./store/templates.js";
import { buildTaskRow } from "./domain/tasks/factory.js";

/** Example rows exist only for an explicit demo database. Never call this on the live store. */
export function seedDemoIfEmpty(store: FolioStore): void {
  if (store.settings.getSetting("demo_seeded") === "1") return;
  // The default project is not demo data. Seed when it is the only project, or the database is empty.
  if (store.tasks.listProjects().some((row) => row.id !== DEFAULT_PROJECT_ID)) {
    store.settings.setSetting("demo_seeded", "1");
    return;
  }
  store.transaction(() => {
  const now = new Date().toISOString();
  const earlier = new Date(Date.now() - 1000 * 60 * 50).toISOString();
  const desk: string = newId("prj");
  const samples: string = newId("prj");
  store.tasks.insertProject({
    id: desk,
    name: "Folio",
    summary: "把本机各个代理的工作收成可以验收的任务。",
    created_at: earlier,
    updated_at: now,
  });
  store.tasks.insertProject({
    id: samples,
    name: "示例 · 对外账号",
    summary: "只为看清界面。X 和抖音出现在这里，不是 Folio 的业务逻辑。",
    created_at: earlier,
    updated_at: earlier,
  });
  const review = newId("tsk");
  store.tasks.insertTask(buildTaskRow({
    id: review,
    project_id: desk,
    title: "核对空状态是否会假装有代理在线",
    description: "断开 Paseo 时，代理目录应该是干净的空状态，不能填示例会话。",
    status: "awaiting_review",
    owner_name: "记录员",
    reviewer_name: HUMAN_ACTOR_NAME,
    next_action: "打开代理页，确认没有伪造的实时活动。",
    acceptance_criteria: "未连接时目录为空，并写明这不是实时心跳。人验收后才算完成。",
    created_at: earlier,
    updated_at: now,
  }));
  store.collaboration.insertArtifact({
    id: newId("art"),
    task_id: review,
    label: "空状态说明",
    href: "https://paseo.sh/docs/sdk",
    created_by: "记录员",
    created_at: now,
  });
  store.collaboration.insertActivity({
    id: newId("act"),
    task_id: review,
    actor_type: "agent",
    actor_name: "记录员",
    kind: "submit",
    body: "已提交验收。运行时如果结束，也还要等人点通过。",
    created_at: now,
  });
  const blocked = newId("tsk");
  store.tasks.insertTask(buildTaskRow({
    id: blocked,
    project_id: desk,
    title: "权限请求留在 Paseo 里处理",
    description: "代理碰到工具权限时，Folio 只标出需要人处理，不代为同意。",
    status: "blocked",
    owner_name: HUMAN_ACTOR_NAME,
    reviewer_name: HUMAN_ACTOR_NAME,
    next_action: "到 Paseo 里批准或拒绝。",
    acceptance_criteria: "没有任何自动同意。",
    created_at: earlier,
    updated_at: now,
  }));
  store.collaboration.insertActivity({
    id: newId("act"),
    task_id: blocked,
    actor_type: "system",
    actor_name: "Folio",
    kind: "permission",
    body: "示例：真实连接后，Paseo 返回 permission 时任务会标成受阻。Folio 不会代为同意。",
    created_at: now,
  });
  store.tasks.insertTask(buildTaskRow({
    id: newId("tsk"),
    project_id: desk,
    title: "给受信任的客户端签发管理令牌",
    description: "命名客户端令牌可管理全局并代过纯人工阶段，操作以令牌名署名。",
    owner_name: "记录员",
    reviewer_name: HUMAN_ACTOR_NAME,
    next_action: "在宿主机的令牌页查看权限说明，只向完全信任的客户端签发。",
    acceptance_criteria: "令牌明文只显示一次；无流程任务仍只能由人验收。",
    created_at: earlier,
    updated_at: earlier,
  }));
  const weekly = newId("tsk");
  store.tasks.insertTask(buildTaskRow({
    id: weekly,
    project_id: samples,
    title: "整理一条 X 时间线周报的格式",
    description: "示例任务。Folio 不连接 X，也不发帖。",
    owner_name: HUMAN_ACTOR_NAME,
    reviewer_name: HUMAN_ACTOR_NAME,
    next_action: "先写验收标准，再决定要不要派给某个本机代理。",
    acceptance_criteria: "只约定格式，不包含发布动作。",
    created_at: earlier,
    updated_at: earlier,
  }));
  store.tasks.insertTask(buildTaskRow({
    id: newId("tsk"),
    project_id: samples,
    title: "抖音选题表只作为示例",
    description: "用来确认示例项目和真实项目可以同时出现在看板上。",
    status: "done",
    owner_name: HUMAN_ACTOR_NAME,
    reviewer_name: HUMAN_ACTOR_NAME,
    acceptance_criteria: "界面上能看出这是示例，而不是写死的业务。",
    created_at: earlier,
    updated_at: earlier,
    completed_at: earlier,
  }));
  const standard = seedStandardWorkflowTemplate(store.templates);
  const sourceId = newId("src");
  store.events.insertEventSource({
    id: sourceId,
    name: "GitHub 示例",
    source_type: "github",
    enabled: 1,
    default_project_id: desk,
    default_template_id: standard.id,
    auto_start: 0,
    routing_rules_json: JSON.stringify([{
      match: { eventTypes: ["mr.opened", "mr.updated"], labelsAny: ["folio"] },
      action: "create_or_update",
      projectId: desk,
      templateId: standard.id,
    }]),
    created_at: now,
    updated_at: now,
  });
  const flow = newId("tsk");
  store.workflow.insertTaskWithTemplate(buildTaskRow({
    id: flow,
    project_id: desk,
    title: "把标准研发流程挂到任务详情上",
    description: "示例流程停在最后的人工验收，前面几次运行只为看进度条和模型切换记录。",
    status: "awaiting_review",
    owner_name: HUMAN_ACTOR_NAME,
    reviewer_name: HUMAN_ACTOR_NAME,
    next_action: "看进度条，通过或打回最后一段。",
    acceptance_criteria: "人点过人工验收之后才算完成。",
    created_at: earlier,
    updated_at: now,
    external_ref: "github:github:example/folio#128",
    external_url: "https://github.com/example/folio/pull/128",
    external_source_id: sourceId,
    external_namespace: `src:${sourceId}`,
  }), standard.id);
  const stages = store.workflow.listTaskStages(flow);
  for (const stage of stages) {
    store.workflow.updateTaskStage(stage.id, { status: stage.position < 4 ? "delivered" : "active", updated_at: now });
  }
  const reviewStage = stages.find((stage) => stage.name === "独立审查");
  const human = stages.find((stage) => stage.kind === "human_only");
  const humanRun = newId("run");
  if (reviewStage) {
    store.runs.insertStageRun({
      id: newId("run"),
      task_id: flow,
      task_stage_id: reviewStage.id,
      attempt: 1,
      kind: "agent",
      status: "delivered",
      connection_id: null,
      paseo_agent_id: "agt_demo_review",
      paseo_agent_title: "独立审查",
      paseo_workspace_id: null,
      paseo_endpoint_generation: null,
      provider: "omp/viate/gpt-6.2-sol",
      candidate_index: 1,
      fallback_history_json: JSON.stringify([{
        fromProvider: "omp/viate/grok-4.7",
        toProvider: "omp/viate/gpt-6.2-sol",
        reason: "429",
        switchedAt: earlier,
        mode: "respawn",
      }]),
      spawn_nonce: null,
      unreconciled_nonce: null,
      pending_switch_json: null,
      cwd: null,
      wake_at: null,
      delivery_summary: "审查通过，没有阻塞问题。",
      delivered_by: "Folio",
      last_message: null,
      error: null,
      started_at: earlier,
      finished_at: now,
      updated_at: now,
      auto_reject_parked: 0,
    });
  }
  if (human) {
    store.runs.insertStageRun({
      id: humanRun,
      task_id: flow,
      task_stage_id: human.id,
      attempt: 1,
      kind: "human_only",
      status: "waiting_human",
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
      started_at: now,
      finished_at: null,
      updated_at: now,
      auto_reject_parked: 0,
    });
    store.tasks.updateTask(flow, {
      status: "awaiting_review",
      workflow_state: "waiting_human",
      current_stage_id: human.id,
      current_run_id: humanRun,
      updated_at: now,
    });
  }
  const build = stages.find((stage) => stage.name === "开发实现");
  store.collaboration.insertComment({
    id: newId("cmt"),
    task_id: flow,
    stage_run_id: null,
    actor_type: "human",
    actor_name: HUMAN_ACTOR_NAME,
    body: "验收时看进度条、评论和附件就够了，不必连真实 Paseo。",
    created_at: now,
  });
  store.tasks.insertTaskLink({
    id: newId("lnk"),
    source_task_id: flow,
    target_task_id: weekly,
    relation: "blocks",
    unlock_stage_id: build?.id ?? null,
    created_by: HUMAN_ACTOR_NAME,
    created_at: now,
  });
  store.tasks.insertTaskLink({
    id: newId("lnk"),
    source_task_id: flow,
    target_task_id: blocked,
    relation: "relates_to",
    unlock_stage_id: null,
    created_by: HUMAN_ACTOR_NAME,
    created_at: now,
  });
  store.events.insertExternalEvent({
    id: newId("evt"),
    source_id: sourceId,
    source_namespace: `src:${sourceId}`,
    source_type: "github",
    external_key: "github:example/folio#128",
    delivery_id: "demo-1",
    event_type: "mr.opened",
    title: "把标准研发流程挂到任务详情上",
    body: "示例入站，不会再向 GitHub 回写。",
    external_url: "https://github.com/example/folio/pull/128",
    author: "负责人",
    labels_json: JSON.stringify(["folio"]),
    payload_json: "{}",
    task_id: flow,
    status: "processed",
    start_status: "not_requested",
    error: null,
    run_summary_json: null,
    created_at: now,
  });
  store.tasks.updateProject(desk, {
    name: "Folio",
    summary: "把本机各个代理的工作收成可以验收的任务。",
    default_template_id: standard.id,
    max_concurrency: 2,
    updated_at: now,
  });
  store.settings.setSetting("demo_seeded", "1");
  });
}
