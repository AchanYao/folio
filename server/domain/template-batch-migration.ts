import type { TokenPermission } from "@shared/token-permissions.js";
import type { FolioLanguage } from "@shared/dto/common.js";
import type { TemplateTaskMigrationPlan, TemplateTaskMigrationPlanItem, TemplateTaskMigrationReason, TemplateTaskMigrationReport, TemplateTaskMigrationResult, WorkflowPatchSummary } from "@shared/dto/workflow.js";
import { EMPTY_PATCH_SUMMARY } from "@shared/dto/workflow.js";
import type { TaskRow } from "../store/tasks.js";
import type { FolioStore } from "../store/index.js";
import { HttpError, httpError } from "../errors.js";
import { ENGLISH_REQUEST, errorBody } from "../i18n.js";
import { isTaskClosed } from "./task-closure.js";
import { rejectRetiredResourceFields } from "./resource-pools/settings.js";
import { migrateTaskTemplate, previewTaskTemplateMigration } from "./template-migration.js";

const NON_CANDIDATE: Record<string, true> = {
  migration_task_closed: true,
  migration_task_completed: true,
  migration_not_bound: true,
};
const STALE_ZH = "预览已过期：模板、任务状态或解锁关联已变化，请重新预览后再确认。";
const STALE_EN = "The preview expired because the template, task state, or unlock links changed. Preview again before confirming.";

type Actor = { kind: "human" | "agent" | "system"; name: string; permissions?: ReadonlySet<TokenPermission> };

export function planTemplateTaskMigration(
  store: FolioStore,
  templateId: string,
  language?: FolioLanguage,
  options?: { includeTranslations?: boolean; expectedTemplateVersion?: number },
): TemplateTaskMigrationPlan {
  const template = store.templates.getWorkflowTemplate(templateId);
  if (!template) throw httpError(404, "not_found", "template.not_found");
  const expected = options?.expectedTemplateVersion;
  const results: TemplateTaskMigrationPlanItem[] = [];
  for (const task of store.tasks.listTasksByTemplate(templateId)) {
    if (expected !== undefined) {
      const current = store.templates.getWorkflowTemplate(templateId);
      if (!current || current.version !== expected) {
        if (!isOpenBoundCandidate(store, task)) continue;
        const reason = staleReason(language, options);
        results.push(item(task.id, task.title, "skipped", null, EMPTY_PATCH_SUMMARY, [reason], [reason]));
        continue;
      }
    }
    const planned = classifyTask(store, task.id, task.title, language, options);
    if (planned) results.push(planned);
  }
  return { templateId, counts: countsOf(results), results };
}

export function migrateTemplateTasks(
  store: FolioStore,
  templateId: string,
  actor: Actor,
  language?: FolioLanguage,
  options?: { includeTranslations?: boolean; expectedTemplateVersion?: number },
): TemplateTaskMigrationReport {
  const plan = planTemplateTaskMigration(store, templateId, language, options);
  const expected = options?.expectedTemplateVersion;
  const executable = plan.results.filter((entry) => entry.outcome === "migrated" && entry.planToken);
  const executed = new Map<string, TemplateTaskMigrationResult>();
  for (const taskId of migrationOrder(store, executable.map((entry) => entry.taskId))) {
    const entry = executable.find((candidate) => candidate.taskId === taskId);
    if (!entry) continue;
    if (expected !== undefined) {
      const current = store.templates.getWorkflowTemplate(templateId);
      if (!current || current.version !== expected) {
        executed.set(taskId, skipped(entry.taskId, entry.title, staleReason(language, options)));
        continue;
      }
    }
    executed.set(taskId, executePlanned(store, entry, actor, language, options));
  }
  const results = plan.results.map((entry) => executed.get(entry.taskId) ?? {
    taskId: entry.taskId, title: entry.title, outcome: entry.outcome, patchSummary: entry.patchSummary,
    skippedItems: entry.skippedItems, reasons: entry.reasons,
  });
  return { templateId, counts: countsOf(results), results };
}

export function applyTemplateTaskMigration(store: FolioStore, templateId: string, rawEntries: unknown, actor: Actor, language?: FolioLanguage): TemplateTaskMigrationReport {
  if (!store.templates.getWorkflowTemplate(templateId)) throw httpError(404, "not_found", "template.not_found");
  const entries = parseEntries(rawEntries);
  const results = new Map<string, TemplateTaskMigrationResult>();
  const runnable: typeof entries = [];
  for (const entry of entries) {
    const task = store.tasks.getTask(entry.taskId);
    if (!task || task.template_id !== templateId || isTaskClosed(task)) {
      results.set(entry.taskId, skipped(entry.taskId, task?.title ?? "", staleReason(language)));
      continue;
    }
    runnable.push(entry);
  }
  const tasks = new Map(runnable.map((entry) => [entry.taskId, store.tasks.getTask(entry.taskId)!]));
  for (const taskId of migrationOrder(store, runnable.map((entry) => entry.taskId))) {
    const entry = runnable.find((candidate) => candidate.taskId === taskId);
    const task = entry ? tasks.get(entry.taskId) : undefined;
    if (!entry || !task) continue;
    try {
      const planned = previewTaskTemplateMigration(store, entry.taskId, undefined, language);
      if (planned.planToken !== entry.planToken || !planned.canMigrate) {
        results.set(entry.taskId, skipped(entry.taskId, task.title, staleReason(language)));
        continue;
      }
      migrateTaskTemplate(store, entry.taskId, entry.planToken, actor);
      results.set(entry.taskId, {
        taskId: entry.taskId, title: task.title, outcome: "migrated",
        patchSummary: planned.patchSummary, skippedItems: reasonsOf(planned.skippedItems), reasons: reasonsOf(planned.skippedItems),
      });
    } catch (error) {
      if (error instanceof HttpError && error.status === 409) {
        const reason = error.code === "task_closed" ? staleReason(language) : reasonFromError(error, language);
        results.set(entry.taskId, skipped(entry.taskId, task.title, reason));
        continue;
      }
      throw error;
    }
  }
  return { templateId, counts: countsOf(entries.map((entry) => results.get(entry.taskId)!)), results: entries.map((entry) => results.get(entry.taskId)!) };
}

function classifyTask(store: FolioStore, taskId: string, title: string, language?: FolioLanguage, options?: { includeTranslations?: boolean }): TemplateTaskMigrationPlanItem | null {
  let preview;
  try {
    preview = previewTaskTemplateMigration(store, taskId, undefined, language, options);
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return null;
    throw error;
  }
  const blocking = reasonsOf(preview.blockingReasons);
  if (blocking.some((reason) => NON_CANDIDATE[reason.code])) return null;
  const skippedItems = reasonsOf(preview.skippedItems);
  if (preview.canMigrate && preview.planToken) {
    return item(taskId, title, "migrated", preview.planToken, preview.patchSummary, skippedItems, skippedItems);
  }
  const conflicts = blocking.filter((reason) => reason.code !== "migration_no_changes");
  if (!preview.hasChanges && skippedItems.length === 0 && conflicts.length === 0) {
    return item(taskId, title, "up_to_date", null, EMPTY_PATCH_SUMMARY, [], blocking);
  }
  const reasons = skippedItems.length ? skippedItems : conflicts;
  return item(taskId, title, "skipped", null, EMPTY_PATCH_SUMMARY, reasons, reasons);
}

function migrationOrder(store: FolioStore, taskIds: string[]): string[] {
  const index = new Map(taskIds.map((id, position) => [id, position]));
  const waiting = new Map(taskIds.map((id) => [id, new Set<string>()]));
  for (const id of taskIds) {
    for (const link of store.tasks.listTaskLinks(id)) {
      if (link.relation !== "blocks" || !link.unlock_stage_id || link.source_task_id !== id) continue;
      if (index.has(link.target_task_id)) waiting.get(id)?.add(link.target_task_id);
    }
  }
  const ready = taskIds.filter((id) => waiting.get(id)?.size === 0);
  const queued = new Set(ready);
  const order: string[] = [];
  while (ready.length > 0) {
    const id = ready.shift();
    if (!id) break;
    queued.delete(id);
    order.push(id);
    for (const other of taskIds) {
      const deps = waiting.get(other);
      if (!deps?.delete(id) || deps.size > 0 || order.includes(other) || queued.has(other)) continue;
      const at = ready.findIndex((item) => (index.get(item) ?? 0) > (index.get(other) ?? 0));
      if (at < 0) ready.push(other);
      else ready.splice(at, 0, other);
      queued.add(other);
    }
  }
  for (const id of taskIds) if (!order.includes(id)) order.push(id);
  return order;
}

function isOpenBoundCandidate(store: FolioStore, task: TaskRow): boolean {
  if (isTaskClosed(task) || task.status === "done" || task.workflow_state === "completed") return false;
  return store.workflow.taskHasStages(task.id);
}

function executePlanned(
  store: FolioStore,
  item: TemplateTaskMigrationPlanItem,
  actor: Actor,
  language?: FolioLanguage,
  options?: { includeTranslations?: boolean; expectedTemplateVersion?: number },
): TemplateTaskMigrationResult {
  if (item.outcome !== "migrated" || !item.planToken) {
    return { taskId: item.taskId, title: item.title, outcome: item.outcome, patchSummary: item.patchSummary, skippedItems: item.skippedItems, reasons: item.reasons };
  }
  try {
    migrateTaskTemplate(store, item.taskId, item.planToken, actor, undefined, options?.expectedTemplateVersion !== undefined ? { expectedTemplateVersion: options.expectedTemplateVersion } : undefined);
    return { taskId: item.taskId, title: item.title, outcome: "migrated", patchSummary: item.patchSummary, skippedItems: item.skippedItems, reasons: item.skippedItems };
  } catch (error) {
    if (error instanceof HttpError && error.status === 409) return skipped(item.taskId, item.title, reasonFromError(error, language, options));
    throw error;
  }
}

function item(
  taskId: string, title: string, outcome: TemplateTaskMigrationResult["outcome"], planToken: string | null,
  patchSummary: WorkflowPatchSummary, skippedItems: TemplateTaskMigrationReason[], reasons: TemplateTaskMigrationReason[],
): TemplateTaskMigrationPlanItem {
  return { taskId, title, outcome, planToken, patchSummary, skippedItems, reasons };
}

function skipped(taskId: string, title: string, reason: TemplateTaskMigrationReason): TemplateTaskMigrationResult {
  return { taskId, title, outcome: "skipped", patchSummary: EMPTY_PATCH_SUMMARY, skippedItems: [reason], reasons: [reason] };
}

function parseEntries(value: unknown): Array<{ taskId: string; planToken: string }> {
  if (!Array.isArray(value) || value.length === 0) throw badEntries();
  const seen = new Set<string>();
  const entries: Array<{ taskId: string; planToken: string }> = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw badEntries();
    const record = item as Record<string, unknown>;
    rejectRetiredResourceFields(record);
    if ("scope" in record) throw badEntries();
    const { taskId, planToken } = record;
    if (typeof taskId !== "string" || !taskId.trim()) throw badEntries();
    if (typeof planToken !== "string" || !planToken.trim() || planToken.length > 128) throw badEntries();
    if (seen.has(taskId)) throw badEntries();
    seen.add(taskId);
    entries.push({ taskId, planToken });
  }
  return entries;
}

function badEntries(): HttpError {
  return httpError(400, "bad_field", "template.migration_entries");
}

function countsOf(results: Array<Pick<TemplateTaskMigrationResult, "outcome" | "skippedItems">>): TemplateTaskMigrationReport["counts"] {
  let migrated = 0;
  let partial = 0;
  let upToDate = 0;
  let skipped = 0;
  for (const result of results) {
    if (result.outcome === "migrated") {
      migrated += 1;
      if (result.skippedItems.length > 0) partial += 1;
    } else if (result.outcome === "up_to_date") upToDate += 1;
    else if (result.outcome === "skipped") skipped += 1;
  }
  return { candidates: results.length, migrated, partial, upToDate, skipped };
}

function reasonsOf(reasons: { code: string; message: string; messageByLanguage?: TemplateTaskMigrationReason["messageByLanguage"] }[]): TemplateTaskMigrationReason[] {
  return reasons.map(({ code, message, messageByLanguage }) => ({ code, message, ...(messageByLanguage ? { messageByLanguage } : {}) }));
}

function staleReason(language?: FolioLanguage, options?: { includeTranslations?: boolean }): TemplateTaskMigrationReason {
  const includeTranslations = options?.includeTranslations !== false;
  return {
    code: "migration_stale_plan",
    message: language === "en" ? STALE_EN : STALE_ZH,
    ...(language && includeTranslations ? { messageByLanguage: { "zh-CN": STALE_ZH, en: STALE_EN } } : {}),
  };
}

function reasonFromError(error: HttpError, language?: FolioLanguage, options?: { includeTranslations?: boolean }): TemplateTaskMigrationReason {
  const english = errorBody(error, ENGLISH_REQUEST).message;
  const includeTranslations = options?.includeTranslations !== false;
  return {
    code: error.code,
    message: language === "en" ? english : error.message,
    ...(language && includeTranslations ? { messageByLanguage: { "zh-CN": error.message, en: english } } : {}),
  };
}
