import { createHash } from "node:crypto";
import type { FolioLanguage, TaskTemplateMigrationPreview, MigrationScope, MigrationStage } from "@shared/types.js";
import { isolationGroupKey, isolationRoles } from "@shared/workspace-isolation.js";
import { newId } from "../crypto.js";
import { STAGE_CONFIG_COLUMNS, type ConnectionRow, type DeskStore, type ProjectRow, type StageRunRow, type TaskRow, type TaskStageRow, type WorkflowStageRow } from "../db.js";
import { HttpError } from "../errors.js";
import { sameEndpoint } from "../paseo/endpoint-generation.js";
import { workspaceOriginCwd } from "./workflow-archive.js";
import { assertTaskNotClosed, isTaskClosed } from "./task-closure.js";

type Preview = TaskTemplateMigrationPreview;
type Actor = { kind: "human" | "agent" | "system"; name: string };
type Copy = Record<FolioLanguage, string>;
const copy = (zh: string, en: string): Copy => ({ "zh-CN": zh, en });

const OPEN_RUNS = new Set<StageRunRow["status"]>(["starting", "running", "waiting_human", "waiting_timer", "awaiting_delivery"]);
const PLAN_FORMAT = /^tm1_(?:prompts_only_)?[a-f0-9]{64}$/;

function parseScope(value: unknown): MigrationScope {
  if (value === undefined || value === "full") return "full";
  if (value === "prompts_only") return value;
  throw new HttpError(400, "bad_field", "迁移范围（scope）须为 full 或 prompts_only。", undefined,
    "Migration scope must be full or prompts_only.");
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
    if (PLAN_FORMAT.test(planToken) && planToken.startsWith("tm1_prompts_only_") !== (scope === "prompts_only")) throw stalePlan();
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
    if (delivered.size === deliveredStages.length) {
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
