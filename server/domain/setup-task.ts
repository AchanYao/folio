import { getUnattendedModeId } from "@getpaseo/protocol/provider-manifest";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import type { FolioLanguage, ModelCandidate } from "@shared/types.js";
import { newId } from "../crypto.js";
import type { DeskStore } from "../store/index.js";
import type { TaskStageRow } from "../store/workflow.js";
import type { WorkflowStageInput } from "../store/templates.js";
import type { ProjectRow, TaskRow } from "../store/tasks.js";
import { HttpError } from "../errors.js";
import type { CatalogProject, SetupTaskPaseoPort } from "./ports/paseo.js";
import { isTempWorktreePath } from "./ports/paseo-helpers.js";
import type { StageEnvGap } from "../stage-env.js";
import type { WorkflowActor } from "./workflow/rules.js";
import { buildTaskRow } from "./tasks/factory.js";

type SetupTaskOutcome = {
  task: TaskRow;
  created: boolean;
  started: boolean;
  startError?: { code: string; message: string };
  missingConfig: StageEnvGap[];
};

type Starter = {
  startWorkflow(taskId: string, actor: WorkflowActor): Promise<void>;
};

type ResolvedEnv = {
  connectionId: string | null;
  cwd: string | null;
  candidates: ModelCandidate[];
};

export async function createOrReuseSetupTask(
  store: DeskStore,
  bridge: SetupTaskPaseoPort,
  engine: Starter,
  actor: WorkflowActor,
  body: Record<string, unknown>,
  language: FolioLanguage,
): Promise<SetupTaskOutcome> {
  const request = parseRequest(body);
  const project = store.tasks.ensureDefaultProject();
  const resolved = await resolveSetupEnv(store, bridge, project, request);
  const saved = store.transaction(() => {
    const existing = request.reuseExisting ? openSetupTask(store) : null;
    if (existing) return { task: existing, created: false };
    const now = new Date().toISOString();
    const id = newId("tsk");
    const copy = taskCopy(language);
    store.tasks.insertTask(buildTaskRow({
      id,
      project_id: project.id,
      title: copy.title,
      description: copy.description,
      owner_name: actor.name,
      reviewer_name: actor.name,
      next_action: copy.nextAction,
      acceptance_criteria: copy.acceptance,
      reuse_stage_agent: 1,
      worktree_enabled: 0,
      created_at: now,
      updated_at: now,
    }));
    store.workflow.insertCustomTaskStages(id, stagesFor(language, resolved), now);
    const task = store.tasks.getTask(id);
    if (!task) throw new HttpError(500, "internal", "初始化任务没有写上。");
    return { task, created: true };
  });
  if (!saved.created) await fillBlankEnvironment(store, bridge, saved.task.id);
  return maybeStart(store, engine, actor, saved.task.id, saved.created, request.autoStart);
}

/** Fill an idle setup task before it starts. Not a setup task, or already running: no write. */
export async function ensureSetupTaskEnvironment(store: DeskStore, bridge: SetupTaskPaseoPort, taskId: string): Promise<void> {
  await fillBlankEnvironment(store, bridge, taskId);
}

async function maybeStart(
  store: DeskStore,
  engine: Starter,
  actor: WorkflowActor,
  taskId: string,
  created: boolean,
  autoStart: boolean,
): Promise<SetupTaskOutcome> {
  const task = store.tasks.getTask(taskId)!;
  const missingConfig = missingOf(store, task.id);
  if (!autoStart || task.workflow_state !== "idle") {
    return { task, created, started: false, missingConfig };
  }
  try {
    await engine.startWorkflow(task.id, actor);
  } catch (error) {
    const fresh = store.tasks.getTask(task.id) ?? task;
    return {
      task: fresh,
      created,
      started: false,
      missingConfig: missingOf(store, fresh.id),
      startError: error instanceof HttpError
        ? { code: error.code, message: error.message }
        : { code: "start_failed", message: "流程没有启动。" },
    };
  }
  const fresh = store.tasks.getTask(task.id) ?? task;
  return { task: fresh, created, started: true, missingConfig: missingOf(store, fresh.id) };
}

async function fillBlankEnvironment(store: DeskStore, bridge: SetupTaskPaseoPort, taskId: string): Promise<void> {
  const task = store.tasks.getTask(taskId);
  if (!task || task.project_id !== DEFAULT_PROJECT_ID || task.workflow_state !== "idle") return;
  const stage = setupStage(store, task.id);
  if (!stage || store.runs.listStageRuns(task.id).length > 0) return;
  const project = store.tasks.getProject(task.project_id);
  if (!project) return;
  const resolved = await resolveSetupEnv(store, bridge, project, {
    connectionId: stage.connection_id ?? undefined,
    cwd: stage.cwd ?? undefined,
    modelCandidates: candidatesOf(stage),
  });
  const current = store.workflow.getTaskStage(stage.id);
  if (!current || current.archived_at !== null) return;
  const patch: {
    connection_id?: string;
    cwd?: string;
    provider?: string;
    mode_id?: string | null;
    thinking_option_id?: string | null;
    model_candidates_json?: string;
  } = {};
  if (!current.connection_id && resolved.connectionId) patch.connection_id = resolved.connectionId;
  if (!current.cwd && resolved.cwd) patch.cwd = resolved.cwd;
  if (candidatesOf(current).length === 0 && resolved.candidates.length > 0) {
    const first = resolved.candidates[0]!;
    patch.model_candidates_json = JSON.stringify(resolved.candidates);
    patch.provider = first.provider;
    patch.mode_id = first.modeId ?? null;
    patch.thinking_option_id = first.thinkingOptionId ?? null;
  }
  if (Object.keys(patch).length === 0) return;
  store.workflow.patchTaskStageEnv(current.id, { ...patch, updated_at: new Date().toISOString() });
}

async function resolveSetupEnv(
  store: DeskStore,
  bridge: SetupTaskPaseoPort,
  project: ProjectRow,
  explicit: { connectionId?: string; cwd?: string; modelCandidates?: ModelCandidate[] },
): Promise<ResolvedEnv> {
  const connectionId = pickConnection(store, bridge, explicit.connectionId, project.default_connection_id);
  const explicitModels = explicit.modelCandidates ?? [];
  const stored = connectionId ? store.connections.getModelCatalog(connectionId) : null;
  const cwdGiven = explicit.cwd?.trim() || project.default_cwd.trim();
  const needModels = explicitModels.length === 0 && !stored;
  let projects: CatalogProject[] = [];
  if (connectionId && bridge.isLive(connectionId) && (needModels || !cwdGiven)) {
    try {
      projects = (await bridge.listCatalog(connectionId)).projects ?? [];
    } catch {
      projects = [];
    }
  }
  const catalog = connectionId ? store.connections.getModelCatalog(connectionId) ?? stored : stored;
  const cwd = cwdGiven || projectRoot(projects) || observedCwd(store, connectionId);
  const candidates = explicitModels.length > 0 ? explicitModels : catalogModel(catalog);
  return { connectionId, cwd: cwd || null, candidates };
}

function pickConnection(store: DeskStore, bridge: SetupTaskPaseoPort, explicit: string | undefined, fallbackId: string | null): string | null {
  const connections = store.connections.listConnections();
  const requested = explicit?.trim();
  if (requested) return connections.some((item) => item.id === requested) ? requested : null;
  if (fallbackId && connections.some((item) => item.id === fallbackId)) return fallbackId;
  return connections.find((item) => bridge.isLive(item.id))?.id ?? connections[0]?.id ?? null;
}

function projectRoot(projects: CatalogProject[]): string | null {
  return projects.find((project) => project.rootPath.trim() && !isTempWorktreePath(project.rootPath))?.rootPath ?? null;
}

function observedCwd(store: DeskStore, connectionId: string | null): string | null {
  if (!connectionId) return null;
  for (const row of store.connections.listObservations(connectionId)) {
    try {
      const payload: unknown = JSON.parse(row.payload_json);
      const cwd = payload && typeof payload === "object" && "cwd" in payload && typeof payload.cwd === "string" ? payload.cwd.trim() : "";
      if (cwd && !isTempWorktreePath(cwd)) return cwd;
    } catch {
      continue;
    }
  }
  return null;
}

function catalogModel(catalog: { providers: Array<{ id: string; enabled: boolean; models: Array<{ id: string }> }> } | null): ModelCandidate[] {
  const provider = catalog?.providers.find((item) => item.enabled && item.models.length > 0);
  const model = provider?.models[0];
  if (!provider || !model) return [];
  const candidate: ModelCandidate = { provider: `${provider.id}/${model.id}`, modeId: null, thinkingOptionId: null };
  if (provider.id === "omp") {
    const modeId = getUnattendedModeId("omp");
    if (typeof modeId === "string" && modeId.trim()) candidate.modeId = modeId;
  }
  return [candidate];
}

function openSetupTask(store: DeskStore): TaskRow | null {
  for (const task of store.tasks.listTasks({ projectId: DEFAULT_PROJECT_ID })) {
    if (task.status === "done" || task.status === "closed") continue;
    if (setupStage(store, task.id)) return task;
  }
  return null;
}

function setupStage(store: DeskStore, taskId: string): TaskStageRow | null {
  return store.workflow.listTaskStages(taskId).find((stage) => stage.position === 0 && stage.allow_agent_submit_setup_proposal === 1) ?? null;
}

function missingOf(store: DeskStore, taskId: string): StageEnvGap[] {
  const task = store.tasks.getTask(taskId);
  const stage = task ? setupStage(store, task.id) : null;
  const project = task ? store.tasks.getProject(task.project_id) : null;
  if (!task || !stage || !project) return ["connection", "cwd", "model"];
  const gaps: StageEnvGap[] = [];
  if (!(stage.connection_id ?? project.default_connection_id ?? "").trim()) gaps.push("connection");
  if (!(stage.cwd || project.default_cwd || "").trim()) gaps.push("cwd");
  if (candidatesOf(stage).length === 0) gaps.push("model");
  return gaps;
}

function candidatesOf(stage: TaskStageRow): ModelCandidate[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stage.model_candidates_json);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const record = item as { provider?: unknown; modeId?: unknown; thinkingOptionId?: unknown };
    if (typeof record.provider !== "string" || !record.provider.trim()) return [];
    return [{
      provider: record.provider.trim(),
      modeId: typeof record.modeId === "string" ? record.modeId : null,
      thinkingOptionId: typeof record.thinkingOptionId === "string" ? record.thinkingOptionId : null,
    }];
  });
}

function stagesFor(language: FolioLanguage, env: ResolvedEnv): WorkflowStageInput[] {
  const copy = taskCopy(language);
  const first = env.candidates[0];
  return [
    {
      position: 0,
      name: copy.analysisName,
      kind: "agent",
      prompt_template: copy.analysisPrompt,
      connection_id: env.connectionId,
      cwd: env.cwd,
      provider: first?.provider ?? null,
      mode_id: first?.modeId ?? null,
      thinking_option_id: first?.thinkingOptionId ?? null,
      model_candidates_json: JSON.stringify(env.candidates),
      isolate_workspace: 0,
      delay_seconds: null,
      wait_until: null,
      wait_until_time: null,
      wait_timezone: null,
      auto_advance: 1,
      default_reject_position: null,
      allow_agent_edit_task: 0,
      allow_agent_spawn_tasks: 0,
      allow_agent_edit_future_stages: 0,
      allow_agent_submit_setup_proposal: 1,
    },
    {
      position: 1,
      name: copy.confirmName,
      kind: "human_only",
      prompt_template: copy.confirmPrompt,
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
      auto_advance: 0,
      default_reject_position: 0,
      allow_agent_edit_task: 0,
      allow_agent_spawn_tasks: 0,
      allow_agent_edit_future_stages: 0,
      allow_agent_submit_setup_proposal: 0,
    },
  ];
}

function parseRequest(body: Record<string, unknown>): { autoStart: boolean; reuseExisting: boolean; connectionId?: string; cwd?: string; modelCandidates?: ModelCandidate[] } {
  if (body.autoStart !== undefined && typeof body.autoStart !== "boolean") {
    throw new HttpError(400, "bad_field", "autoStart 需要是布尔值。", undefined, "autoStart must be a boolean.");
  }
  if (body.reuseExisting !== undefined && typeof body.reuseExisting !== "boolean") {
    throw new HttpError(400, "bad_field", "reuseExisting 需要是布尔值。", undefined, "reuseExisting must be a boolean.");
  }
  if (body.connectionId !== undefined && body.connectionId !== null && typeof body.connectionId !== "string") {
    throw new HttpError(400, "bad_field", "connectionId 需要是文字。", undefined, "connectionId must be a string.");
  }
  if (body.cwd !== undefined && body.cwd !== null && typeof body.cwd !== "string") {
    throw new HttpError(400, "bad_field", "cwd 需要是文字。", undefined, "cwd must be a string.");
  }
  return {
    autoStart: body.autoStart === true,
    reuseExisting: body.reuseExisting !== false,
    connectionId: typeof body.connectionId === "string" ? body.connectionId : undefined,
    cwd: typeof body.cwd === "string" ? body.cwd : undefined,
    modelCandidates: body.modelCandidates === undefined ? undefined : parseCandidates(body.modelCandidates),
  };
}

function parseCandidates(value: unknown): ModelCandidate[] {
  if (!Array.isArray(value)) {
    throw new HttpError(400, "bad_field", "modelCandidates 需要是数组。", undefined, "modelCandidates must be an array.");
  }
  return value.map((item) => {
    if (!item || typeof item !== "object") {
      throw new HttpError(400, "bad_field", "模型候选不合法。", undefined, "A model candidate is invalid.");
    }
    const record = item as { provider?: unknown; modeId?: unknown; thinkingOptionId?: unknown };
    if (typeof record.provider !== "string" || !record.provider.trim()) {
      throw new HttpError(400, "bad_field", "模型候选缺少 provider。", undefined, "A model candidate needs a provider.");
    }
    return {
      provider: record.provider.trim(),
      modeId: typeof record.modeId === "string" && record.modeId.trim() ? record.modeId.trim() : null,
      thinkingOptionId: typeof record.thinkingOptionId === "string" && record.thinkingOptionId.trim() ? record.thinkingOptionId.trim() : null,
    };
  });
}

function taskCopy(language: FolioLanguage): {
  title: string;
  description: string;
  acceptance: string;
  nextAction: string;
  analysisName: string;
  confirmName: string;
  analysisPrompt: string;
  confirmPrompt: string;
} {
  if (language === "en") {
    return {
      title: "Analyze history and draft a setup plan",
      description: [
        "This task reads your Paseo history in the scope below, summarizes the projects you work on, the work you give agents, and how you review it, then submits a setup plan you can confirm. Nothing is created or changed before you confirm.",
        "",
        "Reading scope (edit this block; the analysis stage cannot change it):",
        "- Allow reading history: yes",
        "- Hosts: all connected hosts",
        "- Time range: last 30 days",
        "- Read session bodies: no",
        "- Exclude projects or paths: none",
      ].join("\n"),
      acceptance: "The comment states what was read and skipped, the main projects and habits, and a per-project workflow. Confirming on the page is what creates anything.",
      nextAction: "Review the reading scope, then start the workflow.",
      analysisName: "Analyze history and draft setup plan",
      confirmName: "Confirm setup proposal",
      analysisPrompt: ANALYSIS_EN,
      confirmPrompt: "Confirm the selected projects and workflows on this page. Nothing is written until you confirm. Sending the plan back returns it to analysis.",
    };
  }
  return {
    title: "分析历史会话并拟定初始化方案",
    description: [
      "这张任务按下面的范围只读分析你在 Paseo 上的历史会话，归纳正在做的项目、常交给 Agent 的工作，以及审查和验收习惯，并提交一份可勾选的初始化方案。确认前不会创建或修改任何项目和流程。",
      "",
      "读取范围（可直接改正文；分析阶段不能改这段）：",
      "- 允许读取历史会话：是",
      "- 宿主机：全部已连接宿主机",
      "- 时间范围：最近 30 天",
      "- 读取会话正文：否",
      "- 排除项目或目录：无",
    ].join("\n"),
    acceptance: "评论写清实际读取范围、主要项目与习惯，以及每个建议项目的专属流程。只有你在页面上确认后才会创建。",
    nextAction: "确认读取范围后开始流程。",
    analysisName: "分析历史并拟定初始化方案",
    confirmName: "确认初始化方案",
    analysisPrompt: ANALYSIS_ZH,
    confirmPrompt: "在页面上勾选要创建的项目和流程。确认前不会写入。打回会回到分析阶段。",
  };
}

const ANALYSIS_ZH = [
  "你正在做首次初始化。先用 get_task_context（mode=stage）读取任务正文里的读取范围和打回意见，再用 get_setup_context 看已有项目、流程和可用宿主机。",
  "只能用 list_setup_history 读取历史。只有正文明确允许「读取会话正文」时，才对少量代表会话调用 read_setup_history_session。不要扫描本机 CLI 会话文件。会话很多时先看 summary，再按活跃项目抽样。",
  "如果历史读取被关闭、范围内没有可用会话，或只有 Folio 自己的阶段会话，并且评论和打回里还没有负责人的补充：不要套用通用模板，不要调用 submit_setup_proposal 或 deliver_stage。用 add_comment 提出 3 到 5 个具体问题后结束本轮。",
  "有历史证据或负责人回复后：先 add_comment 写报告。报告必须写明实际读取和跳过的宿主机、时间范围、是否读了正文、总会话数和抽样数、排除项；主要项目、各类工作大致占比、审查、验收和模型习惯；每个建议导入的项目和专属流程的理由。报告里不能出现密码、令牌或密钥原文。",
  "然后调用 submit_setup_proposal。流程要贴合真实习惯，不要用通用模板。connectionId 和模型只能用 get_setup_context 里有效的值。不要开启 allowAgentSubmitSetupProposal。最后调用 deliver_stage，进入人工确认。",
  "被打回时，按打回意见和上一版方案更新报告，提交新版本后再 deliver_stage。",
].join("\n\n");

const ANALYSIS_EN = [
  "You are running first-time setup. Read get_task_context with mode=stage first, including the reading scope and any send-back notes, then get_setup_context for existing projects, workflows, and usable hosts.",
  "Read history only with list_setup_history. Call read_setup_history_session for a few representative sessions only when the task body explicitly allows session bodies. Do not scan local CLI session files. When there are many sessions, read summary first, then sample a few sessions per active project.",
  "If history reading is off, the scope has no usable sessions, or the only sessions belong to Folio stages, and the comments and send-back notes do not yet answer that: do not use a generic template, and do not call submit_setup_proposal or deliver_stage. Ask 3 to 5 specific questions with add_comment and end the turn.",
  "When you have history or a reply, write the report with add_comment first. State which hosts were read or skipped, the time range, whether bodies were read, the session count and sample size, and the exclusions. Include the main projects, rough share of work types, and review, acceptance, and model habits, plus why each suggested project and workflow fits. Never include passwords, tokens, or keys.",
  "Then call submit_setup_proposal. Workflows must follow the observed habits, not a generic template. Use only connectionId and model values from get_setup_context. Do not enable allowAgentSubmitSetupProposal. Then call deliver_stage so a person can confirm.",
  "If the plan is sent back, update the report from the reason and the previous draft, submit a new revision, and call deliver_stage again.",
].join("\n\n");

