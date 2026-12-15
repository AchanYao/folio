import { catalogRootKey } from "@shared/catalog-root.js";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import type {
  ModelCandidate,
  SetupProposalBindingStatus,
  SetupProposalDto,
  SetupProposalItemResult,
  SetupProposalItemStatus,
  SetupProposalProjectView,
  SetupProposalStageView,
  SetupProposalTemplateView,
} from "@shared/types.js";
import { newId } from "../crypto.js";
import type { DeskStore } from "../store/index.js";
import type { SetupProposalRow } from "../store/setup-proposals.js";
import type { WorkflowStageInput, WorkflowTemplateRow } from "../store/templates.js";
import { HttpError } from "../errors.js";
import { text } from "../http/validate.js";
import { redactSensitiveText } from "../redact.js";
import { assertTaskNotClosed } from "./task-closure.js";
import { humanAcceptanceAction, type WorkflowActor } from "./workflow/rules.js";
import { maxRejectsOf, parseCatalogConnectionId, parseStages, parseWorkflowFlag, rejectLimitPromptOf, templateNeedsCatalogConnection } from "./templates/stages.js";

const KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const OPEN_AGENT: Record<string, true> = { starting: true, running: true };
const OPEN_RUN: Record<string, true> = {
  starting: true,
  running: true,
  waiting_human: true,
  waiting_timer: true,
  awaiting_delivery: true,
};

type StoredSetupStage = Record<string, unknown>;

type StoredSetupTemplate = {
  key: string;
  name: string;
  description: string;
  rationale: string;
  catalogConnectionId: string | null;
  maxRejects: number;
  rejectLimitPrompt: string;
  archiveAgentOnStageDeliver: boolean;
  archiveWorkspaceOnWorkflowComplete: boolean;
  reuseStageAgent: boolean;
  stages: StoredSetupStage[];
};

type StoredSetupProject = {
  key: string;
  connectionId: string;
  name: string;
  defaultCwd: string;
  summary: string;
  rationale: string;
  templateKey: string | null;
  existingTemplateId: string | null;
};

type StoredSetupPayload = {
  templates: StoredSetupTemplate[];
  projects: StoredSetupProject[];
};

type StoredBindingResult = {
  status: SetupProposalBindingStatus;
  templateId?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
};

type StoredItemResult = {
  key: string;
  status: SetupProposalItemStatus;
  templateId?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  binding?: StoredBindingResult;
};

type StoredSetupResults = {
  templates: StoredItemResult[];
  projects: StoredItemResult[];
};

type SetupSelection = {
  templateKeys: string[];
  projectKeys: string[];
};

type SubmitActor = {
  type: "agent";
  name: string;
  stageRunId: string | null;
};

type AdvanceEngine = {
  approveStage(taskId: string, stageId: string, actor: WorkflowActor, input: { summary: string; expectedRunId?: string | null }): Promise<void>;
  acceptTask(taskId: string, actor: WorkflowActor, expectedRunId: string | null): Promise<void>;
};

type ConnectionStatus = (connectionId: string) => string;

const fail = (status: number, code: string, message: string, english: string) => new HttpError(status, code, message, undefined, english);

export function setupProposalSummary(row: SetupProposalRow | null) {
  if (!row) return null;
  const payload = readPayload(row);
  const results = readResults(row);
  const items = [...(results?.templates ?? []), ...(results?.projects ?? [])];
  return {
    id: row.id,
    revision: row.revision,
    status: row.status,
    templateCount: payload.templates.length,
    projectCount: payload.projects.length,
    createdCount: items.filter((item) => item.status === "created").length,
    existingCount: items.filter((item) => item.status === "already_exists").length,
    failedCount: failedCount(results),
  };
}

export function presentSetupProposal(store: DeskStore, row: SetupProposalRow): SetupProposalDto {
  const payload = readPayload(row);
  const results = readResults(row);
  const templateNames = new Map(payload.templates.map((item) => [item.key, item.name]));
  return {
    id: row.id,
    taskId: row.task_id,
    revision: row.revision,
    status: row.status,
    summary: row.summary,
    templates: payload.templates.map((item) => presentTemplate(store, item, resultFor(results?.templates, item.key))),
    projects: payload.projects.map((item) => presentProject(store, item, templateNames, resultFor(results?.projects, item.key))),
    submittedByName: row.submitted_by_name,
    appliedByName: row.applied_by_name,
    appliedAt: row.applied_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function setupContext(store: DeskStore, taskId: string, connectionStatus: ConnectionStatus) {
  const task = store.tasks.getTask(taskId);
  if (!task) throw new HttpError(404, "not_found", "任务不存在。", undefined, "The task does not exist.");
  const proposal = store.setupProposals.latestSetupProposal(taskId);
  return {
    connections: store.connections.listConnections().map((connection) => {
      const catalog = store.connections.getModelCatalog(connection.id);
      return {
        id: connection.id,
        name: connection.name,
        status: connectionStatus(connection.id),
        modelCatalog: catalog ? {
          fetchedAt: catalog.fetchedAt,
          providers: catalog.providers.map((provider) => ({
            id: provider.id,
            label: provider.label,
            models: provider.models.map((model) => ({ id: model.id, label: model.label })),
          })),
        } : null,
      };
    }),
    existingProjects: store.tasks.listProjects().map((project) => ({
      id: project.id,
      name: project.name,
      isDefault: project.id === DEFAULT_PROJECT_ID,
      defaultConnectionId: project.default_connection_id,
      defaultCwd: project.default_cwd,
      defaultTemplateId: project.default_template_id,
    })),
    existingTemplates: store.templates.listWorkflowTemplates().map((template) => ({ id: template.id, name: template.name })),
    setupProposal: proposal ? presentSetupProposal(store, proposal) : null,
  };
}

export function submitSetupProposal(
  store: DeskStore,
  taskId: string,
  body: Record<string, unknown>,
  actor: SubmitActor,
  knownSecrets: readonly string[],
): SetupProposalRow {
  const task = store.tasks.getTask(taskId);
  if (!task) throw new HttpError(404, "not_found", "任务不存在。", undefined, "The task does not exist.");
  assertTaskNotClosed(task);
  if (task.status === "done" || task.workflow_state === "completed") {
    throw fail(409, "already_done", "任务已完成，不能再提交初始化方案。", "The task is already done, so a setup proposal cannot be submitted.");
  }
  const payload = normalizePayload(store, body, knownSecrets);
  const now = new Date().toISOString();
  return store.transaction(() => {
    const fresh = store.tasks.getTask(taskId);
    if (!fresh) throw new HttpError(404, "not_found", "任务不存在。", undefined, "The task does not exist.");
    assertTaskNotClosed(fresh);
    if (fresh.status === "done" || fresh.workflow_state === "completed") {
      throw fail(409, "already_done", "任务已完成，不能再提交初始化方案。", "The task is already done, so a setup proposal cannot be submitted.");
    }
    const latest = store.setupProposals.latestSetupProposal(taskId);
    if (latest?.status === "applying") {
      throw fail(409, "proposal_applying", "初始化方案正在创建，不能同时提交新版本。", "A setup proposal is being created, so a new draft cannot be submitted.");
    }
    const revision = (latest?.revision ?? 0) + 1;
    store.setupProposals.supersedeOpenSetupProposals(taskId, now);
    const row: SetupProposalRow = {
      id: newId("spp"),
      task_id: taskId,
      revision,
      stage_run_id: actor.stageRunId,
      status: "pending_confirmation",
      summary: redact(text(body.summary ?? "", "方案说明", 0, 2000, { english: true }), knownSecrets),
      payload_json: JSON.stringify(payload),
      selection_json: null,
      results_json: null,
      submitted_by_type: actor.type,
      submitted_by_name: actor.name,
      applied_by_name: null,
      applied_at: null,
      created_at: now,
      updated_at: now,
    };
    store.setupProposals.insertSetupProposal(row);
    store.collaboration.insertActivity({
      id: newId("act"),
      task_id: taskId,
      actor_type: "agent",
      actor_name: actor.name,
      kind: "setup_proposal_submitted",
      body: `提交了初始化方案（第 ${revision} 版）：${payload.templates.length} 个流程，${payload.projects.length} 个项目。`,
      created_at: now,
    });
    return row;
  });
}

export async function applySetupProposal(
  store: DeskStore,
  engine: AdvanceEngine,
  taskId: string,
  body: Record<string, unknown>,
  actor: WorkflowActor,
): Promise<{ proposal: SetupProposalDto; advanced: boolean; warning: { "zh-CN": string; en: string } | null }> {
  const loaded = loadForHuman(store, taskId, body, "apply");
  const selected = selectionOf(body, loaded.payload);
  const results = initialResults(loaded.payload, selected);
  const now = new Date().toISOString();
  const claimed = store.setupProposals.claimSetupProposal({
    id: loaded.row.id,
    taskId,
    revision: loaded.row.revision,
    fromStatus: "pending_confirmation",
    status: "applying",
    selectionJson: JSON.stringify(selected),
    resultsJson: JSON.stringify(results),
    updatedAt: now,
  });
  if (!claimed) throw claimConflict(store, loaded.row.id, taskId, loaded.row.revision, "apply");
  return finishClaimed(store, engine, taskId, loaded.row.id, loaded.payload, results, actor, loaded.expectedRunId);
}

export async function retrySetupProposal(
  store: DeskStore,
  engine: AdvanceEngine,
  taskId: string,
  body: Record<string, unknown>,
  actor: WorkflowActor,
): Promise<{ proposal: SetupProposalDto; advanced: boolean; warning: { "zh-CN": string; en: string } | null }> {
  const loaded = loadForHuman(store, taskId, body, "retry");
  const selected = readSelection(loaded.row);
  const results = readResults(loaded.row);
  if (!selected || !results) {
    throw fail(409, "stale_proposal", "这份初始化方案没有可重试的结果。", "This setup proposal has no result that can be retried.");
  }
  markRetryPending(results);
  const now = new Date().toISOString();
  const claimed = store.setupProposals.claimSetupProposal({
    id: loaded.row.id,
    taskId,
    revision: loaded.row.revision,
    fromStatus: "partial_failed",
    status: "applying",
    resultsJson: JSON.stringify(results),
    updatedAt: now,
  });
  if (!claimed) throw claimConflict(store, loaded.row.id, taskId, loaded.row.revision, "retry");
  return finishClaimed(store, engine, taskId, loaded.row.id, loaded.payload, results, actor, loaded.expectedRunId);
}

async function finishClaimed(
  store: DeskStore,
  engine: AdvanceEngine,
  taskId: string,
  proposalId: string,
  payload: StoredSetupPayload,
  results: StoredSetupResults,
  actor: WorkflowActor,
  expectedRunId: string | null,
) {
  runTemplates(store, proposalId, payload, results);
  runProjects(store, proposalId, payload, results);
  runBindings(store, proposalId, payload, results);
  const failed = failedCount(results) > 0;
  const now = new Date().toISOString();
  store.transaction(() => {
    store.setupProposals.updateSetupProposal(proposalId, {
      status: failed ? "partial_failed" : "applied",
      results_json: JSON.stringify(results),
      applied_by_name: failed ? null : actor.name,
      applied_at: failed ? null : now,
      updated_at: now,
    });
    store.collaboration.insertActivity({
      id: newId("act"),
      task_id: taskId,
      actor_type: actor.kind === "human" ? "human" : "system",
      actor_name: actor.name,
      kind: failed ? "setup_proposal_partial_failed" : "setup_proposal_applied",
      body: failed
        ? `初始化方案有失败项：${failedCount(results)} 项未完成。`
        : `已按确认创建初始化方案：新建 ${countStatus(results.templates, "created")} 个流程、${countStatus(results.projects, "created")} 个项目。`,
      created_at: now,
    });
  });
  let advanced = false;
  let warning: { "zh-CN": string; en: string } | null = null;
  if (!failed) {
    const follow = await completeConfirmation(store, engine, taskId, actor, expectedRunId);
    advanced = follow.advanced;
    warning = follow.warning;
  }
  const saved = store.setupProposals.getSetupProposal(proposalId);
  if (!saved) throw new HttpError(500, "internal", "初始化方案没有写上。");
  return { proposal: presentSetupProposal(store, saved), advanced, warning };
}

function runTemplates(store: DeskStore, proposalId: string, payload: StoredSetupPayload, results: StoredSetupResults) {
  for (const item of payload.templates) {
    const current = results.templates.find((result) => result.key === item.key);
    if (!current || current.status !== "pending") continue;
    const now = new Date().toISOString();
    store.transaction(() => {
      try {
        const templateId = createTemplate(store, item, now);
        current.status = "created";
        current.templateId = templateId;
        current.errorCode = null;
        current.errorMessage = null;
      } catch (error) {
        assignFailure(current, error);
      }
      store.setupProposals.updateSetupProposal(proposalId, { results_json: JSON.stringify(results), updated_at: now });
    });
  }
}

function runProjects(store: DeskStore, proposalId: string, payload: StoredSetupPayload, results: StoredSetupResults) {
  for (const item of payload.projects) {
    const current = results.projects.find((result) => result.key === item.key);
    if (!current || current.status !== "pending") continue;
    const now = new Date().toISOString();
    store.transaction(() => {
      try {
        const imported = importProject(store, item, now);
        current.status = imported.status;
        current.projectId = imported.projectId;
        current.projectName = imported.projectName;
        current.errorCode = null;
        current.errorMessage = null;
        if (imported.status === "already_exists") current.binding = { status: "skipped_existing_project" };
        else if (item.templateKey || item.existingTemplateId) current.binding = current.binding?.status === "bound" ? current.binding : { status: "pending" };
        else current.binding = { status: "not_requested" };
      } catch (error) {
        assignFailure(current, error);
        if (current.binding && current.binding.status === "pending") {
          current.binding = { status: "failed", errorCode: "project_failed", errorMessage: "项目没有导入，因此没有绑定默认流程。" };
        }
      }
      store.setupProposals.updateSetupProposal(proposalId, { results_json: JSON.stringify(results), updated_at: now });
    });
  }
}

function runBindings(store: DeskStore, proposalId: string, payload: StoredSetupPayload, results: StoredSetupResults) {
  for (const item of payload.projects) {
    const current = results.projects.find((result) => result.key === item.key);
    if (!current || current.status !== "created" || !current.binding || current.binding.status !== "pending" || !current.projectId) continue;
    const now = new Date().toISOString();
    store.transaction(() => {
      try {
        current.binding = bindDefaultTemplate(store, item, current.projectId!, results, now);
      } catch (error) {
        const failure = failureOf(error);
        current.binding = { status: "failed", errorCode: failure.errorCode, errorMessage: failure.errorMessage };
      }
      store.setupProposals.updateSetupProposal(proposalId, { results_json: JSON.stringify(results), updated_at: now });
    });
  }
}

function createTemplate(store: DeskStore, item: StoredSetupTemplate, now: string): string {
  const stages = parseStages(item.stages);
  if (stages.some((stage) => stage.allow_agent_submit_setup_proposal === 1)) {
    throw fail(400, "bad_field", "初始化方案里的流程不能再开启提交方案权限。", "A workflow in a setup proposal cannot itself submit setup proposals.");
  }
  assertStageConnections(store, stages);
  if (item.catalogConnectionId && !store.connections.getConnection(item.catalogConnectionId)) {
    throw fail(400, "connection_missing", "模型目录宿主机已不存在。", "The model-catalog host no longer exists.");
  }
  if (templateNeedsCatalogConnection(stages) && !item.catalogConnectionId) {
    throw fail(400, "catalog_connection_required", "含 Agent 阶段的模板必须选择加载模型列表的宿主机。", "A template with an agent stage needs a host for its model catalog.");
  }
  const id = newId("tpl");
  const row: WorkflowTemplateRow = {
    id,
    name: item.name,
    description: item.description,
    catalog_connection_id: item.catalogConnectionId,
    max_rejects: item.maxRejects,
    reject_limit_prompt: item.rejectLimitPrompt,
    archive_agent_on_stage_deliver: item.archiveAgentOnStageDeliver ? 1 : 0,
    archive_workspace_on_workflow_complete: item.archiveWorkspaceOnWorkflowComplete ? 1 : 0,
    reuse_stage_agent: item.reuseStageAgent ? 1 : 0,
    created_at: now,
    updated_at: now,
  };
  store.templates.insertWorkflowTemplate(row, stages);
  return id;
}

function importProject(store: DeskStore, item: StoredSetupProject, now: string): { status: "created" | "already_exists"; projectId: string; projectName: string } {
  if (!store.connections.getConnection(item.connectionId)) {
    throw fail(400, "connection_missing", "宿主机已不存在，没有导入项目。", "The host no longer exists, so the project was not imported.");
  }
  const root = catalogRootKey(item.defaultCwd);
  const existing = store.tasks.listProjects().find((project) => project.default_connection_id === item.connectionId && catalogRootKey(project.default_cwd) === root);
  if (existing) return { status: "already_exists", projectId: existing.id, projectName: existing.name };
  const id = newId("prj");
  store.tasks.insertProject({
    id,
    name: item.name,
    summary: item.summary,
    default_template_id: null,
    default_connection_id: item.connectionId,
    default_cwd: item.defaultCwd,
    max_concurrency: 0,
    worktree_base: null,
    worktree_enabled: 1,
    created_at: now,
    updated_at: now,
  });
  return { status: "created", projectId: id, projectName: item.name };
}

function bindDefaultTemplate(store: DeskStore, item: StoredSetupProject, projectId: string, results: StoredSetupResults, now: string): StoredBindingResult {
  const project = store.tasks.getProject(projectId);
  if (!project) throw fail(400, "project_missing", "刚导入的项目已经不存在。", "The imported project no longer exists.");
  if (item.templateKey) {
    const template = results.templates.find((result) => result.key === item.templateKey);
    if (!template || template.status === "unselected") return { status: "skipped_unselected_template" };
    if (template.status !== "created" || !template.templateId || !store.templates.getWorkflowTemplate(template.templateId)) {
      return { status: "failed", errorCode: "template_failed", errorMessage: "默认流程没有创建成功，项目已导入但未绑定。" };
    }
    writeDefaultTemplate(store, projectId, template.templateId, now);
    return { status: "bound", templateId: template.templateId };
  }
  if (item.existingTemplateId) {
    if (!store.templates.getWorkflowTemplate(item.existingTemplateId)) {
      return { status: "failed", errorCode: "template_missing", errorMessage: "要绑定的已有流程已不存在。" };
    }
    writeDefaultTemplate(store, projectId, item.existingTemplateId, now);
    return { status: "bound", templateId: item.existingTemplateId };
  }
  return { status: "not_requested" };
}

function writeDefaultTemplate(store: DeskStore, projectId: string, templateId: string, now: string) {
  const project = store.tasks.getProject(projectId);
  if (!project) throw fail(400, "project_missing", "刚导入的项目已经不存在。", "The imported project no longer exists.");
  store.tasks.updateProject(projectId, {
    name: project.name,
    summary: project.summary,
    default_template_id: templateId,
    updated_at: now,
  });
}

async function completeConfirmation(
  store: DeskStore,
  engine: AdvanceEngine,
  taskId: string,
  actor: WorkflowActor,
  expectedRunId: string | null,
): Promise<{ advanced: boolean; warning: { "zh-CN": string; en: string } | null }> {
  try {
    const task = store.tasks.getTask(taskId);
    if (!task) return { advanced: false, warning: null };
    const stages = store.workflow.listTaskStages(taskId);
    const run = task.current_run_id ? store.runs.getStageRun(task.current_run_id) : null;
    if (run && run.kind === "human_only" && OPEN_RUN[run.status] && run.task_stage_id === task.current_stage_id) {
      await engine.approveStage(taskId, run.task_stage_id, actor, { summary: "确认并创建所选项", expectedRunId });
      return { advanced: true, warning: null };
    }
    const action = humanAcceptanceAction(store, task, stages, run);
    if (action?.kind === "accept_task") {
      await engine.acceptTask(taskId, actor, action.expectedRunId);
      return { advanced: true, warning: null };
    }
    if (action?.kind === "approve_final_stage" && action.stageId) {
      await engine.approveStage(taskId, action.stageId, actor, { summary: "确认并创建所选项", expectedRunId: action.expectedRunId });
      return { advanced: true, warning: null };
    }
    return { advanced: false, warning: null };
  } catch (error) {
    const message = error instanceof HttpError ? error.message : "阶段没有自动完成。";
    return {
      advanced: false,
      warning: {
        "zh-CN": `项目和流程已保留，但确认阶段没有自动完成：${message}`,
        en: "The projects and workflows were kept, but the confirmation stage did not finish automatically.",
      },
    };
  }
}

function loadForHuman(store: DeskStore, taskId: string, body: Record<string, unknown>, action: "apply" | "retry") {
  const task = store.tasks.getTask(taskId);
  if (!task) throw new HttpError(404, "not_found", "任务不存在。", undefined, "The task does not exist.");
  assertTaskNotClosed(task);
  if (task.status === "done" || task.workflow_state === "completed") {
    throw fail(409, "already_done", "任务已完成，不能再执行初始化方案。", "The task is already done, so the setup proposal cannot be applied.");
  }
  const expectedRunId = expectedRunOf(body.expectedRunId);
  if ((task.current_run_id ?? null) !== expectedRunId) {
    throw fail(409, "stale_run", "这次运行已经不是当前阶段。", "That run is no longer current.");
  }
  const run = task.current_run_id ? store.runs.getStageRun(task.current_run_id) : null;
  if (run && run.kind === "agent" && OPEN_AGENT[run.status]) {
    throw fail(409, "stage_running", "当前代理阶段还在运行，确认创建需要等它停下。", "The agent stage is still running. Wait until it stops before creating the selection.");
  }
  const proposalId = text(body.proposalId, "方案", 1, 80, { english: true });
  const revision = revisionOf(body.revision);
  const row = store.setupProposals.getSetupProposal(proposalId);
  if (!row || row.task_id !== taskId || row.revision !== revision) {
    throw fail(409, "stale_proposal", "这份初始化方案已经不是最新版本。", "This setup proposal is no longer current.");
  }
  if (action === "apply" && row.status !== "pending_confirmation") throw claimConflict(store, proposalId, taskId, revision, action);
  if (action === "retry" && row.status !== "partial_failed") throw claimConflict(store, proposalId, taskId, revision, action);
  return { row, payload: readPayload(row), expectedRunId };
}

function claimConflict(store: DeskStore, proposalId: string, taskId: string, revision: number, action: "apply" | "retry"): HttpError {
  const row = store.setupProposals.getSetupProposal(proposalId);
  if (!row || row.task_id !== taskId || row.revision !== revision) {
    return fail(409, "stale_proposal", "这份初始化方案已经不是最新版本。", "This setup proposal is no longer current.");
  }
  if (row.status === "applying") return fail(409, "proposal_applying", "初始化方案正在创建，请不要重复确认。", "This setup proposal is already being created.");
  if (row.status === "applied") return fail(409, "proposal_already_applied", "这份初始化方案已经创建过了。", "This setup proposal was already created.");
  if (row.status === "partial_failed" && action === "apply") {
    return fail(409, "proposal_partial_failed", "这份方案已有失败项，请重试失败项而不是重新确认。", "This proposal already has failed items. Retry those items instead of confirming again.");
  }
  return fail(409, "stale_proposal", "这份初始化方案当前不能这样执行。", "This setup proposal cannot be executed that way.");
}

function normalizePayload(store: DeskStore, body: Record<string, unknown>, knownSecrets: readonly string[]): StoredSetupPayload {
  if (!Array.isArray(body.templates) || !Array.isArray(body.projects)) {
    throw fail(400, "bad_field", "初始化方案需要流程列表和项目列表。", "A setup proposal needs a workflow list and a project list.");
  }
  if (body.templates.length > 30 || body.projects.length > 50) {
    throw fail(400, "bad_field", "初始化方案里的流程不能超过 30 个，项目不能超过 50 个。", "A setup proposal can contain at most 30 workflows and 50 projects.");
  }
  if (body.templates.length + body.projects.length < 1) {
    throw fail(400, "bad_field", "初始化方案至少要包含一个流程或项目。", "A setup proposal needs at least one workflow or project.");
  }
  const templates = body.templates.map((item) => normalizeTemplate(store, item, knownSecrets));
  const projects = body.projects.map((item) => normalizeProject(store, item, new Set(templates.map((template) => template.key)), knownSecrets));
  assertUnique(templates.map((item) => item.key), "流程");
  assertUnique(projects.map((item) => item.key), "项目");
  const roots = new Set<string>();
  for (const project of projects) {
    const root = `${project.connectionId}\0${catalogRootKey(project.defaultCwd)}`;
    if (roots.has(root)) {
      throw fail(400, "duplicate_project_root", "同一方案里不能有两份相同宿主机和根目录的项目。", "Two projects in one proposal cannot use the same host and root directory.");
    }
    roots.add(root);
  }
  return { templates, projects };
}

function normalizeTemplate(store: DeskStore, value: unknown, knownSecrets: readonly string[]): StoredSetupTemplate {
  const record = objectOf(value, "流程项");
  const key = keyOf(record.key, "流程键");
  const stages = Array.isArray(record.stages) ? record.stages.map((stage) => cloneStage(stage, knownSecrets)) : null;
  if (!stages) throw fail(400, "bad_stages", "流程阶段需要是列表。", "Workflow stages must be a list.");
  const parsed = parseStages(stages);
  if (parsed.some((stage) => stage.allow_agent_submit_setup_proposal === 1)) {
    throw fail(400, "bad_field", "初始化方案里的流程不能开启提交方案权限。", "A workflow in a setup proposal cannot submit setup proposals.");
  }
  assertStageConnections(store, parsed);
  const catalog = record.catalogConnectionId === undefined || record.catalogConnectionId === null
    ? null
    : parseCatalogConnectionId(store, record.catalogConnectionId);
  if (templateNeedsCatalogConnection(parsed) && !catalog) {
    throw fail(400, "catalog_connection_required", "含 Agent 阶段的模板必须选择加载模型列表的宿主机。", "A template with an agent stage needs a host for its model catalog.");
  }
  return {
    key,
    name: text(record.name, "流程名", 1, 80, { english: true }),
    description: redact(text(record.description ?? "", "流程说明", 0, 2000, { english: true }), knownSecrets),
    rationale: redact(text(record.rationale ?? "", "流程理由", 0, 500, { english: true }), knownSecrets),
    catalogConnectionId: catalog,
    maxRejects: maxRejectsOf(record.maxRejects),
    rejectLimitPrompt: redact(rejectLimitPromptOf(record.rejectLimitPrompt), knownSecrets),
    archiveAgentOnStageDeliver: flag(record, "archiveAgentOnStageDeliver"),
    archiveWorkspaceOnWorkflowComplete: flag(record, "archiveWorkspaceOnWorkflowComplete"),
    reuseStageAgent: flag(record, "reuseStageAgent"),
    stages,
  };
}

function normalizeProject(store: DeskStore, value: unknown, templateKeys: Set<string>, knownSecrets: readonly string[]): StoredSetupProject {
  const record = objectOf(value, "项目项");
  const templateKey = record.templateKey == null || record.templateKey === "" ? null : keyOf(record.templateKey, "默认流程");
  const existingTemplateId = record.existingTemplateId == null || record.existingTemplateId === "" ? null : text(record.existingTemplateId, "已有流程", 1, 80, { english: true });
  if (templateKey && existingTemplateId) {
    throw fail(400, "bad_field", "项目不能同时指定新建流程和已有流程。", "A project cannot name both a new workflow and an existing workflow.");
  }
  const connectionId = text(record.connectionId, "宿主机", 1, 80, { english: true });
  if (!store.connections.getConnection(connectionId)) {
    throw fail(400, "bad_field", "项目宿主机不存在。", "The project host does not exist.");
  }
  if (templateKey && !templateKeys.has(templateKey)) {
    throw fail(400, "bad_field", "项目引用的新建流程不在这份方案里。", "The project refers to a new workflow that is not in this proposal.");
  }
  if (existingTemplateId && !store.templates.getWorkflowTemplate(existingTemplateId)) {
    throw fail(400, "bad_field", "项目要绑定的已有流程不存在。", "The existing workflow to bind does not exist.");
  }
  return {
    key: keyOf(record.key, "项目键"),
    connectionId,
    name: text(record.name, "项目名", 1, 80, { english: true }),
    defaultCwd: text(record.defaultCwd, "根目录", 1, 2000, { english: true }),
    summary: redact(text(record.summary ?? "", "项目简介", 0, 500, { english: true }), knownSecrets),
    rationale: redact(text(record.rationale ?? "", "项目理由", 0, 500, { english: true }), knownSecrets),
    templateKey,
    existingTemplateId,
  };
}

function cloneStage(value: unknown, knownSecrets: readonly string[]): StoredSetupStage {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw fail(400, "bad_stages", "阶段格式不对。", "A stage is malformed.");
  }
  const stage = { ...(value as Record<string, unknown>) };
  if (stage.promptTemplate !== undefined) stage.promptTemplate = redact(text(stage.promptTemplate, "阶段说明", 0, 20000, { english: true }), knownSecrets);
  return stage;
}

function assertStageConnections(store: DeskStore, stages: WorkflowStageInput[]) {
  for (const stage of stages) {
    if (stage.connection_id && !store.connections.getConnection(stage.connection_id)) {
      throw fail(400, "bad_field", "阶段宿主机不存在。", "A stage host does not exist.");
    }
  }
}

function selectionOf(body: Record<string, unknown>, payload: StoredSetupPayload): SetupSelection {
  const templateKeys = keyList(body.selectedTemplateKeys, "所选流程", new Set(payload.templates.map((item) => item.key)));
  const projectKeys = keyList(body.selectedProjectKeys, "所选项目", new Set(payload.projects.map((item) => item.key)));
  if (templateKeys.length + projectKeys.length < 1) {
    throw fail(400, "bad_field", "至少选择一个流程或项目。", "Select at least one workflow or project.");
  }
  return { templateKeys, projectKeys };
}

function initialResults(payload: StoredSetupPayload, selected: SetupSelection): StoredSetupResults {
  const templates = new Set(selected.templateKeys);
  const projects = new Set(selected.projectKeys);
  return {
    templates: payload.templates.map((item) => ({ key: item.key, status: templates.has(item.key) ? "pending" : "unselected" })),
    projects: payload.projects.map((item) => ({
      key: item.key,
      status: projects.has(item.key) ? "pending" : "unselected",
      ...(projects.has(item.key) ? { binding: initialBinding(item) } : {}),
    })),
  };
}

function initialBinding(item: StoredSetupProject): StoredBindingResult {
  return item.templateKey || item.existingTemplateId ? { status: "pending" } : { status: "not_requested" };
}

function markRetryPending(results: StoredSetupResults) {
  for (const item of results.templates) {
    if (item.status === "failed") clearFailure(item);
  }
  for (const item of results.projects) {
    if (item.status === "failed") clearFailure(item);
    else if (item.status === "created" && item.binding && (item.binding.status === "failed" || item.binding.status === "pending")) {
      item.binding = { status: "pending" };
    }
  }
}

function clearFailure(item: StoredItemResult) {
  item.status = "pending";
  item.errorCode = null;
  item.errorMessage = null;
}

function presentTemplate(store: DeskStore, item: StoredSetupTemplate, result: StoredItemResult | null): SetupProposalTemplateView {
  const connection = item.catalogConnectionId ? store.connections.getConnection(item.catalogConnectionId) : null;
  return {
    key: item.key,
    name: item.name,
    description: item.description,
    rationale: item.rationale,
    catalogConnectionId: item.catalogConnectionId,
    connectionName: connection?.name ?? null,
    connectionMissing: Boolean(item.catalogConnectionId && !connection),
    stages: item.stages.map(stageView),
    result: presentResult(result),
  };
}

function presentProject(
  store: DeskStore,
  item: StoredSetupProject,
  templateNames: Map<string, string>,
  result: StoredItemResult | null,
): SetupProposalProjectView {
  const connection = store.connections.getConnection(item.connectionId);
  const root = catalogRootKey(item.defaultCwd);
  const existing = store.tasks.listProjects().find((project) => project.default_connection_id === item.connectionId && catalogRootKey(project.default_cwd) === root);
  const existingTemplate = item.existingTemplateId ? store.templates.getWorkflowTemplate(item.existingTemplateId) : null;
  return {
    key: item.key,
    connectionId: item.connectionId,
    connectionName: connection?.name ?? null,
    connectionMissing: !connection,
    name: item.name,
    defaultCwd: item.defaultCwd,
    summary: item.summary,
    rationale: item.rationale,
    templateKey: item.templateKey,
    existingTemplateId: item.existingTemplateId,
    defaultTemplateName: item.templateKey ? templateNames.get(item.templateKey) ?? null : existingTemplate?.name ?? null,
    existingProject: existing ? { id: existing.id, name: existing.name } : null,
    result: presentResult(result),
  };
}

function presentResult(result: StoredItemResult | null): SetupProposalItemResult | null {
  if (!result || result.status === "pending") return result ? { status: "pending" } : null;
  return {
    status: result.status,
    templateId: result.templateId ?? null,
    projectId: result.projectId ?? null,
    projectName: result.projectName ?? null,
    errorCode: result.errorCode ?? null,
    errorMessage: result.errorMessage ?? null,
    binding: result.binding ? {
      status: result.binding.status,
      templateId: result.binding.templateId ?? null,
      errorCode: result.binding.errorCode ?? null,
      errorMessage: result.binding.errorMessage ?? null,
    } : null,
  };
}

function stageView(stage: StoredSetupStage): SetupProposalStageView {
  const kind = stage.kind === "human_only" || stage.kind === "delay" || stage.kind === "agent" ? stage.kind : "agent";
  return {
    position: typeof stage.position === "number" ? stage.position : 0,
    name: typeof stage.name === "string" ? stage.name : "",
    kind,
    promptTemplate: typeof stage.promptTemplate === "string" ? stage.promptTemplate : "",
    modelCandidates: candidatesOf(stage),
  };
}

function candidatesOf(stage: StoredSetupStage): ModelCandidate[] {
  if (Array.isArray(stage.modelCandidates)) {
    return stage.modelCandidates.flatMap((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return [];
      const record = item as Record<string, unknown>;
      if (typeof record.provider !== "string" || !record.provider) return [];
      return [{
        provider: record.provider,
        modeId: typeof record.modeId === "string" ? record.modeId : null,
        thinkingOptionId: typeof record.thinkingOptionId === "string" ? record.thinkingOptionId : null,
      }];
    });
  }
  if (typeof stage.provider === "string" && stage.provider) {
    return [{
      provider: stage.provider,
      modeId: typeof stage.modeId === "string" ? stage.modeId : null,
      thinkingOptionId: typeof stage.thinkingOptionId === "string" ? stage.thinkingOptionId : null,
    }];
  }
  return [];
}

function assignFailure(item: StoredItemResult, error: unknown) {
  const failure = failureOf(error);
  item.status = "failed";
  item.errorCode = failure.errorCode;
  item.errorMessage = failure.errorMessage;
}

function failureOf(error: unknown): { errorCode: string; errorMessage: string } {
  if (error instanceof HttpError) return { errorCode: error.code, errorMessage: error.message };
  return { errorCode: "internal", errorMessage: "这项没有创建成功。" };
}

function failedCount(results: StoredSetupResults | null): number {
  if (!results) return 0;
  return [...results.templates, ...results.projects].filter((item) => item.status === "failed").length
    + results.projects.filter((item) => item.status === "created" && item.binding?.status === "failed").length;
}

function countStatus(items: StoredItemResult[], status: SetupProposalItemStatus): number {
  return items.filter((item) => item.status === status).length;
}

function resultFor(items: StoredItemResult[] | undefined, key: string): StoredItemResult | null {
  return items?.find((item) => item.key === key) ?? null;
}

function readPayload(row: SetupProposalRow): StoredSetupPayload {
  const parsed = JSON.parse(row.payload_json) as StoredSetupPayload;
  return { templates: parsed.templates ?? [], projects: parsed.projects ?? [] };
}

function readResults(row: SetupProposalRow): StoredSetupResults | null {
  if (!row.results_json) return null;
  return JSON.parse(row.results_json) as StoredSetupResults;
}

function readSelection(row: SetupProposalRow): SetupSelection | null {
  if (!row.selection_json) return null;
  return JSON.parse(row.selection_json) as SetupSelection;
}

function flag(record: Record<string, unknown>, key: "archiveAgentOnStageDeliver" | "archiveWorkspaceOnWorkflowComplete" | "reuseStageAgent"): boolean {
  return parseWorkflowFlag(record, key) === 1;
}

function assertUnique(keys: string[], label: string) {
  const seen = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) throw fail(400, "bad_field", `${label}键不能重复。`, `Each ${label} key must be unique.`);
    seen.add(key);
  }
}

function keyList(value: unknown, label: string, allowed: Set<string>): string[] {
  if (!Array.isArray(value)) throw fail(400, "bad_field", `${label}需要是列表。`, `${label} must be a list.`);
  const keys = value.map((item) => keyOf(item, label));
  assertUnique(keys, label);
  for (const key of keys) {
    if (!allowed.has(key)) throw fail(400, "bad_field", `${label}里有方案中不存在的键。`, `${label} contains a key that is not in the proposal.`);
  }
  return keys;
}

function keyOf(value: unknown, label: string): string {
  const key = text(value, label, 1, 80, { english: true });
  if (!KEY_PATTERN.test(key)) throw fail(400, "bad_field", `${label}只能包含字母、数字、点、下划线和短横线，且要以字母或数字开头。`, `${label} must start with a letter or number and contain only letters, numbers, dots, underscores, and hyphens.`);
  return key;
}

function revisionOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw fail(400, "bad_field", "方案版本号不对。", "The proposal revision is invalid.");
  }
  return value;
}

function expectedRunOf(value: unknown): string | null {
  if (value === undefined) {
    throw new HttpError(400, "expected_run_required", "请传入当前运行节点 expectedRunId 以防止并发误操作。", undefined, "Pass expectedRunId for the current run.");
  }
  if (value === null || value === "") return null;
  return text(value, "运行", 1, 80, { english: true });
}

function objectOf(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw fail(400, "bad_field", `${label}格式不对。`, `${label} is malformed.`);
  }
  return value as Record<string, unknown>;
}

function redact(value: string, knownSecrets: readonly string[]): string {
  return redactSensitiveText(value, knownSecrets);
}
