import { createHash } from "node:crypto";
import type { FolioLanguage, TaskTemplateMigrationPreview, MigrationScope, MigrationStage } from "@shared/types.js";
import { isolationGroupKey, isolationRoles } from "@shared/workspace-isolation.js";
import { effectiveWorktreeEnabled } from "../project-fields.js";
import { newId } from "../crypto.js";
import { STAGE_CONFIG_COLUMNS, type ConnectionRow, type DeskStore, type ProjectRow, type StageRunRow, type TaskRow, type TaskStageRow, type WorkflowStageRow, type WorkflowTemplateRow } from "../db.js";
import { HttpError } from "../errors.js";
import { sameEndpoint } from "../paseo/endpoint-generation.js";
import { workspaceOriginCwd } from "./workflow-archive.js";
import { assertTaskNotClosed, isTaskClosed } from "./task-closure.js";

type Preview = TaskTemplateMigrationPreview;
type Actor = { kind: "human" | "agent" | "system"; name: string };
type Copy = Record<FolioLanguage, string>;
const copy = (zh: string, en: string): Copy => ({ "zh-CN": zh, en });

const OPEN_RUNS = new Set<StageRunRow["status"]>(["starting", "running", "waiting_human", "waiting_timer", "awaiting_delivery"]);
const PLAN_FORMAT = /^tm1_(?:prompts_only_|tail_)?[a-f0-9]{64}$/;

function tokenScope(planToken: string): MigrationScope | null {
  if (!PLAN_FORMAT.test(planToken)) return null;
  if (planToken.startsWith("tm1_tail_")) return "tail";
  if (planToken.startsWith("tm1_prompts_only_")) return "prompts_only";
  return "full";
}

function parseScope(value: unknown): MigrationScope {
  if (value === undefined || value === "full") return "full";
  if (value === "prompts_only" || value === "tail") return value;
  throw new HttpError(400, "bad_field", "迁移范围（scope）须为 full、prompts_only 或 tail。", undefined,
    "Migration scope must be full, prompts_only, or tail.");
}

export function previewTaskTemplateMigration(store: DeskStore, taskId: string, rawScope?: unknown, language?: FolioLanguage): Preview {
  const scope = parseScope(rawScope);
  // A read snapshot keeps the displayed comparison consistent even if another connection writes concurrently.
  return store.db.transaction(() => planMigration(store, taskId, scope, language).preview)();
}

export function migrateTaskTemplate(store: DeskStore, taskId: string, planToken: unknown, actor: Actor, rawScope?: unknown): { task: TaskRow; stages: TaskStageRow[] } {
  const scope = parseScope(rawScope);
  if (typeof planToken !== "string" || planToken.length > 128 || !planToken.trim()) {
    throw new HttpError(400, "bad_field", "缺少或无效的迁移预览令牌（planToken）。", undefined, "The migration preview token (planToken) is missing or invalid.");
  }
  return store.transaction(() => {
    const task = store.getTask(taskId);
    if (!task) throw new HttpError(404, "not_found", "任务不存在。");
    const presented = tokenScope(planToken);
    if (presented && presented !== scope) throw stalePlan();
    if (scope === "full") assertTaskNotClosed(task);
    const plan = planMigration(store, taskId, scope);
    if (PLAN_FORMAT.test(planToken) && plan.token !== planToken) throw stalePlan();
    const blocked = plan.blockingReasons[0];
    if (blocked) throw new HttpError(409, blocked.code,
      plan.blockingReasons.map(({ text }) => text["zh-CN"]).join(" "), undefined,
      plan.blockingReasons.map(({ text }) => text.en).join(" "));
    if (plan.preview.planToken !== planToken) throw stalePlan();

    const timestamp = new Date().toISOString();
    if (plan.scope === "prompts_only") {
      const names: string[] = [];
      for (const row of plan.preview.stageDiff) {
        if (!row.previous || !row.promptDiff) continue;
        store.updateActiveStagePrompt(taskId, row.previous.id, row.promptDiff.after, timestamp);
        names.push(row.previous.name);
      }
      store.insertActivity({
        id: newId("act"), task_id: taskId, actor_type: actor.kind, actor_name: actor.name, kind: "workflow_migrated", created_at: timestamp,
        body: `仅迁移阶段提示词：已更新 ${names.length} 个阶段（${names.join("、")}）。`,
      });
      return { task: plan.task, stages: store.listTaskStages(taskId) };
    }
    if (plan.scope === "tail") {
      if (!plan.tailWrite) throw stalePlan();
      store.replaceUnstartedTail({ ...plan.tailWrite, timestamp });
      const nextLabel = plan.tailWrite.nextStageName ?? "无";
      const promptLabel = plan.tailWrite.humanPromptUpdated ? "已更新" : "未更新";
      store.insertActivity({
        id: newId("act"), task_id: taskId, actor_type: actor.kind, actor_name: actor.name, kind: "workflow_migrated", created_at: timestamp,
        body: `增量尾巴迁移：保留 ${plan.tailWrite.retainedCount} 个阶段，当前阶段「${plan.tailWrite.currentName}」；尾巴 ${plan.tailWrite.oldTailCount} → ${plan.tailWrite.newTailCount}；之后首个阶段：${nextLabel}。人工当前阶段提示词${promptLabel}。模板级策略与保留阶段配置未同步。`,
      });
      return { task: store.getTask(taskId)!, stages: store.listTaskStages(taskId) };
    }
    if (!plan.template) throw stalePlan();
    store.replaceTaskStageSnapshot({
      taskId, template: plan.template, stages: plan.next, delivered: plan.delivered,
      currentTemplateStageId: plan.currentTemplateStageId, unlockStages: plan.unlockStages, previousAgentStages: plan.previousAgentStages, timestamp,
    });
    const { maxRejects, rejectLimitPrompt, archiveAgentOnStageDeliver, archiveWorkspaceOnWorkflowComplete, reuseStageAgent } = plan.preview.policyDiff;
    const policy = [
      maxRejects.before !== maxRejects.after && `打回提示阈值 ${maxRejects.before} → ${maxRejects.after}`,
      rejectLimitPrompt.before !== rejectLimitPrompt.after && `超限引导提示词${rejectLimitPrompt.after ? "已更新" : "已恢复为内置默认引导"}`,
      archiveAgentOnStageDeliver.before !== archiveAgentOnStageDeliver.after && `阶段交付后归档 Agent：${archiveAgentOnStageDeliver.after ? "开启" : "关闭"}`,
      archiveWorkspaceOnWorkflowComplete.before !== archiveWorkspaceOnWorkflowComplete.after && `流程完成后归档工作区：${archiveWorkspaceOnWorkflowComplete.after ? "开启" : "关闭"}`,
      reuseStageAgent.before !== reuseStageAgent.after && `优先复用同阶段 Agent：${reuseStageAgent.after ? "开启" : "关闭"}`,
    ].filter(Boolean).join("、");
    store.insertActivity({
      id: newId("act"), task_id: taskId, actor_type: actor.kind, actor_name: actor.name, kind: "workflow_migrated", created_at: timestamp,
      body: `迁移流程模板：${plan.previous.length} → ${plan.next.length} 个阶段；首个待执行阶段：${plan.preview.nextStage!.name}。${policy ? `策略变化：${policy}。` : "策略不变。"}已用打回次数不变。`,
    });
    return { task: store.getTask(taskId)!, stages: store.listTaskStages(taskId) };
  });
}

function stalePlan(): HttpError {
  return new HttpError(409, "migration_stale_plan", "预览已过期：模板、任务状态或解锁关联已变化，请重新预览后再确认。", undefined,
    "The preview expired because the template, task state, or unlock links changed. Preview again before confirming.");
}

function planMigration(store: DeskStore, taskId: string, scope: MigrationScope, language?: FolioLanguage) {
  const task = store.getTask(taskId);
  if (!task) throw new HttpError(404, "not_found", "任务不存在。");

  const previous = store.listTaskStages(taskId);
  const runs = store.listStageRuns(taskId);
  const template = task.template_id ? store.getWorkflowTemplate(task.template_id) : null;
  const next = template ? store.listWorkflowStages(template.id) : [];
  const removedIds = template ? new Set(store.listRemovedWorkflowStageIds(template.id)) : new Set<string>();
  const { mapping, ambiguous } = alignStages(previous, next, removedIds);
  const completed = task.status === "done" || task.workflow_state === "completed";
  const queued = task.workflow_state === "waiting_dependencies" || task.workflow_state === "waiting_slot";
  const deliveredStages = previous.filter((stage) => stage.status === "delivered");
  const unstarted = !completed && deliveredStages.length === 0 && (task.workflow_state === "idle" || (queued && runs.length === 0));
  const blockingReasons: { code: string; text: Copy }[] = [];
  const block = (code: string, text: Copy) => blockingReasons.push({ code, text });
  const warnings: Copy[] = [];
  const lastDelivered = deliveredStages.at(-1);
  const taskCategory = completed ? "completed" : unstarted ? "unstarted" : "in_progress";

  if (isTaskClosed(task)) block("migration_task_closed", copy("任务已关闭，不能迁移流程模板。", "This task is closed and cannot migrate workflow templates."));
  else if (completed) block("migration_task_completed", copy("已完成任务不能直接迁移。可先打回重开并等到安全切换点，或新建任务。",
    "Completed tasks cannot migrate directly. Send the task back and reach a safe stopping point, or create a new task."));
  else if (!previous.length) {
    block("migration_not_bound", copy("任务尚未绑定流程，启动时将直接使用最新模板。", "This task has no workflow snapshot yet. Starting it uses the latest template."));
  } else if (scope === "full") {
    const unsafe = unsafeState(task, runs, unstarted, queued, lastDelivered, previous.length);
    if (unsafe) block("migration_unsafe_state", unsafe);
  }
  if (previous.length > 0 && (!template || next.length === 0)) {
    block("migration_template_unavailable", !task.template_id ? copy("任务没有绑定流程模板。", "This task has no workflow template.")
      : !template ? copy("原流程模板已删除。", "The original workflow template was deleted.")
        : copy("原流程模板没有可用阶段。", "The original workflow template has no stages."));
  }

  if (scope === "prompts_only") {
    if (ambiguous.size) block("migration_ambiguous_mapping", copy("有阶段不能唯一对应新版阶段，无法安全迁移阶段提示词。",
      "Some stages cannot be matched uniquely. Their prompts cannot be migrated safely."));
    const stageDiff = describeStages(previous, next, mapping, ambiguous, null);
    const hasChanges = stageDiff.some((row) => row.promptDiff !== null);
    if (!blockingReasons.length && !hasChanges) block("migration_no_changes", copy("没有可迁移的阶段提示词变更。",
      "There are no stage prompt changes to migrate."));

    if (hasChanges) {
      warnings.push(copy("仅迁移阶段提示词不会中断或热改当前会话；新版提示词将在后续阶段执行或重入该阶段时生效。",
        "Migrating stage prompts does not interrupt or change a running session. Updated prompts take effect on future stage execution or re-entry."));
      for (const row of stageDiff) if (row.promptDiff && row.previous?.status === "delivered") {
        warnings.push(copy(`已交付阶段「${row.previous.name}」的提示词有更新，不会重跑；原交付保留在历史中。`,
          `The delivered stage “${row.previous.name}” has an updated prompt. It will not run again, and the original delivery stays in history.`));
      }
    }
    // Hash only snapshot identity and the matched prompt inputs, not run progress or policy edits.
    const token = `tm1_prompts_only_${createHash("sha256").update(JSON.stringify([
      scope, taskId, task.template_id, isTaskClosed(task), completed, template?.id,
      previous.map((old) => {
        const stage = mapping.get(old.id);
        return [old.id, old.source_stage_id, old.position, old.name, old.kind, old.prompt_template,
          ambiguous.has(old.id), stage?.id, stage?.kind, stage?.kind === old.kind ? stage.prompt_template : null];
      }),
    ])).digest("hex")}`;
    const canMigrate = blockingReasons.length === 0;
    const preview: Preview = {
      scope, taskCategory, canMigrate, hasChanges, planToken: canMigrate ? token : null,
      stageDiff, nextStage: null, policyDiff: comparePolicies(task, task), affectedUnlockLinks: [],
      ...localizedPreviewMessages(blockingReasons, warnings, language),
    };
    return { scope, token, preview, blockingReasons, task };
  }

  if (scope === "tail") {
    return planTail(store, {
      task, previous, runs, template, next, removedIds, mapping, ambiguous, completed, taskCategory, blockingReasons, language,
    });
  }

  const links = store.listTaskLinks(taskId);
  const project = store.getProject(task.project_id);

  const unlockStages: { linkId: string; templateStageId: string }[] = [];
  const affectedUnlockLinks: Preview["affectedUnlockLinks"] = [];
  for (const link of links) {
    if (link.source_task_id !== taskId || link.relation !== "blocks" || !link.unlock_stage_id) continue;
    const old = previous.find((stage) => stage.id === link.unlock_stage_id);
    const mapped = old && mapping.get(old.id);
    const target = store.getTask(link.target_task_id);
    const previousStageName = old?.name ?? store.getTaskStage(link.unlock_stage_id)?.name ?? link.unlock_stage_id;
    const targetTaskTitle = target?.title ?? link.target_task_id;
    affectedUnlockLinks.push({ id: link.id, targetTaskId: link.target_task_id, targetTaskTitle, previousStageName, nextStageName: mapped?.name ?? null, compatible: Boolean(mapped) });
    if (mapped) unlockStages.push({ linkId: link.id, templateStageId: mapped.id });
    else if (next.length) block("migration_unlock_stage_broken", copy(`下游任务「${targetTaskTitle}」（${link.target_task_id}）依赖「${previousStageName}」解锁。阶段已删除或不能唯一对应，请先调整解锁条件。`,
      `The downstream task “${targetTaskTitle}” (${link.target_task_id}) is unlocked by “${previousStageName}”. That stage was removed or cannot be matched uniquely. Update the unlock condition first.`));
  }

  const delivered = new Map<string, string | null>();
  const checkedConnections = new Map<string, number | null>();
  const workspaceSources = new Map<string, StageRunRow>();
  const workspaces = new Map<string, StageRunRow>();
  for (const run of runs) if (run.workspace_created_by_folio === 1 && run.paseo_workspace_id) workspaces.set(run.task_stage_id, run);
  if (next.length && !completed && !unstarted) {
    for (const stage of previous) {
      if (ambiguous.has(stage.id)) block("migration_ambiguous_mapping", copy(`旧阶段「${stage.name}」有同名同类型的候选，不能唯一对应新版阶段。`,
        `The old stage “${stage.name}” cannot be matched uniquely: multiple stages share its name and type.`));
    }
    if (deliveredStages.some((stage, index) => previous[index]?.id !== stage.id)) {
      block("migration_delivered_prefix_changed", copy("旧流程的已交付阶段不构成连续前缀，无法安全接续。",
        "The delivered stages do not form a continuous sequence at the start of the old workflow. Migration cannot continue safely."));
    } else {
      for (const [index, old] of deliveredStages.entries()) {
        const stage = mapping.get(old.id);
        if (!stage) {
          if (!ambiguous.has(old.id)) block("migration_delivered_stage_removed", copy(`已交付的阶段「${old.name}」在新版中已移除或没有对应阶段；不会把旧交付算作新版完成。`,
            `The delivered stage “${old.name}” was removed or has no match in the update. Its delivery will not be counted toward a different stage.`));
        } else if (stage.position !== index) {
          block("migration_delivered_prefix_changed", copy(`已交付的阶段「${old.name}」位置由第 ${index + 1} 段变为第 ${stage.position + 1} 段。请打回到受影响阶段之前再迁移，或继续使用旧流程。`,
            `The delivered stage “${old.name}” moved from position ${index + 1} to ${stage.position + 1}. Send the task back before the affected stages to migrate, or continue with the old workflow.`));
        } else if (stage.kind !== old.kind) {
          block("migration_delivered_stage_changed", copy(`已交付的阶段「${old.name}」改变了类型，不能沿用旧交付。`,
            `The delivered stage “${old.name}” changed type, so its original delivery cannot carry over.`));
        } else {
          if (stageConfigDiff(old, stage).configurationChanged) warnings.push(copy(`已交付阶段「${old.name}」的配置有更新，不会重跑；原交付保留在历史中。`,
            `The delivered stage “${old.name}” has updated settings. It will not run again, and the original delivery stays in history.`));
          delivered.set(stage.id, null);
          if (stage.kind !== "agent" || stage.isolate_workspace !== 1) continue;
          // Match against the actual worktree creation run, not old settings resolved with today's defaults.
          const source = (old.isolate_workspace === 1 ? workspaces.get(old.id) : undefined)
            ?? runs.find((run) => run.id === old.carried_workspace_run_id && run.workspace_created_by_folio === 1 && run.paseo_workspace_id);
          if (source) workspaceSources.set(stage.id, source);
        }
      }
    }
    if (delivered.size === deliveredStages.length && effectiveWorktreeEnabled(task, project)) {
      const roles = isolationRoles(next.map((stage) => ({ position: stage.position, kind: stage.kind,
        isolateWorkspace: stage.isolate_workspace === 1, groupKey: stageWorkspaceGroup(stage, project) })));
      for (const [position, role] of roles) {
        const owner = next[role.ownerPosition]!;
        if (!delivered.has(owner.id)) continue;
        if (role.role === "follower" && position < deliveredStages.length) continue;
        const stage = next[position]!;
        const source = workspaceSources.get(owner.id);
        const connectionId = owner.connection_id ?? project?.default_connection_id ?? null;
        const connection = connectionId ? store.getConnection(connectionId) : null;
        if (connectionId) checkedConnections.set(connectionId, connection?.endpoint_generation ?? null);
        const reason = workspaceConflict(source, connection, owner.cwd || stage.cwd);
        if (role.role === "owner" && !reason && source) delivered.set(owner.id, source.id);
        if (role.role === "follower" && reason) {
          block("migration_workspace_broken", copy(`待执行阶段「${stage.name}」需要复用已交付阶段「${owner.name}」的 worktree，但${reason["zh-CN"]}。`,
            `The pending stage “${stage.name}” needs the worktree from the delivered stage “${owner.name}”, but ${reason.en}.`));
        }
      }
    }
  }

  const policyDiff = comparePolicies(task, template ?? task);
  const stageDiff = describeStages(previous, next, mapping, ambiguous, { delivered, runs });
  const hasChanges = next.length > 0 && (stageDiff.some((item) => item.action !== "unchanged")
    || Object.values(policyDiff).some(({ before, after }) => before !== after));
  const firstPending = next[unstarted ? 0 : deliveredStages.length];
  if (!blockingReasons.length && !firstPending) block("migration_no_remaining_stage", copy("新版流程已无剩余待执行阶段，迁移不能直接结单。",
    "No stages remain in the updated workflow. Migration cannot complete the task directly."));
  if (!blockingReasons.length && !hasChanges) block("migration_no_changes", copy("当前任务已是最新模板快照，无需迁移。",
    "This task already uses the latest template snapshot. No migration is needed."));
  const canMigrate = blockingReasons.length === 0;
  if (canMigrate) {
    if (runs.some((run) => previous.some((stage) => stage.id === run.task_stage_id))) warnings.push(copy("旧阶段的交付和运行尝试留在任务的历史记录中。",
      "Deliveries and attempts from previous stages stay in this task’s history."));
    if (task.workflow_state === "idle") warnings.push(copy("迁移后保持未启动，请手动启动流程。", "The workflow will stay unstarted after migration. Start it manually."));
    if (task.workflow_state === "waiting_human") warnings.push(copy("迁移后保持待人工推进，请手动进入下一阶段，不会自动启动。",
      "The workflow stays paused after migration. Advance to the next stage manually."));
    if (task.workflow_state === "failed") warnings.push(copy("迁移后保持失败状态，不会自动启动。要接续，请打回重做并选择下方流程中的新当前阶段。",
      "The workflow stays failed after migration. To continue, use Send back and select the new current stage."));
    if (queued) warnings.push(copy("迁移后保留原等待状态，不绕过依赖或并发限制，也不会在确认时派发。",
      "The workflow keeps its place in the queue. Confirming does not dispatch a run or bypass dependencies or concurrency limits."));
  }
  const token = `tm1_${createHash("sha256").update(JSON.stringify([
    task, previous, runs, template, next, [...removedIds], links, affectedUnlockLinks,
    project?.default_connection_id, project?.default_cwd, [...checkedConnections],
  ])).digest("hex")}`;
  const preview: Preview = {
    scope, taskCategory, canMigrate, hasChanges, planToken: canMigrate ? token : null,
    stageDiff, nextStage: canMigrate && firstPending ? displayStage(firstPending) : null,
    policyDiff, affectedUnlockLinks, ...localizedPreviewMessages(blockingReasons, warnings, language),
  };
  const currentTemplateStageId = task.workflow_state === "idle" ? null
    : task.workflow_state === "waiting_human" && lastDelivered ? mapping.get(lastDelivered.id)?.id ?? null
      : firstPending?.id ?? null;
  const previousAgentStages = new Map<string, string>();
  for (const old of previous) {
    const stage = mapping.get(old.id);
    if (old.kind === "agent" && stage?.kind === "agent") previousAgentStages.set(stage.id, old.id);
  }
  return { scope, token, preview, blockingReasons, previous, template, next, delivered, currentTemplateStageId, unlockStages, previousAgentStages };
}

function localizedPreviewMessages(blockingReasons: { code: string; text: Copy }[], warnings: Copy[], language?: FolioLanguage) {
  return {
    blockingReasons: blockingReasons.map(({ code, text }) => ({ code, message: text[language ?? "zh-CN"], ...(language && { messageByLanguage: text }) })),
    warnings: warnings.map((text) => text[language ?? "zh-CN"]),
    ...(language && { warningsByLanguage: { "zh-CN": warnings.map((text) => text["zh-CN"]), en: warnings.map((text) => text.en) } }),
  };
}

type TailWrite = {
  taskId: string;
  currentPosition: number;
  tail: WorkflowStageRow[];
  previousAgentStages: Map<string, string>;
  humanPrompt: { stageId: string; prompt: string } | null;
  unlockStages: { linkId: string; templateStageId: string }[];
  retainedCount: number;
  currentName: string;
  oldTailCount: number;
  newTailCount: number;
  nextStageName: string | null;
  humanPromptUpdated: boolean;
};

function planTail(store: DeskStore, input: {
  task: TaskRow;
  previous: TaskStageRow[];
  runs: StageRunRow[];
  template: WorkflowTemplateRow | null;
  next: WorkflowStageRow[];
  removedIds: Set<string>;
  mapping: Map<string, WorkflowStageRow>;
  ambiguous: Set<string>;
  completed: boolean;
  taskCategory: Preview["taskCategory"];
  blockingReasons: { code: string; text: Copy }[];
  language?: FolioLanguage;
}) {
  const { task, previous, runs, template, next, removedIds, mapping, ambiguous, completed, taskCategory, blockingReasons, language } = input;
  const warnings: Copy[] = [];
  const block = (code: string, text: Copy) => {
    if (!blockingReasons.some((item) => item.code === code && item.text["zh-CN"] === text["zh-CN"])) blockingReasons.push({ code, text });
  };
  const project = store.getProject(task.project_id);
  const links = store.listTaskLinks(task.id);
  const checked = new Map<string, number | null>();
  const sources: unknown[] = [];
  const noteConnection = (id: string | null | undefined) => {
    if (!id || checked.has(id)) return;
    checked.set(id, store.getConnection(id)?.endpoint_generation ?? null);
  };
  noteConnection(project?.default_connection_id);
  const current = task.current_stage_id ? previous.find((stage) => stage.id === task.current_stage_id) : undefined;
  const seal = (stage: TaskStageRow | WorkflowStageRow) => STAGE_CONFIG_COLUMNS.map((column) => stage[column]);
  const token = () => `tm1_tail_${createHash("sha256").update(JSON.stringify([
    task.id, isTaskClosed(task), completed, task.current_stage_id, task.current_run_id, task.pending_stage_rejection_json,
    template?.id ?? null, [...removedIds].sort(),
    next.map((stage) => [stage.id, stage.position, stage.kind, ...seal(stage)]),
    previous.filter((stage) => !current || stage.position <= current.position).map((stage) => [
      stage.id, stage.position, stage.kind, stage.status, stage.source_stage_id,
      stage.id === current?.id && stage.kind === "human_only" ? stage.prompt_template : null,
    ]),
    previous.filter((stage) => current && stage.position > current.position).map((stage) => [
      stage.id, stage.position, stage.kind, stage.status, stage.source_stage_id, ...seal(stage),
    ]),
    runs.filter((run) => current && previous.some((stage) => stage.id === run.task_stage_id && stage.position > current.position))
      .map((run) => [run.id, run.task_stage_id, run.status]).sort(),
    links.filter((link) => link.source_task_id === task.id && link.relation === "blocks")
      .map((link) => [link.id, link.unlock_stage_id, link.target_task_id]).sort(),
    project?.default_connection_id ?? null, project?.default_cwd ?? null, [...checked.entries()].sort(), sources,
  ])).digest("hex")}`;
  const finish = (
    tailWrite: TailWrite | null,
    stageDiff: Preview["stageDiff"],
    nextStage: MigrationStage | null,
    hasChanges: boolean,
    affectedUnlockLinks: Preview["affectedUnlockLinks"],
  ) => {
    const issued = token();
    const canMigrate = blockingReasons.length === 0 && tailWrite !== null;
    const preview: Preview = {
      scope: "tail", taskCategory, canMigrate, hasChanges, planToken: canMigrate ? issued : null,
      stageDiff, nextStage: canMigrate ? nextStage : null, policyDiff: comparePolicies(task, task), affectedUnlockLinks,
      ...localizedPreviewMessages(blockingReasons, canMigrate ? warnings : [], language),
    };
    return { scope: "tail" as const, token: issued, preview, blockingReasons, task, tailWrite: canMigrate ? tailWrite : null };
  };
  if (blockingReasons.length || !template || next.length === 0 || previous.length === 0) return finish(null, [], null, false, []);
  if (!current) {
    block("migration_tail_no_current_stage", copy(
      "任务没有可定位的当前阶段，不能只替换后续阶段。未启动的任务请使用全量迁移。",
      "This task has no current stage, so later stages cannot be replaced on their own. Use full migration before the workflow starts.",
    ));
    return finish(null, [], null, false, []);
  }

  const c = current.position;
  for (const stage of previous) {
    if (!ambiguous.has(stage.id)) continue;
    block("migration_ambiguous_mapping", copy(
      `旧阶段「${stage.name}」有同名同类型的候选，不能唯一对应新版阶段。`,
      `The old stage “${stage.name}” cannot be matched uniquely: multiple stages share its name and type.`,
    ));
    break;
  }
  for (let index = 0; index < c; index += 1) {
    const old = previous[index];
    if (!old || old.position !== index) {
      block("migration_delivered_prefix_changed", copy(
        "当前阶段之前的阶段不构成连续前缀，不能只替换后续阶段。",
        "Stages before the current one are not a continuous prefix, so later stages cannot be replaced on their own.",
      ));
      break;
    }
    if (old.status !== "delivered") {
      block("migration_delivered_prefix_changed", copy(
        `当前阶段之前的阶段「${old.name}」尚未交付，不能只替换后续阶段。`,
        `The stage “${old.name}” before the current one is not delivered, so later stages cannot be replaced on their own.`,
      ));
      continue;
    }
    if (ambiguous.has(old.id)) continue;
    const mapped = mapping.get(old.id);
    if (!mapped) {
      block("migration_delivered_stage_removed", copy(
        `已交付的阶段「${old.name}」在新版中已移除或没有对应阶段；不会把旧交付算作新版完成。`,
        `The delivered stage “${old.name}” was removed or has no match in the update. Its delivery will not be counted toward a different stage.`,
      ));
    } else if (mapped.position !== index) {
      block("migration_delivered_prefix_changed", copy(
        `已交付的阶段「${old.name}」位置由第 ${index + 1} 段变为第 ${mapped.position + 1} 段。请打回到受影响阶段之前再迁移，或继续使用旧流程。`,
        `The delivered stage “${old.name}” moved from position ${index + 1} to ${mapped.position + 1}. Send the task back before the affected stages to migrate, or continue with the old workflow.`,
      ));
    } else if (mapped.kind !== old.kind) {
      block("migration_delivered_stage_changed", copy(
        `已交付的阶段「${old.name}」改变了类型，不能沿用旧交付。`,
        `The delivered stage “${old.name}” changed type, so its original delivery cannot carry over.`,
      ));
    }
  }
  const mappedCurrent = mapping.get(current.id);
  if (!ambiguous.has(current.id)) {
    if (!mappedCurrent) {
      block("migration_current_stage_changed", copy(
        `当前阶段「${current.name}」在新版中已删除或没有对应阶段。`,
        `The current stage “${current.name}” was removed or has no match in the template.`,
      ));
    } else if (mappedCurrent.kind !== current.kind) {
      block("migration_current_stage_changed", copy(
        `当前阶段「${current.name}」改变了类型。`,
        `The current stage “${current.name}” changed type.`,
      ));
    } else if (mappedCurrent.position !== c) {
      block("migration_current_stage_changed", copy(
        `当前阶段「${current.name}」位置由第 ${c + 1} 段变为第 ${mappedCurrent.position + 1} 段。`,
        `The current stage “${current.name}” moved from position ${c + 1} to ${mappedCurrent.position + 1}.`,
      ));
    }
  }
  const oldTail = previous.filter((stage) => stage.position > c);
  for (const stage of oldTail) {
    const open = runs.some((run) => run.task_stage_id === stage.id && (OPEN_RUNS.has(run.status) || Boolean(run.unreconciled_nonce) || Boolean(run.paseo_unreachable_at)));
    if (stage.status !== "pending" || open) {
      block("migration_tail_started", copy(
        `当前阶段之后的阶段「${stage.name}」已经开始，或仍有未结束的运行，不能替换。`,
        `The stage “${stage.name}” after the current one has started or still has an open run, so it cannot be replaced.`,
      ));
      break;
    }
  }
  const aligned = Boolean(mappedCurrent && mappedCurrent.kind === current.kind && mappedCurrent.position === c && !ambiguous.has(current.id));
  const newTail = aligned ? next.filter((stage) => stage.position > c) : [];
  if (aligned && current.status === "delivered" && newTail.length === 0) {
    block("migration_no_remaining_stage", copy(
      "新版流程已无剩余待执行阶段，迁移不能直接结单。",
      "No stages remain in the updated workflow. Migration cannot complete the task directly.",
    ));
  }
  const humanPromptUpdated = Boolean(aligned && mappedCurrent && current.kind === "human_only" && current.prompt_template !== mappedCurrent.prompt_template);
  const tailChanged = aligned && (oldTail.length !== newTail.length || oldTail.some((old, index) => {
    const stage = newTail[index];
    return !stage || old.position !== stage.position || old.kind !== stage.kind || old.source_stage_id !== stage.id || stageConfigDiff(old, stage).configurationChanged;
  }));
  const hasChanges = tailChanged || humanPromptUpdated;
  const withHistory = new Set(runs.map((run) => run.task_stage_id));
  const stageDiff: Preview["stageDiff"] = [];
  const used = new Set<string>();
  for (const old of previous) {
    const mapped = mapping.get(old.id);
    if (old.position <= c) {
      if (mapped) used.add(mapped.id);
      const promptDiff = humanPromptUpdated && old.id === current.id && mapped ? { before: old.prompt_template, after: mapped.prompt_template } : null;
      stageDiff.push({
        previous: { ...displayStage(old), status: old.status }, next: displayStage(old),
        action: ambiguous.has(old.id) ? "ambiguous" : promptDiff ? "updated" : "unchanged",
        configurationChanged: promptDiff !== null, otherConfigurationChanged: false, promptDiff,
        resultStatus: old.status === "delivered" ? "delivered" : null, kept: true,
      });
      continue;
    }
    if (ambiguous.has(old.id) || !mapped || mapped.position <= c) {
      stageDiff.push({
        previous: { ...displayStage(old), status: old.status }, next: mapped && mapped.position > c ? displayStage(mapped) : null,
        action: ambiguous.has(old.id) ? "ambiguous" : "removed", configurationChanged: false, otherConfigurationChanged: false, promptDiff: null,
        resultStatus: withHistory.has(old.id) ? "archived_history" : null,
      });
      continue;
    }
    used.add(mapped.id);
    const config = stageConfigDiff(old, mapped);
    stageDiff.push({
      previous: { ...displayStage(old), status: old.status }, next: displayStage(mapped),
      action: mapped.position !== old.position ? "reordered" : config.configurationChanged || old.source_stage_id !== mapped.id ? "updated" : "unchanged",
      ...config, resultStatus: "pending",
    });
  }
  for (const stage of next) {
    if (stage.position <= c || used.has(stage.id)) continue;
    stageDiff.push({
      previous: null, next: displayStage(stage), action: "added", configurationChanged: false,
      otherConfigurationChanged: false, promptDiff: null, resultStatus: "pending",
    });
  }
  if (blockingReasons.length) return finish(null, stageDiff, newTail[0] ? displayStage(newTail[0]) : null, hasChanges, []);
  if (!hasChanges) {
    block("migration_no_changes", copy(
      "当前阶段之后已与新版一致；保留阶段与策略差异不在本范围。",
      "Stages after the current one already match the template. Differences in kept stages and policies are outside this scope.",
    ));
    return finish(null, stageDiff, null, false, []);
  }

  const affectedUnlockLinks: Preview["affectedUnlockLinks"] = [];
  const unlockStages: { linkId: string; templateStageId: string }[] = [];
  for (const link of links) {
    if (link.source_task_id !== task.id || link.relation !== "blocks" || !link.unlock_stage_id) continue;
    const old = previous.find((stage) => stage.id === link.unlock_stage_id);
    if (!old || old.position <= c) continue;
    const mapped = mapping.get(old.id);
    const compatible = Boolean(mapped && mapped.position > c && !ambiguous.has(old.id));
    const target = store.getTask(link.target_task_id);
    affectedUnlockLinks.push({
      id: link.id, targetTaskId: link.target_task_id, targetTaskTitle: target?.title ?? link.target_task_id,
      previousStageName: old.name, nextStageName: compatible ? mapped?.name ?? null : null, compatible,
    });
    if (compatible && mapped) unlockStages.push({ linkId: link.id, templateStageId: mapped.id });
    else block("migration_unlock_stage_broken", copy(
      `下游任务「${target?.title ?? link.target_task_id}」（${link.target_task_id}）依赖「${old.name}」解锁。阶段已删除或不能唯一对应，请先调整解锁条件。`,
      `The downstream task “${target?.title ?? link.target_task_id}” (${link.target_task_id}) is unlocked by “${old.name}”. That stage was removed or cannot be matched uniquely. Update the unlock condition first.`,
    ));
  }

  // Compare isolation on the snapshot migration will leave behind, not on the template alone.
  // Retained rows keep their old settings, so a template-only isolation change must not silently retarget a worktree.
  if (effectiveWorktreeEnabled(task, project)) {
  const compositeRoles = isolationRoles([
    ...previous.filter((stage) => stage.position <= c).map((stage) => ({
      position: stage.position, kind: stage.kind, isolateWorkspace: stage.isolate_workspace === 1,
      groupKey: isolationGroupKey(stage.connection_id ?? project?.default_connection_id ?? null, stage.cwd || project?.default_cwd || null),
    })),
    ...newTail.map((stage) => ({
      position: stage.position, kind: stage.kind, isolateWorkspace: stage.isolate_workspace === 1,
      groupKey: stageWorkspaceGroup(stage, project),
    })),
  ]);
  const templateRoles = isolationRoles(next.map((stage) => ({
    position: stage.position, kind: stage.kind, isolateWorkspace: stage.isolate_workspace === 1,
    groupKey: stageWorkspaceGroup(stage, project),
  })));
  const workspaces = new Map<string, StageRunRow>();
  for (const run of runs) if (run.workspace_created_by_folio === 1 && run.paseo_workspace_id) workspaces.set(run.task_stage_id, run);
  for (const stage of newTail) {
    if (stage.kind !== "agent") continue;
    const compositeRole = compositeRoles.get(stage.position);
    const templateRole = templateRoles.get(stage.position);
    const same = compositeRole?.role === templateRole?.role && compositeRole?.ownerPosition === templateRole?.ownerPosition;
    if (Boolean(compositeRole) !== Boolean(templateRole) || (compositeRole && templateRole && !same)) {
      block("migration_workspace_broken", copy(
        `保留阶段的隔离设置与新版不同，待执行阶段「${stage.name}」不能按新版复用 worktree。请到安全切换点使用全量迁移。`,
        `Kept stages use different workspace isolation from the updated template, so “${stage.name}” cannot reuse a worktree as the new template requires. Use full migration at a safe stopping point.`,
      ));
      continue;
    }
    if (!compositeRole || compositeRole.role !== "follower" || compositeRole.ownerPosition >= c) continue;
    const owner = previous.find((item) => item.position === compositeRole.ownerPosition);
    if (!owner) continue;
    const connectionId = owner.connection_id ?? project?.default_connection_id ?? null;
    noteConnection(connectionId);
    const connection = connectionId ? store.getConnection(connectionId) : null;
    const source = (owner.isolate_workspace === 1 ? workspaces.get(owner.id) : undefined)
      ?? runs.find((run) => run.id === owner.carried_workspace_run_id && run.workspace_created_by_folio === 1 && run.paseo_workspace_id);
    sources.push([owner.id, source?.id ?? null, source?.paseo_workspace_id ?? null, source?.connection_id ?? null, source?.paseo_endpoint_generation ?? null, source ? workspaceOriginCwd(source) : null]);
    const reason = workspaceConflict(source, connection, owner.cwd || stage.cwd);
    if (reason) block("migration_workspace_broken", copy(
      `待执行阶段「${stage.name}」需要复用已交付阶段「${owner.name}」的 worktree，但${reason["zh-CN"]}。`,
      `The pending stage “${stage.name}” needs the worktree from the delivered stage “${owner.name}”, but ${reason.en}.`,
    ));
  }
  }
  if (blockingReasons.length) return finish(null, stageDiff, newTail[0] ? displayStage(newTail[0]) : null, hasChanges, affectedUnlockLinks);

  warnings.push(copy("这次迁移不中断、不热改当前运行。", "This migration does not interrupt or hot-edit the current run."));
  warnings.push(copy("被替换的后续阶段仍保留在历史记录中。", "Replaced later stages stay in history."));
  warnings.push(newTail[0]
    ? copy(`当前阶段完成后进入「${newTail[0].name}」。`, `After the current stage finishes, the workflow enters “${newTail[0].name}”.`)
    : copy("当前阶段完成后没有后续阶段，按既有末段规则结单。", "After the current stage finishes, no stages remain and the task completes under the existing final-stage rule."));
  if (mappedCurrent && current.kind !== "human_only" && current.prompt_template !== mappedCurrent.prompt_template) {
    warnings.push(copy(
      "当前阶段提示词本次不应用；如需更新库存提示词，另用仅迁移阶段提示词。",
      "The current stage prompt is not applied this time. Use stage-prompts-only migration to update the stored prompt.",
    ));
  }
  for (const old of previous) {
    if (old.position > c) continue;
    const mapped = mapping.get(old.id);
    if (!mapped) continue;
    const diff = stageConfigDiff(old, mapped);
    const appliedPrompt = old.id === current.id && humanPromptUpdated;
    const skippedPrompt = Boolean(diff.promptDiff) && !appliedPrompt && !(old.id === current.id && current.kind !== "human_only");
    if (mapped.name !== old.name) warnings.push(copy(
      `保留阶段「${old.name}」与新版名称「${mapped.name}」不同，本次不改名。`,
      `The kept stage “${old.name}” is named “${mapped.name}” in the template. This migration does not rename it.`,
    ));
    const otherThanName = STAGE_CONFIG_COLUMNS.some((column) => column !== "prompt_template" && column !== "name" && old[column] !== mapped[column]);
    if (otherThanName || skippedPrompt) warnings.push(copy(
      `保留阶段「${old.name}」与新版的配置差异本次不更新。`,
      `Settings on the kept stage “${old.name}” differ from the template and will not be updated.`,
    ));
  }
  const policy = comparePolicies(task, template);
  const policyText: Copy[] = [];
  if (policy.maxRejects.before !== policy.maxRejects.after) policyText.push(copy(`打回提示阈值 ${policy.maxRejects.before} → ${policy.maxRejects.after}`, `send-back threshold ${policy.maxRejects.before} → ${policy.maxRejects.after}`));
  if (policy.rejectLimitPrompt.before !== policy.rejectLimitPrompt.after) policyText.push(copy("超限引导提示词", "send-back guidance"));
  if (policy.archiveAgentOnStageDeliver.before !== policy.archiveAgentOnStageDeliver.after) policyText.push(copy("阶段交付后归档 Agent", "archive Agent on delivery"));
  if (policy.archiveWorkspaceOnWorkflowComplete.before !== policy.archiveWorkspaceOnWorkflowComplete.after) policyText.push(copy("流程完成后归档工作区", "archive workspace on completion"));
  if (policy.reuseStageAgent.before !== policy.reuseStageAgent.after) policyText.push(copy("优先复用同阶段 Agent", "reuse the stage Agent"));
  if (policyText.length) warnings.push(copy(
    `模板级策略本次不同步：${policyText.map((item) => item["zh-CN"]).join("、")}。`,
    `Template policies are not synced: ${policyText.map((item) => item.en).join(", ")}.`,
  ));

  const previousAgentStages = new Map<string, string>();
  for (const old of oldTail) {
    const mapped = mapping.get(old.id);
    if (old.kind === "agent" && mapped?.kind === "agent" && mapped.position > c) previousAgentStages.set(mapped.id, old.id);
  }
  return finish({
    taskId: task.id, currentPosition: c, tail: newTail, previousAgentStages,
    humanPrompt: humanPromptUpdated && mappedCurrent ? { stageId: current.id, prompt: mappedCurrent.prompt_template } : null,
    unlockStages, retainedCount: c + 1, currentName: current.name, oldTailCount: oldTail.length, newTailCount: newTail.length,
    nextStageName: newTail[0]?.name ?? null, humanPromptUpdated,
  }, stageDiff, newTail[0] ? displayStage(newTail[0]) : null, true, affectedUnlockLinks);
}

function unsafeState(task: TaskRow, runs: StageRunRow[], unstarted: boolean, queued: boolean, lastDelivered: TaskStageRow | undefined, oldCount: number): Copy | null {
  const current = runs.find((item) => item.id === task.current_run_id);
  const open = runs.filter((run) => OPEN_RUNS.has(run.status)).reverse();
  const run = open.find((item) => item.id === task.current_run_id) ?? open[0];
  if (run) {
    const states = { starting: copy("正在启动", "starting"), running: copy("运行中", "running"), waiting_human: copy("等待人工处理", "waiting for human action"),
      waiting_timer: copy("定时等待尚未结束", "timer has not expired"), awaiting_delivery: run.error
        ? copy("执行报错，仍待补交付", "execution error; delivery is still pending")
        : copy("Agent 已停下，但仍待补交付", "the Agent stopped but has not delivered") };
    const state = run.paseo_unreachable_at ? copy("Paseo 通信中断，运行未确认结束", "Paseo disconnected; the run has not been confirmed finished")
      : run.unreconciled_nonce ? copy("启动结果待对账", "the launch result needs verification")
        : run.auto_reject_parked ? copy("达到自动打回上限，等待人工处理", "the automatic send-back limit was reached; human action is needed")
          : task.workflow_state === "blocked" ? copy("权限受阻", "blocked on permission") : states[run.status as keyof typeof states];
    return copy(`当前仍有未结束的阶段运行（${state["zh-CN"]}）。请先完成交付、人工处理，或等到运行确认终止后再迁移。`,
      `A stage run is still open (${state.en}). Deliver it, resolve it manually, or wait until the run is confirmed finished before migrating.`);
  }
  if (current?.paseo_unreachable_at || current?.unreconciled_nonce) return copy("当前运行仍有未确认的通信或启动结果，不能迁移。",
    "The current run has an unverified connection or launch result. Migration is unavailable.");
  if (queued && !task.current_run_id) return null;
  if (unstarted && task.workflow_state === "idle") return null;
  if (task.workflow_state === "waiting_human" && lastDelivered && lastDelivered.id === task.current_stage_id
      && lastDelivered.position < oldCount - 1
      && (!task.current_run_id || (lastDelivered.auto_advance === 0 && current?.status === "delivered" && current.task_stage_id === lastDelivered.id))) return null;
  if (task.workflow_state === "failed" && current?.status === "error" && current.finished_at && current.task_stage_id === task.current_stage_id) return null;
  return copy("任务尚未到达安全切换点。请等到阶段间暂停或当前失败运行确认结束后再迁移。",
    "The task is not at a safe stopping point. Wait for a pause between stages or confirmation that the failed run has ended." );
}

function alignStages(previous: TaskStageRow[], next: WorkflowStageRow[], removedIds: Set<string>) {
  const available = new Map(next.map((stage) => [stage.id, stage]));
  const mapping = new Map<string, WorkflowStageRow>();
  const ambiguous = new Set<string>();
  const legacy: TaskStageRow[] = [];
  const key = (stage: MigrationStage) => `${stage.kind}\0${stage.name.trim()}`;
  const activeIds = new Set(available.keys());
  for (const stage of previous) {
    const direct = stage.source_stage_id && available.get(stage.source_stage_id);
    if (direct) {
      mapping.set(stage.id, direct);
      available.delete(direct.id);
    } else if (stage.source_stage_id && activeIds.has(stage.source_stage_id)) {
      ambiguous.add(stage.id);
      for (const [id, match] of mapping) {
        if (match.id === stage.source_stage_id) { ambiguous.add(id); mapping.delete(id); break; }
      }
    } else if (!stage.source_stage_id || !removedIds.has(stage.source_stage_id)) legacy.push(stage);
  }
  const remaining = [...available.values()];
  for (const stage of legacy) {
    const nameKind = key(stage);
    const candidates = remaining.filter((item) => key(item) === nameKind);
    if (!candidates.length) continue;
    if (candidates.length === 1 && legacy.filter((item) => key(item) === nameKind).length === 1) mapping.set(stage.id, candidates[0]!);
    else ambiguous.add(stage.id);
  }
  return { mapping, ambiguous };
}

function stageConfigDiff(previous: TaskStageRow, next?: WorkflowStageRow, scope: MigrationScope = "full") {
  const promptDiff = next && (scope === "full" || previous.kind === next.kind) && previous.prompt_template !== next.prompt_template
    ? { before: previous.prompt_template, after: next.prompt_template } : null;
  const otherConfigurationChanged = Boolean(scope === "full" && next && STAGE_CONFIG_COLUMNS.some((column) =>
    column !== "prompt_template" && previous[column] !== next[column]));
  return { configurationChanged: promptDiff !== null || otherConfigurationChanged, otherConfigurationChanged, promptDiff };
}

function displayStage({ id, position, name, kind }: MigrationStage): MigrationStage {
  return { id, position, name, kind };
}

function describeStages(previous: TaskStageRow[], next: WorkflowStageRow[], mapping: Map<string, WorkflowStageRow>, ambiguous: Set<string>,
  full: { delivered: Map<string, string | null>; runs: StageRunRow[] } | null): Preview["stageDiff"] {
  const diff: Preview["stageDiff"] = [];
  const used = new Set<string>();
  const withHistory = full ? new Set(full.runs.map((run) => run.task_stage_id)) : null;
  for (const old of previous) {
    const stage = mapping.get(old.id);
    if (stage) used.add(stage.id);
    const configDiff = stageConfigDiff(old, stage, full ? "full" : "prompts_only");
    const promptSkipReason = full || ambiguous.has(old.id) ? undefined
      : !stage ? "removed" : stage.kind !== old.kind ? "kind_changed" : undefined;
    diff.push({
      previous: { ...displayStage(old), status: old.status }, next: stage ? displayStage(stage) : null, ...configDiff,
      action: ambiguous.has(old.id) ? "ambiguous" : !stage ? "removed" : stage.position !== old.position ? "reordered"
        : configDiff.configurationChanged || old.source_stage_id !== stage.id ? "updated" : "unchanged",
      ...(promptSkipReason && { promptSkipReason }),
      resultStatus: !full ? null : stage ? full.delivered.has(stage.id) ? "delivered" : "pending" : withHistory?.has(old.id) ? "archived_history" : null,
    });
  }
  for (const stage of next) if (!used.has(stage.id)) {
    diff.push({ previous: null, next: displayStage(stage), action: "added", configurationChanged: false,
      otherConfigurationChanged: false, promptDiff: null, resultStatus: full ? "pending" : null, ...(!full && { promptSkipReason: "added" }) });
  }
  return diff;
}

function comparePolicies(task: TaskRow, next: Pick<TaskRow, "max_rejects" | "reject_limit_prompt" | "archive_agent_on_stage_deliver" | "archive_workspace_on_workflow_complete" | "reuse_stage_agent">): Preview["policyDiff"] {
  return {
    maxRejects: { before: task.max_rejects, after: next.max_rejects },
    rejectLimitPrompt: { before: task.reject_limit_prompt, after: next.reject_limit_prompt },
    archiveAgentOnStageDeliver: { before: task.archive_agent_on_stage_deliver === 1, after: next.archive_agent_on_stage_deliver === 1 },
    archiveWorkspaceOnWorkflowComplete: { before: task.archive_workspace_on_workflow_complete === 1, after: next.archive_workspace_on_workflow_complete === 1 },
    reuseStageAgent: { before: task.reuse_stage_agent === 1, after: next.reuse_stage_agent === 1 },
    autoRejectCount: { before: task.auto_reject_count, after: task.auto_reject_count },
  };
}

function stageWorkspaceGroup(stage: WorkflowStageRow, project: ProjectRow | null): string {
  return isolationGroupKey(stage.connection_id ?? project?.default_connection_id ?? null, stage.cwd || project?.default_cwd || null);
}

function workspaceConflict(source: StageRunRow | undefined, connection: ConnectionRow | null, explicitCwd: string | null): Copy | null {
  if (!source) return copy("没有可复用的工作区记录", "there is no recorded Workspace to reuse");
  if (!sameEndpoint(source, connection)) return copy("新版宿主或连接端点与原 worktree 不同", "the updated host or endpoint differs from the original worktree’s");
  // Inheriting a changed project default does not move work already done in the original workspace.
  const originCwd = workspaceOriginCwd(source);
  if (explicitCwd && isolationGroupKey(null, explicitCwd) !== isolationGroupKey(null, originCwd)) {
    return originCwd ? copy(`新版明确指定的目录「${explicitCwd}」与原 worktree 的来源目录「${originCwd}」不同`,
      `the explicitly configured directory “${explicitCwd}” differs from the original worktree’s source directory “${originCwd}”`)
      : copy(`无法证实原 worktree 来自新版明确指定的目录「${explicitCwd}」`,
        `the original worktree cannot be verified as coming from the explicitly configured directory “${explicitCwd}”`);
  }
  return null;
}
