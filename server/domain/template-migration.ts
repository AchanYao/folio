import { createHash } from "node:crypto";
import { effectiveHostWeight } from "@shared/resource-pools.js";
import type { TokenPermission } from "@shared/token-permissions.js";
import type { FolioLanguage } from "@shared/dto/common.js";
import type { MigrationStage, TaskTemplateMigrationPreview, WorkflowPatchSummary } from "@shared/dto/workflow.js";
import { EMPTY_PATCH_SUMMARY } from "@shared/dto/workflow.js";
import { type FolioStore } from "../store/index.js";
import { TASK_STAGE_CONFIG_COLUMNS, type TaskStageRow } from "../store/workflow.js";
import type { PromptTemplateRow } from "../store/prompt-templates.js";
import { type StageRunRow } from "../store/stage-runs.js";
import { STAGE_CONFIG_COLUMNS, type WorkflowStageRow } from "../store/templates.js";
import type { TaskRow } from "../store/tasks.js";
import { HttpError, httpError } from "../errors.js";
import { assertWorkflowTopologyPermissions, topologyAfterStage } from "../token-auth.js";
import { ENGLISH_REQUEST, errorBody } from "../i18n.js";
import { isTaskClosed } from "./task-closure.js";
import { reconcileInboxNotificationTasks } from "./inbox-reconcile.js";
import { assertStageResourceWriteAuthority, isCurrentStageResourcesFrozen } from "./resource-pools/guards.js";
import { readSchedulingSettings } from "./resource-pools/settings.js";
import { hasPendingReviewBrief } from "./workflow/rules.js";
import { migrationPromptBindingChanged, migrationPromptDiff, migrationPromptTemplates } from "./template-migration-prompt.js";
import {
  applyWorkflowPatch, isolationField, partitionTaskStages, plannedStageId, tryCompileWorkflowPatch,
  type PatchActor, type StageFieldPatch, type WorkflowPatchOp,
} from "./workflow-patch.js";

type Preview = TaskTemplateMigrationPreview;
type Copy = Record<FolioLanguage, string>;
const copy = (zh: string, en: string): Copy => ({ "zh-CN": zh, en });
const COMMON = ["name", "prompt_template", "auto_advance"] as const;
const AGENT = ["provider", "mode_id", "thinking_option_id", "model_candidates_json", "timeout_seconds", "timeout_escalation", "allow_agent_edit_task", "allow_agent_edit_future_stages", "allow_agent_spawn_tasks", "allow_agent_submit_setup_proposal", "connection_id", "cwd", "isolate_workspace", "host_weight", "resource_claims_json", "role_id", "shared_prompt_id"] as const;
const DELAY = ["delay_seconds", "wait_until", "wait_until_time", "wait_timezone"] as const;

type Skip = { code: string; text: Copy };
type Slot = { id: string; origin: TaskStageRow | null; template: WorkflowStageRow | null };

export function previewTaskTemplateMigration(
  store: FolioStore,
  taskId: string,
  rawScope?: unknown,
  language?: FolioLanguage,
  options?: { includeTranslations?: boolean },
): Preview {
  rejectMigrationScope(rawScope);
  return store.db.transaction(() => planMigration(store, taskId, language, options?.includeTranslations !== false).preview)();
}

export function migrateTaskTemplate(
  store: FolioStore,
  taskId: string,
  planToken: unknown,
  actor: PatchActor & { permissions?: ReadonlySet<TokenPermission> },
  rawScope?: unknown,
  options?: { expectedTemplateVersion?: number },
): { task: TaskRow; stages: TaskStageRow[] } {
  rejectMigrationScope(rawScope);
  if (typeof planToken !== "string" || planToken.length > 128 || !planToken.trim()) {
    throw httpError(400, "bad_field", "template.plan_token");
  }
  return store.transaction(() => {
    const task = store.tasks.getTask(taskId);
    if (!task) throw httpError(404, "not_found", "task.not_found");
    if (options?.expectedTemplateVersion !== undefined) {
      const tpl = task.template_id ? store.templates.getWorkflowTemplate(task.template_id) : null;
      if (!tpl || tpl.version !== options.expectedTemplateVersion) throw stalePlan();
    }
    const plan = planMigration(store, taskId, "zh-CN");
    const hard = plan.preview.blockingReasons.find((reason) => reason.code === "migration_task_closed" || reason.code === "migration_task_completed" || reason.code === "migration_not_bound" || reason.code === "migration_template_unavailable" || reason.code === "review_brief_pending");
    if (hard) throw new HttpError(409, hard.code, hard.message, undefined, hard.messageByLanguage?.en ?? hard.message);
    if (plan.token !== planToken) throw stalePlan();
    if (!plan.preview.canMigrate) {
      const reasons = plan.preview.blockingReasons.length ? plan.preview.blockingReasons : plan.preview.skippedItems;
      const first = reasons[0];
      throw new HttpError(409, first?.code ?? "migration_no_changes",
        reasons.map((reason) => reason.message).join(" ") || "没有可应用的迁移补丁。", undefined,
        reasons.map((reason) => reason.messageByLanguage?.en ?? reason.message).join(" ") || "There is no migration patch to apply.");
    }
    if (actor.permissions || actor.kind === "agent") {
      const beforeStages = store.workflow.listTaskStages(taskId);
      const compiled = tryCompileWorkflowPatch(store, taskId, plan.ops);
      if (compiled.ok) {
        if (actor.permissions) {
          assertWorkflowTopologyPermissions(actor.permissions, beforeStages, compiled.stages.map(topologyAfterStage));
        }
        if (actor.kind === "agent") {
          assertStageResourceWriteAuthority(
            store,
            { kind: "agent", permissions: actor.permissions },
            { stages: beforeStages, projectId: task.project_id, resourceTemplateId: task.resource_template_id ?? null },
            {
              stages: compiled.stages.map((stage) => ({
                id: stage.id,
                kind: String(stage.config.kind),
                host_weight: (stage.config.host_weight as number | null | undefined) ?? null,
                resource_claims_json: typeof stage.config.resource_claims_json === "string" ? stage.config.resource_claims_json : "[]",
                allow_agent_dispatch: Number(stage.config.allow_agent_dispatch ?? 0),
              })),
              projectId: task.project_id,
              resourceTemplateId: task.resource_template_id ?? null,
            },
          );
        }
      }
    }
    const migrated = applyWorkflowPatch(store, taskId, plan.ops, actor);
    reconcileInboxNotificationTasks(store, [taskId], { includeDependents: true });
    return migrated;
  });
}

function rejectMigrationScope(value: unknown): void {
  if (value === undefined) return;
  throw httpError(400, "bad_field", "template.migration_scope");
}

function stalePlan(): HttpError {
  return httpError(409, "migration_stale_plan", "template.stale_plan");
}

function planMigration(store: FolioStore, taskId: string, language?: FolioLanguage, includeTranslations = true): { preview: Preview; token: string | null; ops: WorkflowPatchOp[] } {
  const task = store.tasks.getTask(taskId);
  if (!task) throw httpError(404, "not_found", "task.not_found");
  const previous = store.workflow.listTaskStages(taskId);
  const runs = store.runs.listStageRuns(taskId);
  const template = task.template_id ? store.templates.getWorkflowTemplate(task.template_id) : null;
  const next = template ? store.templates.listWorkflowStages(template.id) : [];
  const removedIds = template ? new Set(store.templates.listRemovedWorkflowStageIds(template.id)) : new Set<string>();
  const completed = task.status === "done" || task.workflow_state === "completed";
  const zones = partitionTaskStages(task, previous, runs);
  const taskCategory = completed ? "completed" : zones.delivered.length === 0 && task.current_stage_id == null ? "unstarted" : "in_progress";
  const blocking: Skip[] = [];
  if (isTaskClosed(task)) blocking.push({ code: "migration_task_closed", text: copy("任务已关闭，不能迁移流程模板。", "This task is closed and cannot migrate workflow templates.") });
  else if (completed) blocking.push({ code: "migration_task_completed", text: copy("已完成任务不能直接迁移。可先打回重开并等到安全切换点，或新建任务。", "Completed tasks cannot migrate directly. Send the task back and reach a safe stopping point, or create a new task.") });
  else if (!previous.length) blocking.push({ code: "migration_not_bound", text: copy("任务尚未绑定流程，启动时将直接使用最新模板。", "This task has no workflow snapshot yet. Starting it uses the latest template.") });
  else if (hasPendingReviewBrief(store, task.id, task.current_stage_id)) blocking.push({ code: "review_brief_pending", text: copy("当前阶段有待审阅的结构化简报，请先完成拍板后再迁移流程模板。", "This stage has a review brief awaiting human decision. Decide the brief before migrating the workflow template.") });
  if (previous.length > 0 && (!template || next.length === 0)) {
    blocking.push({ code: "migration_template_unavailable", text: !task.template_id
      ? copy("任务没有绑定流程模板。", "This task has no workflow template.")
      : !template ? copy("原流程模板已删除。", "The original workflow template was deleted.")
        : copy("原流程模板没有可用阶段。", "The original workflow template has no stages.") });
  }
  const prompts = blocking.length ? null : migrationPromptTemplates(store, next);
  if (!blocking.length && !prompts) blocking.push({ code: "bad_prompt_template", text: copy("流程模板引用了不存在的提示词模板，不能迁移。", "The workflow references a missing prompt template and cannot be migrated.") });
  if (blocking.length || !template || !prompts) {
    return { ops: [], token: null, preview: previewOf(task, null, false, taskCategory, false, false, null, blocking, [], [], EMPTY_PATCH_SUMMARY, [], null, [], language, includeTranslations) };
  }

  const hasDispatchStage = previous.some((stage) => stage.allow_agent_dispatch === 1);
  const excludedTemplateIds = new Set(next
    .filter((stage) => stage.allow_agent_dispatch === 1 || (hasDispatchStage && stage.name.trim() === "任务分发"))
    .map((stage) => stage.id));
  const alignment = alignStages(previous, next, removedIds, excludedTemplateIds);
  const dropped = new Set<string>();
  const workspaceIssues: Skip[] = [];
  let built = buildDraft(store, task, previous, runs, next, zones, alignment, dropped, excludedTemplateIds, prompts);
  for (let attempt = 0; attempt < previous.length + next.length + 2; attempt += 1) {
    let compiled: ReturnType<typeof tryCompileWorkflowPatch>;
    try {
      compiled = tryCompileWorkflowPatch(store, taskId, built.ops);
    } catch (error) {
      if (error instanceof HttpError && error.status === 400) {
        built = { ...built, ops: [], skips: [...built.skips, { code: error.code, text: copy(error.message, errorBody(error, ENGLISH_REQUEST).message) }] };
        break;
      }
      throw error;
    }
    if (compiled.ok) {
      built = { ...built, summary: compiled.dirty ? compiled.summary : EMPTY_PATCH_SUMMARY, ops: compiled.dirty ? built.ops : [] };
      break;
    }
    if (compiled.issue.code !== "migration_workspace_broken") {
      built = { ...built, ops: [], skips: [...built.skips, { code: compiled.issue.code, text: copy(compiled.issue.zh, compiled.issue.en) }] };
      break;
    }
    workspaceIssues.push({ code: compiled.issue.code, text: copy(compiled.issue.zh, compiled.issue.en) });
    const id = compiled.issue.stageId ?? "*";
    if (dropped.has(id)) {
      if (dropped.has("*")) {
        built = { ...built, ops: [], skips: [...built.skips.filter((item) => item.code !== "migration_workspace_broken"), ...workspaceIssues] };
        break;
      }
      dropped.add("*");
    } else dropped.add(id);
    built = buildDraft(store, task, previous, runs, next, zones, alignment, dropped, excludedTemplateIds, prompts);
  }
  if (workspaceIssues.length) {
    built = { ...built, skips: [...built.skips.filter((item) => item.code !== "migration_workspace_broken"), ...workspaceIssues] };
  }
  const skips = dedupeSkips(built.skips);
  const hasChanges = built.ops.length > 0;
  const blocked = hasChanges ? [] : skips.length ? skips : [{ code: "migration_no_changes", text: copy("当前任务已是最新模板快照，无需迁移。", "This task already uses the latest template snapshot. No migration is needed.") }];
  const token = hasChanges ? `wp1_${createHash("sha256").update(JSON.stringify([fingerprint(store, task, previous, runs, template.id, template.version, template.updated_at, next), built.ops, [...prompts.values()].map((row) => [row.id, row.version, row.updated_at])])).digest("hex")}` : null;
  return {
    ops: built.ops, token,
    preview: previewOf(task, {
      max_rejects: template.max_rejects, reject_limit_prompt: template.reject_limit_prompt,
      archive_agent_on_stage_deliver: template.archive_agent_on_stage_deliver,
      archive_workspace_on_workflow_complete: template.archive_workspace_on_workflow_complete,
      reuse_stage_agent: template.reuse_stage_agent,
    }, built.ops.some((op) => op.op === "update_policy"), taskCategory, hasChanges, hasChanges, token, blocked, hasChanges ? skips : [], built.warnings, hasChanges ? built.summary : EMPTY_PATCH_SUMMARY, built.stageDiff, built.nextStage, built.links, language, includeTranslations),
  };
}

function buildDraft(
  store: FolioStore,
  task: TaskRow,
  previous: TaskStageRow[],
  runs: StageRunRow[],
  next: WorkflowStageRow[],
  zones: ReturnType<typeof partitionTaskStages>,
  alignment: ReturnType<typeof alignStages>,
  dropped: Set<string>,
  excludedTemplateIds: Set<string>,
  prompts: ReadonlyMap<string, PromptTemplateRow>,
) {
  const { mapping, ambiguous, blockedTemplateIds } = alignment;
  const structural = !dropped.has("*");
  const skips: Skip[] = [];
  const warnings: Copy[] = [];
  const unstarted = zones.delivered.length === 0 && task.current_stage_id == null;
  const currentRow = previous.find((stage) => stage.id === task.current_stage_id);
  const pause = currentRow?.status === "delivered";
  const anchor = unstarted ? "all" as const : anchorOf(zones, mapping, ambiguous, currentRow);
  if (anchor === "none") skips.push({ code: "migration_unaligned", text: copy("在途任务与模板没有可对齐的阶段，已跳过结构增删和重排。", "No stage in this in-progress task matches the template, so structural edits were skipped.") });
  const historical = historicalTemplateIds(next, zones.delivered, mapping, ambiguous, anchor, pause, excludedTemplateIds);
  if (excludedTemplateIds.size > 0) warnings.push(copy("模板中的任务分发阶段不会迁入任务，不会生成可再次分发的后续阶段。", "Dispatch stages in the template are not migrated into the task, so no recursive dispatch stage is added."));
  const represented = new Map<string, string>();
  for (const stage of [...zones.delivered, ...zones.current]) {
    if (ambiguous.has(stage.id)) continue;
    const mapped = mapping.get(stage.id);
    if (mapped) represented.set(mapped.id, stage.id);
  }
  const links = store.tasks.listTaskLinks(task.id).filter((link) => link.source_task_id === task.id && link.relation === "blocks" && link.unlock_stage_id);
  const locked = new Set(links.map((link) => link.unlock_stage_id!));
  const withRuns = new Set(runs.map((run) => run.task_stage_id));
  const removes: TaskStageRow[] = [];
  const kept = new Map<string, TaskStageRow>();
  const inserts: { id: string; template: WorkflowStageRow }[] = [];
  if (structural && anchor !== "none") {
    for (const stage of zones.future) {
      if (ambiguous.has(stage.id)) {
        kept.set(stage.id, stage);
        skips.push({ code: "migration_ambiguous_mapping", text: copy(`阶段「${stage.name}」不能唯一对应模板阶段，已跳过。`, `Stage “${stage.name}” does not match a template stage uniquely and was skipped.`) });
        continue;
      }
      const mapped = mapping.get(stage.id);
      if (!mapped) {
        removes.push(stage);
        continue;
      }
      if (historical.has(mapped.id)) {
        kept.set(stage.id, stage);
        represented.set(mapped.id, stage.id);
        continue;
      }
      if (mapped.kind !== stage.kind) {
        if (locked.has(stage.id)) {
          kept.set(stage.id, stage);
          represented.set(mapped.id, stage.id);
          skips.push({ code: "migration_unlock_stage_broken", text: copy(`未开始阶段「${stage.name}」类型已变，但下游任务靠它解锁，已保留原阶段。`, `Pending stage “${stage.name}” changed type, but a downstream task unlocks on it, so the original stage stays.`) });
        } else if (dropped.has(plannedStageId(task.id, mapped.id))) {
          kept.set(stage.id, stage);
          represented.set(mapped.id, stage.id);
          skips.push({ code: "migration_workspace_broken", text: copy(`未开始阶段「${stage.name}」的类型替换会破坏 worktree，已保留原阶段。`, `Replacing pending stage “${stage.name}” would break its worktree, so the original stage stays.`) });
        } else {
          const id = plannedStageId(task.id, mapped.id);
          removes.push(stage);
          inserts.push({ id, template: mapped });
          represented.set(mapped.id, id);
        }
        continue;
      }
      kept.set(stage.id, stage);
      represented.set(mapped.id, stage.id);
    }
    for (const stage of next) {
      if (excludedTemplateIds.has(stage.id)) continue;
      if (historical.has(stage.id) || represented.has(stage.id) || blockedTemplateIds.has(stage.id)) continue;
      const id = plannedStageId(task.id, stage.id);
      if (dropped.has(id)) {
        skips.push({ code: "migration_workspace_broken", text: copy(`新阶段「${stage.name}」与已有 worktree 冲突，未插入。`, `New stage “${stage.name}” conflicts with an existing worktree and was not inserted.`) });
        continue;
      }
      inserts.push({ id, template: stage });
      represented.set(stage.id, id);
    }
  } else {
    for (const stage of zones.future) kept.set(stage.id, stage);
  }
  if (blockedTemplateIds.size) skips.push({ code: "migration_ambiguous_mapping", text: copy("有模板阶段对应不唯一，未猜测插入。", "Some template stages match more than one task stage, so they were not inserted.") });

  if (!structural) skips.push({ code: "migration_workspace_broken", text: copy("结构变更与 worktree 隔离冲突，已只保留不影响隔离的字段和策略补丁。", "Structural changes conflict with worktree isolation, so only non-isolation fields and policy patches remain.") });
  let removed = structural && anchor !== "none" ? removes : [];
  removed = removed.filter((stage) => {
    if (!locked.has(stage.id)) return true;
    kept.set(stage.id, stage);
    skips.push({ code: "migration_unlock_stage_broken", text: copy(`不能删除阶段「${stage.name}」：下游任务靠它解锁，已保留。`, `Stage “${stage.name}” cannot be removed because a downstream task unlocks on it. It was kept.`) });
    return false;
  });
  const futureLeft = zones.future.filter((stage) => !removed.some((item) => item.id === stage.id)).length + inserts.length;
  if (pause && zones.future.length > 0 && futureLeft === 0 && removed.length > 0) {
    for (const stage of removed) kept.set(stage.id, stage);
    skips.push({ code: "migration_no_remaining_stage", text: copy("已交付暂停之后还要留一个未开始阶段，未删除剩余阶段。", "A paused delivered stage must keep a pending stage, so the remaining stages were not removed.") });
    removed = [];
  }

  const futureOrder = orderFuture(zones.future, removed, kept, inserts, next, historical, represented, structural && anchor !== "none", excludedTemplateIds);
  const prefix = [...zones.delivered, ...zones.current];
  const finalIds = [...prefix.map((stage) => stage.id), ...futureOrder.map((slot) => slot.id)];
  const position = new Map(finalIds.map((id, index) => [id, index]));
  const ops: WorkflowPatchOp[] = [];
  if (structural && anchor !== "none") {
    for (const stage of removed) ops.push({ op: "remove_stage", stageId: stage.id });
    let at = prefix.length + zones.future.length - removed.length;
    for (const slot of futureOrder.filter((item) => !item.origin)) {
      const templateStage = slot.template!;
      const fields = fieldsFrom(templateStage, false, false);
      fields.default_reject_position = mapReject(next, templateStage, position, represented, position.get(slot.id) ?? 0, warnings);
      ops.push({ op: "insert_stage", at, id: slot.id, sourceStageId: templateStage.id, stage: { ...fields, name: templateStage.name, kind: templateStage.kind } });
      at += 1;
    }
    const survivingFuture = zones.future.filter((stage) => !removed.some((item) => item.id === stage.id)).map((stage) => stage.id);
    const desired = futureOrder.map((slot) => slot.id);
    const appended = [...survivingFuture, ...futureOrder.filter((slot) => !slot.origin).map((slot) => slot.id)];
    if (desired.length === appended.length && desired.some((id, index) => id !== appended[index])) ops.push({ op: "reorder_stages", stageIds: desired });
  }

  for (const stage of zones.current) {
    if (ambiguous.has(stage.id)) {
      skips.push({ code: "migration_ambiguous_mapping", text: copy(`当前阶段「${stage.name}」不能唯一对应模板阶段，已跳过。`, `Current stage “${stage.name}” does not match a template stage uniquely and was skipped.`) });
      continue;
    }
    const mapped = mapping.get(stage.id);
    if (!mapped) {
      skips.push({ code: "migration_current_stage_removed", text: copy(`模板已删除当前阶段「${stage.name}」，已保留该阶段。`, `The template no longer has current stage “${stage.name}”, so it was kept.`) });
      continue;
    }
    const kindChanged = mapped.kind !== stage.kind;
    if (kindChanged) skips.push({ code: "migration_current_kind_changed", text: copy(`当前阶段「${stage.name}」的类型已变，不能原地改类型，已保留原类型。`, `Current stage “${stage.name}” changed type. The type stays; it cannot be changed in place.`) });
    const fields = fieldsFrom(mapped, kindChanged, dropped.has(stage.id) || !structural);
    if (kindChanged && (stage.shared_prompt_id || mapped.shared_prompt_id)) delete fields.prompt_template;
    if (dropped.has(stage.id)) skips.push({ code: "migration_workspace_broken", text: copy(`当前阶段「${stage.name}」的连接、目录或隔离变更会破坏 worktree，已跳过这些字段。`, `Connection, directory, or isolation changes on current stage “${stage.name}” would break its worktree, so those fields were skipped.`) });
    const reject = mapReject(next, mapped, position, represented, position.get(stage.id) ?? stage.position, warnings);
    if (reject !== stage.default_reject_position) fields.default_reject_position = reject;
    const diff = onlyChanges(stage, fields);
    if (!kindChanged && stage.kind === "agent" && migrationPromptBindingChanged(stage, mapped, prompts)) diff.shared_prompt_id = mapped.shared_prompt_id;
    if (("host_weight" in diff || "resource_claims_json" in diff) && isCurrentStageResourcesFrozen(store, task, stage.id)) {
      delete diff.host_weight;
      delete diff.resource_claims_json;
      skips.push({
        code: "resource_claim_active",
        text: copy(
          `当前阶段「${stage.name}」已有已准入或未结清的运行，已跳过宿主机权重与资源占用变更。`,
          `Current stage “${stage.name}” has an admitted or active run, so host weight and resource claim changes were skipped.`,
        ),
      });
    }
    if (stage.status === "delivered" && "name" in diff) {
      delete diff.name;
      warnings.push(copy(`已交付阶段「${stage.name}」的名称保持不变，不会重跑；原交付保留。`, `Delivered stage “${stage.name}” keeps its name and will not run again. The original delivery stays.`));
    }
    if (Object.keys(diff).length) ops.push({ op: "update_stage", stageId: stage.id, fields: diff });
  }
  for (const slot of futureOrder) {
    if (!slot.origin || !slot.template || slot.template.kind !== slot.origin.kind) continue;
    if (ambiguous.has(slot.origin.id)) continue;
    const fields = fieldsFrom(slot.template, false, dropped.has(slot.origin.id));
    if (dropped.has(slot.origin.id)) skips.push({ code: "migration_workspace_broken", text: copy(`阶段「${slot.origin.name}」的 worktree 相关变更已跳过。`, `Worktree-related changes on stage “${slot.origin.name}” were skipped.`) });
    const reject = mapReject(next, slot.template, position, represented, position.get(slot.id) ?? slot.origin.position, warnings);
    if (reject !== slot.origin.default_reject_position) fields.default_reject_position = reject;
    const diff = onlyChanges(slot.origin, fields);
    if (slot.origin.kind === "agent" && migrationPromptBindingChanged(slot.origin, slot.template, prompts)) diff.shared_prompt_id = slot.template.shared_prompt_id;
    if (Object.keys(diff).length) ops.push({ op: "update_stage", stageId: slot.origin.id, fields: diff });
  }
  const policy = policyOp(task, store);
  if (policy) ops.push(policy);

  for (const stage of zones.delivered) {
    const mapped = ambiguous.has(stage.id) ? undefined : mapping.get(stage.id);
    if (!mapped) warnings.push(copy(`已交付阶段「${stage.name}」在新版中已删除、合并或无法对应，原阶段保持不变。`, `Delivered stage “${stage.name}” was removed, merged, or has no match. The original stage stays.`));
    else if (mapped.position !== stage.position || mapped.kind !== stage.kind || STAGE_CONFIG_COLUMNS.some((column) => !stageColumnEqual(stage, column, mapped[column])) || migrationPromptBindingChanged(stage, mapped, prompts)) {
      warnings.push(copy(`已交付阶段「${stage.name}」在模板中有变化，不会重跑，原交付保留。`, `Delivered stage “${stage.name}” differs in the template. It will not run again, and the original delivery stays.`));
    }
  }
  if (ops.length > 0 && task.workflow_state === "idle") warnings.push(copy("迁移后保持未启动，请手动启动流程。", "The workflow will stay unstarted after migration. Start it manually."));
  if (ops.length > 0 && task.workflow_state === "waiting_human") warnings.push(copy("迁移后保持待人工推进，不会自动启动，也不会中断当前会话。", "The workflow stays paused after migration. It does not start automatically or interrupt the current session."));
  if (ops.length > 0 && runs.some((run) => OPEN_STATUS[run.status] === true)) warnings.push(copy("运行中的会话不会被中断或热改；新配置在后续阶段执行或重入时生效。", "The running session is not interrupted or edited live. New settings apply when a later stage runs or this stage is re-entered."));

  const removedIds = new Set(removed.map((stage) => stage.id));
  const stageDiff = diffRows(previous, futureOrder, removedIds, ambiguous, position, withRuns, ops, prompts);
  const nextStage = finalIds.map((id) => {
    const origin = previous.find((stage) => stage.id === id);
    const slot = futureOrder.find((item) => item.id === id);
    const templateStage = slot?.template ?? (origin ? mapping.get(origin.id) : undefined);
    const delivered = origin?.status === "delivered" || origin?.status === "skipped";
    if (delivered) return null;
    return display(id, position.get(id) ?? 0, slot?.template?.name ?? templateStage?.name ?? origin?.name ?? "", (slot?.template?.kind ?? origin?.kind ?? "human_only"));
  }).find((stage) => stage) ?? null;
  const affected = links.map((link) => {
    const old = previous.find((stage) => stage.id === link.unlock_stage_id);
    const target = store.tasks.getTask(link.target_task_id);
    const keptStage = !removedIds.has(link.unlock_stage_id!);
    const renamed = futureOrder.find((slot) => slot.id === link.unlock_stage_id)?.template?.name;
    return {
      id: link.id, targetTaskId: link.target_task_id, targetTaskTitle: target?.title ?? link.target_task_id,
      previousStageName: old?.name ?? link.unlock_stage_id!, nextStageName: keptStage ? (renamed ?? old?.name ?? null) : null, compatible: keptStage,
    };
  });
  return { ops, skips, warnings, summary: EMPTY_PATCH_SUMMARY, stageDiff, nextStage, links: affected };
}

function orderFuture(
  future: TaskStageRow[], removed: TaskStageRow[], kept: Map<string, TaskStageRow>, inserts: { id: string; template: WorkflowStageRow }[],
  next: WorkflowStageRow[], historical: Set<string>, represented: Map<string, string>, structural: boolean, excludedTemplateIds: Set<string>,
): Slot[] {
  if (!structural) return future.map((stage) => ({ id: stage.id, origin: stage, template: null }));
  const removedIds = new Set(removed.map((stage) => stage.id));
  const slots: Slot[] = [];
  const consumed = new Set<string>();
  for (const templateStage of next) {
    if (excludedTemplateIds.has(templateStage.id) || historical.has(templateStage.id)) continue;
    const id = represented.get(templateStage.id);
    if (!id || removedIds.has(id)) continue;
    const origin = future.find((stage) => stage.id === id) ?? null;
    if (!origin && !inserts.some((item) => item.id === id)) continue;
    if (origin && !kept.has(origin.id) && !inserts.some((item) => item.id === id)) continue;
    slots.push({ id, origin, template: templateStage });
    consumed.add(id);
  }
  for (const stage of future) {
    if (consumed.has(stage.id) || removedIds.has(stage.id)) continue;
    const at = slots.findIndex((slot) => (slot.origin?.position ?? Number.MAX_SAFE_INTEGER) > stage.position);
    const slot = { id: stage.id, origin: stage, template: null };
    if (at < 0) slots.push(slot);
    else slots.splice(at, 0, slot);
  }
  return slots;
}

function anchorOf(
  zones: ReturnType<typeof partitionTaskStages>, mapping: Map<string, WorkflowStageRow>, ambiguous: Set<string>, current: TaskStageRow | undefined,
): number | "none" {
  const mapped = (stage: TaskStageRow) => ambiguous.has(stage.id) ? undefined : mapping.get(stage.id);
  const currentMapped = current ? mapped(current) : undefined;
  if (currentMapped) return currentMapped.position;
  const delivered = zones.delivered.flatMap((stage) => { const hit = mapped(stage); return hit ? [hit.position] : []; });
  if (delivered.length) return Math.max(...delivered);
  const future = zones.future.flatMap((stage) => { const hit = mapped(stage); return hit ? [hit.position] : []; });
  if (future.length) return Math.min(...future) - 1;
  return "none";
}

function historicalTemplateIds(
  next: WorkflowStageRow[], delivered: TaskStageRow[], mapping: Map<string, WorkflowStageRow>, ambiguous: Set<string>,
  anchor: number | "all" | "none", pause: boolean, excludedTemplateIds: Set<string>,
): Set<string> {
  const ids = new Set<string>();
  if (typeof anchor === "number") for (const stage of next) if (!excludedTemplateIds.has(stage.id) && (pause ? stage.position <= anchor : stage.position < anchor)) ids.add(stage.id);
  for (const stage of delivered) {
    if (ambiguous.has(stage.id)) continue;
    const mapped = mapping.get(stage.id);
    if (mapped) ids.add(mapped.id);
  }
  return ids;
}

function fieldsFrom(stage: WorkflowStageRow, commonOnly: boolean, dropIsolation: boolean): StageFieldPatch {
  const columns = commonOnly ? COMMON : stage.kind === "agent" ? [...COMMON, ...AGENT] : stage.kind === "delay" ? [...COMMON, ...DELAY] : COMMON;
  const fields: StageFieldPatch = {};
  for (const column of columns) {
    if (dropIsolation && isolationField(column)) continue;
    fields[column] = stage[column] as never;
  }
  return fields;
}

function stageColumnEqual(stage: TaskStageRow, column: (typeof STAGE_CONFIG_COLUMNS)[number], value: unknown): boolean {
  if (column === "host_weight") {
    return effectiveHostWeight({ kind: stage.kind, host_weight: stage.host_weight })
      === effectiveHostWeight({ kind: stage.kind, host_weight: typeof value === "number" ? value : null });
  }
  return stage[column] === value;
}

function onlyChanges(stage: TaskStageRow, fields: StageFieldPatch): StageFieldPatch {
  const diff: StageFieldPatch = {};
  for (const [key, value] of Object.entries(fields) as [keyof StageFieldPatch, StageFieldPatch[keyof StageFieldPatch]][]) {
    if (!stageColumnEqual(stage, key as (typeof STAGE_CONFIG_COLUMNS)[number], value)) diff[key] = value as never;
  }
  return diff;
}

function mapReject(next: WorkflowStageRow[], stage: WorkflowStageRow, position: Map<string, number>, represented: Map<string, string>, self: number, warnings: Copy[]): number | null {
  if (stage.default_reject_position == null) return null;
  const target = next[stage.default_reject_position];
  const id = target ? represented.get(target.id) : undefined;
  const at = id == null ? undefined : position.get(id);
  if (at == null || at >= self) {
    warnings.push(copy(`阶段「${stage.name}」的默认打回目标不在本任务的更早阶段中，已置空。`, `Stage “${stage.name}” no longer has an earlier send-back target in this task, so the target was cleared.`));
    return null;
  }
  return at;
}

function policyOp(task: TaskRow, store: FolioStore): Extract<WorkflowPatchOp, { op: "update_policy" }> | null {
  const template = task.template_id ? store.templates.getWorkflowTemplate(task.template_id) : null;
  if (!template) return null;
  const op: Extract<WorkflowPatchOp, { op: "update_policy" }> = { op: "update_policy" };
  let changed = false;
  if (template.max_rejects !== task.max_rejects) { op.max_rejects = template.max_rejects; changed = true; }
  if (template.reject_limit_prompt !== task.reject_limit_prompt) { op.reject_limit_prompt = template.reject_limit_prompt; changed = true; }
  if (template.archive_agent_on_stage_deliver !== task.archive_agent_on_stage_deliver) { op.archive_agent_on_stage_deliver = template.archive_agent_on_stage_deliver; changed = true; }
  if (template.archive_workspace_on_workflow_complete !== task.archive_workspace_on_workflow_complete) { op.archive_workspace_on_workflow_complete = template.archive_workspace_on_workflow_complete; changed = true; }
  if (template.reuse_stage_agent !== task.reuse_stage_agent) { op.reuse_stage_agent = template.reuse_stage_agent; changed = true; }
  return changed ? op : null;
}

function diffRows(
  previous: TaskStageRow[], futureOrder: Slot[], removed: Set<string>, ambiguous: Set<string>, position: Map<string, number>, runs: Set<string>, ops: WorkflowPatchOp[],
  prompts: ReadonlyMap<string, PromptTemplateRow>,
): Preview["stageDiff"] {
  const updates = new Map<string, StageFieldPatch>();
  for (const op of ops) if (op.op === "update_stage") updates.set(op.stageId, op.fields);
  const rows: Preview["stageDiff"] = previous.map((stage) => {
    const fields = updates.get(stage.id);
    const gone = removed.has(stage.id);
    const nextPosition = position.get(stage.id);
    const nextName = typeof fields?.name === "string" ? fields.name : stage.name;
    const promptDiff = migrationPromptDiff(stage, fields, prompts);
    const other = Boolean(fields && Object.keys(fields).some((key) => key !== "prompt_template" && key !== "shared_prompt_id" && key !== "default_reject_position"));
    const action = ambiguous.has(stage.id) ? "ambiguous" : gone ? "removed" : fields && Object.keys(fields).length ? "updated" : nextPosition != null && nextPosition !== stage.position ? "reordered" : "unchanged";
    return {
      action, configurationChanged: Boolean(promptDiff) || other, otherConfigurationChanged: other, promptDiff,
      previous: { id: stage.id, position: stage.position, name: stage.name, kind: stage.kind, status: stage.status },
      next: gone ? null : { id: stage.id, position: nextPosition ?? stage.position, name: nextName, kind: stage.kind },
      resultStatus: stage.status === "delivered" ? "delivered" : gone ? (runs.has(stage.id) ? "archived_history" : null) : "pending",
    };
  });
  for (const slot of futureOrder) if (!slot.origin && slot.template) {
    rows.push({
      action: "added", configurationChanged: false, otherConfigurationChanged: false, promptDiff: null, previous: null,
      next: display(slot.template.id, position.get(slot.id) ?? slot.template.position, slot.template.name, slot.template.kind),
      resultStatus: "pending",
    });
  }
  return rows;
}

function display(id: string, position: number, name: string, kind: MigrationStage["kind"]): MigrationStage {
  return { id, position, name, kind };
}

const OPEN_STATUS: Record<string, true> = { starting: true, running: true, waiting_human: true, waiting_timer: true, awaiting_delivery: true };

function alignStages(previous: TaskStageRow[], next: WorkflowStageRow[], removedIds: Set<string>, excludedTemplateIds: Set<string>) {
  const available = new Map(next.filter((stage) => !excludedTemplateIds.has(stage.id)).map((stage) => [stage.id, stage]));
  const mapping = new Map<string, WorkflowStageRow>();
  const ambiguous = new Set<string>();
  const blockedTemplateIds = new Set<string>();
  const legacy: TaskStageRow[] = [];
  const key = (stage: { kind: string; name: string }) => `${stage.kind}\0${stage.name.trim()}`;
  const activeIds = new Set(available.keys());
  for (const stage of previous) {
    if (stage.allow_agent_dispatch === 1) continue;
    const direct = stage.source_stage_id && available.get(stage.source_stage_id);
    if (direct) {
      mapping.set(stage.id, direct);
      available.delete(direct.id);
    } else if (stage.source_stage_id && activeIds.has(stage.source_stage_id)) {
      ambiguous.add(stage.id);
      blockedTemplateIds.add(stage.source_stage_id);
      for (const [id, match] of mapping) if (match.id === stage.source_stage_id) { ambiguous.add(id); mapping.delete(id); break; }
    } else if (!stage.source_stage_id || !removedIds.has(stage.source_stage_id)) legacy.push(stage);
  }
  const remaining = [...available.values()];
  for (const stage of legacy) {
    const nameKind = key(stage);
    const candidates = remaining.filter((item) => key(item) === nameKind);
    if (!candidates.length) continue;
    if (candidates.length === 1 && legacy.filter((item) => key(item) === nameKind).length === 1) mapping.set(stage.id, candidates[0]!);
    else {
      ambiguous.add(stage.id);
      for (const candidate of candidates) blockedTemplateIds.add(candidate.id);
    }
  }
  return { mapping, ambiguous, blockedTemplateIds };
}

function fingerprint(store: FolioStore, task: TaskRow, previous: TaskStageRow[], runs: StageRunRow[], templateId: string, templateVersion: number, templateUpdatedAt: string, next: WorkflowStageRow[]) {
  const project = store.tasks.getProject(task.project_id);
  const links = store.tasks.listTaskLinks(task.id).filter((link) => link.source_task_id === task.id && link.relation === "blocks");
  return {
    task: [task.status, task.workflow_state, task.current_stage_id, task.current_run_id, task.closed_at, task.auto_reject_count, task.max_rejects, task.reject_limit_prompt,
      task.archive_agent_on_stage_deliver, task.archive_workspace_on_workflow_complete, task.reuse_stage_agent, task.template_id, task.worktree_enabled],
    stages: previous.map((stage) => [stage.id, stage.position, stage.status, stage.source_stage_id, ...TASK_STAGE_CONFIG_COLUMNS.map((column) => stage[column]), stage.previous_agent_stage_id, stage.carried_workspace_run_id]),
    template: [templateId, templateVersion, templateUpdatedAt, next.map((stage) => [stage.id, stage.position, ...STAGE_CONFIG_COLUMNS.map((column) => stage[column])])],
    links: links.map((link) => [link.id, link.unlock_stage_id, link.target_task_id]),
    project: [project?.default_connection_id ?? null, project?.default_cwd ?? null, project?.worktree_enabled ?? null],
    schedulingVersion: readSchedulingSettings(store).version,
    runs: runs.map((run) => [run.id, run.task_stage_id, run.status, run.unreconciled_nonce, run.paseo_unreachable_at]),
  };
}

function previewOf(
  task: TaskRow,
  template: { max_rejects: number; reject_limit_prompt: string; archive_agent_on_stage_deliver: number; archive_workspace_on_workflow_complete: number; reuse_stage_agent: number } | null,
  applyPolicy: boolean,
  taskCategory: Preview["taskCategory"], canMigrate: boolean, hasChanges: boolean, planToken: string | null,
  blocking: Skip[], skips: Skip[], warnings: Copy[], patchSummary: WorkflowPatchSummary, stageDiff: Preview["stageDiff"],
  nextStage: MigrationStage | null, affectedUnlockLinks: Preview["affectedUnlockLinks"], language?: FolioLanguage, includeTranslations = true,
): Preview {
  const after = applyPolicy && template ? template : task;
  return {
    taskCategory, canMigrate, hasChanges, planToken, patchSummary, stageDiff, nextStage, affectedUnlockLinks,
    blockingReasons: localize(blocking, language, includeTranslations),
    skippedItems: localize(skips, language, includeTranslations),
    policyDiff: {
      maxRejects: { before: task.max_rejects, after: after.max_rejects },
      rejectLimitPrompt: { before: task.reject_limit_prompt, after: after.reject_limit_prompt },
      archiveAgentOnStageDeliver: { before: task.archive_agent_on_stage_deliver === 1, after: after.archive_agent_on_stage_deliver === 1 },
      archiveWorkspaceOnWorkflowComplete: { before: task.archive_workspace_on_workflow_complete === 1, after: after.archive_workspace_on_workflow_complete === 1 },
      reuseStageAgent: { before: task.reuse_stage_agent === 1, after: after.reuse_stage_agent === 1 },
      autoRejectCount: { before: task.auto_reject_count, after: task.auto_reject_count },
    },
    warnings: warnings.map((text) => text[language ?? "zh-CN"]),
    ...(language && includeTranslations ? { warningsByLanguage: { "zh-CN": warnings.map((text) => text["zh-CN"]), en: warnings.map((text) => text.en) } } : {}),
  };
}

function localize(items: Skip[], language?: FolioLanguage, includeTranslations = true) {
  return items.map(({ code, text }) => ({ code, message: text[language ?? "zh-CN"], ...(language && includeTranslations ? { messageByLanguage: text } : {}) }));
}

function dedupeSkips(items: Skip[]): Skip[] {
  const seen = new Set<string>();
  const unique: Skip[] = [];
  for (const item of items) {
    const key = `${item.code}\0${item.text["zh-CN"]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
  }
  return unique;
}
