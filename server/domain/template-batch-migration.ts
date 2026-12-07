import type {
  FolioLanguage,
  MigrationScope,
  TemplateTaskMigrationPlan,
  TemplateTaskMigrationPlanItem,
  TemplateTaskMigrationReason,
  TemplateTaskMigrationReport,
  TemplateTaskMigrationResult,
} from "@shared/types.js";
import type { DeskStore } from "../db.js";
import { HttpError } from "../errors.js";
import { isTaskClosed } from "./task-closure.js";
import { migrateTaskTemplate, previewTaskTemplateMigration } from "./template-migration.js";

const NON_CANDIDATE: Record<string, true> = {
  migration_task_closed: true,
  migration_task_completed: true,
  migration_not_bound: true,
};
const BENIGN: Record<string, true> = { migration_no_changes: true, migration_unsafe_state: true };
const STALE_ZH = "预览已过期：模板、任务状态或解锁关联已变化，请重新预览后再确认。";
const STALE_EN = "The preview expired because the template, task state, or unlock links changed. Preview again before confirming.";

type Actor = { kind: "human" | "agent" | "system"; name: string };
type PreviewReason = { code: string; message: string; messageByLanguage?: Record<FolioLanguage, string> };

// One planner for the web prompt and MCP. Scope order is fixed: full, otherwise unchanged
// snapshots are current, otherwise prompts only, otherwise skipped. Closed, completed, and
// unbound tasks are not candidates.
export function planTemplateTaskMigration(store: DeskStore, templateId: string, language?: FolioLanguage): TemplateTaskMigrationPlan {
  if (!store.getWorkflowTemplate(templateId)) throw new HttpError(404, "not_found", "流程模板不存在。");
  const results: TemplateTaskMigrationPlanItem[] = [];
  for (const task of store.listTasksByTemplate(templateId)) {
    const item = classifyTask(store, task.id, task.title, language);
    if (item) results.push(item);
  }
  return { templateId, counts: countsOf(results), results };
}

export function migrateTemplateTasks(store: DeskStore, templateId: string, actor: Actor, language?: FolioLanguage): TemplateTaskMigrationReport {
  const plan = planTemplateTaskMigration(store, templateId, language);
  const executable = plan.results.filter((item) => item.outcome === "migrated" && item.planToken && item.scope);
  const executed = new Map<string, TemplateTaskMigrationResult>();
  for (const taskId of migrationOrder(store, executable.map((item) => item.taskId))) {
    const item = executable.find((candidate) => candidate.taskId === taskId);
    if (item) executed.set(taskId, executePlanned(store, item, actor, language));
  }
  const results = plan.results.map((item) => executed.get(item.taskId) ?? {
    taskId: item.taskId, title: item.title, outcome: item.outcome, scope: null, reasons: item.reasons,
  });
  return { templateId, counts: countsOf(results), results };
}

export function applyTemplateTaskMigration(store: DeskStore, templateId: string, rawEntries: unknown, actor: Actor, language?: FolioLanguage): TemplateTaskMigrationReport {
  if (!store.getWorkflowTemplate(templateId)) throw new HttpError(404, "not_found", "流程模板不存在。");
  const entries = parseEntries(rawEntries);
  const results = new Map<string, TemplateTaskMigrationResult>();
  const runnable: typeof entries = [];
  for (const entry of entries) {
    const task = store.getTask(entry.taskId);
    if (!task || task.template_id !== templateId) {
      results.set(entry.taskId, { taskId: entry.taskId, title: task?.title ?? "", outcome: "skipped", scope: null, reasons: [staleReason(language)] });
      continue;
    }
    // A task closed after preview is a stale plan for this batch. The single-task route still returns task_closed.
    if (isTaskClosed(task)) {
      results.set(entry.taskId, { taskId: entry.taskId, title: task.title, outcome: "skipped", scope: null, reasons: [staleReason(language)] });
      continue;
    }
    runnable.push(entry);
  }
  const tasks = new Map(runnable.map((entry) => [entry.taskId, store.getTask(entry.taskId)!]));
  for (const taskId of migrationOrder(store, runnable.map((entry) => entry.taskId))) {
    const entry = runnable.find((candidate) => candidate.taskId === taskId);
    const task = entry ? tasks.get(entry.taskId) : undefined;
    if (!entry || !task) continue;
    let promptReasons: TemplateTaskMigrationReason[] = [];
    if (entry.scope === "prompts_only") {
      try {
        promptReasons = dedupe(reasonsOf(previewTaskTemplateMigration(store, entry.taskId, "full", language).blockingReasons));
      } catch (error) {
        if (!(error instanceof HttpError && error.status === 404)) throw error;
      }
    }
    try {
      migrateTaskTemplate(store, entry.taskId, entry.planToken, actor, entry.scope);
      results.set(entry.taskId, {
        taskId: entry.taskId, title: task.title, outcome: "migrated", scope: entry.scope,
        reasons: entry.scope === "prompts_only" ? promptReasons : [],
      });
    } catch (error) {
      if (error instanceof HttpError && error.status === 409) {
        const reason = error.code === "task_closed" ? staleReason(language) : reasonFromError(error, language);
        results.set(entry.taskId, { taskId: entry.taskId, title: task.title, outcome: "skipped", scope: null, reasons: [reason] });
        continue;
      }
      throw error;
    }
  }
  const ordered = entries.map((entry) => results.get(entry.taskId)!);
  return { templateId, counts: countsOf(ordered), results: ordered };
}

function classifyTask(store: DeskStore, taskId: string, title: string, language?: FolioLanguage): TemplateTaskMigrationPlanItem | null {
  let full;
  try {
    full = previewTaskTemplateMigration(store, taskId, "full", language);
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return null;
    throw error;
  }
  const fullReasons = reasonsOf(full.blockingReasons);
  if (fullReasons.some((reason) => NON_CANDIDATE[reason.code])) return null;
  if (full.canMigrate && full.planToken) return planned(taskId, title, "migrated", "full", full.planToken, []);
  const codes = fullReasons.map((reason) => reason.code);
  if (full.hasChanges === false && codes.length > 0 && codes.every((code) => BENIGN[code])) {
    return planned(taskId, title, "up_to_date", null, null, fullReasons);
  }
  const prompts = previewTaskTemplateMigration(store, taskId, "prompts_only", language);
  if (prompts.canMigrate && prompts.planToken) {
    return planned(taskId, title, "migrated", "prompts_only", prompts.planToken, dedupe(fullReasons));
  }
  return planned(taskId, title, "skipped", null, null, dedupe([...fullReasons, ...reasonsOf(prompts.blockingReasons)]));
}

// Full migration rewrites the source task's unlock stage id. A downstream full token
// includes that link, so the blocked task has to migrate before its upstream.
function migrationOrder(store: DeskStore, taskIds: string[]): string[] {
  const index = new Map(taskIds.map((id, position) => [id, position]));
  const waiting = new Map(taskIds.map((id) => [id, new Set<string>()]));
  for (const id of taskIds) {
    for (const link of store.listTaskLinks(id)) {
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

function executePlanned(store: DeskStore, item: TemplateTaskMigrationPlanItem, actor: Actor, language?: FolioLanguage): TemplateTaskMigrationResult {
  if (item.outcome !== "migrated" || !item.scope || !item.planToken) {
    return { taskId: item.taskId, title: item.title, outcome: item.outcome, scope: null, reasons: item.reasons };
  }
  try {
    migrateTaskTemplate(store, item.taskId, item.planToken, actor, item.scope);
    return {
      taskId: item.taskId,
      title: item.title,
      outcome: "migrated",
      scope: item.scope,
      reasons: item.scope === "prompts_only" ? item.reasons : [],
    };
  } catch (error) {
    if (error instanceof HttpError && error.status === 409) {
      return { taskId: item.taskId, title: item.title, outcome: "skipped", scope: null, reasons: [reasonFromError(error, language)] };
    }
    throw error;
  }
}

function planned(taskId: string, title: string, outcome: TemplateTaskMigrationResult["outcome"], scope: MigrationScope | null, planToken: string | null, reasons: TemplateTaskMigrationReason[]): TemplateTaskMigrationPlanItem {
  return { taskId, title, outcome, scope, planToken, reasons };
}

function parseEntries(value: unknown): Array<{ taskId: string; scope: MigrationScope; planToken: string }> {
  if (!Array.isArray(value) || value.length === 0) throw badEntries();
  const seen = new Set<string>();
  const entries: Array<{ taskId: string; scope: MigrationScope; planToken: string }> = [];
  for (const item of value) {
    if (!item || typeof item !== "object") throw badEntries();
    const record = item as Record<string, unknown>;
    const { taskId, scope, planToken } = record;
    if (typeof taskId !== "string" || !taskId.trim()) throw badEntries();
    if (scope !== "full" && scope !== "prompts_only") throw badEntries();
    if (typeof planToken !== "string" || !planToken.trim() || planToken.length > 128) throw badEntries();
    if (seen.has(taskId)) throw badEntries();
    seen.add(taskId);
    entries.push({ taskId, scope, planToken });
  }
  return entries;
}

function badEntries(): HttpError {
  return new HttpError(400, "bad_field", "迁移条目（entries）无效。", undefined, "The migration entries are invalid.");
}

function countsOf(results: Array<Pick<TemplateTaskMigrationResult, "outcome" | "scope">>): TemplateTaskMigrationReport["counts"] {
  let migrated = 0;
  let full = 0;
  let promptsOnly = 0;
  let upToDate = 0;
  let skipped = 0;
  for (const result of results) {
    if (result.outcome === "migrated") {
      migrated += 1;
      if (result.scope === "full") full += 1;
      else if (result.scope === "prompts_only") promptsOnly += 1;
    } else if (result.outcome === "up_to_date") upToDate += 1;
    else if (result.outcome === "skipped") skipped += 1;
  }
  return { candidates: results.length, migrated, full, promptsOnly, upToDate, skipped };
}

function reasonsOf(reasons: PreviewReason[]): TemplateTaskMigrationReason[] {
  return reasons.map(({ code, message, messageByLanguage }) => ({ code, message, ...(messageByLanguage ? { messageByLanguage } : {}) }));
}

function dedupe(reasons: TemplateTaskMigrationReason[]): TemplateTaskMigrationReason[] {
  const seen = new Set<string>();
  const unique: TemplateTaskMigrationReason[] = [];
  for (const reason of reasons) {
    if (seen.has(reason.code)) continue;
    seen.add(reason.code);
    unique.push(reason);
  }
  return unique;
}

function staleReason(language?: FolioLanguage): TemplateTaskMigrationReason {
  return {
    code: "migration_stale_plan",
    message: language === "en" ? STALE_EN : STALE_ZH,
    ...(language ? { messageByLanguage: { "zh-CN": STALE_ZH, en: STALE_EN } } : {}),
  };
}

function reasonFromError(error: HttpError, language?: FolioLanguage): TemplateTaskMigrationReason {
  const english = error.englishMessage ?? error.message;
  return {
    code: error.code,
    message: language === "en" ? english : error.message,
    ...(language ? { messageByLanguage: { "zh-CN": error.message, en: english } } : {}),
  };
}
