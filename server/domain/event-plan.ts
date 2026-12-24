import type { RoutingRule } from "@shared/dto/events.js";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import type { EventDryRun, EventRunOutcome } from "@shared/event-run-summary.js";
import type { FolioStore } from "../store/index.js";
import type { ExternalEventRow } from "../store/events.js";
import type { TaskRow } from "../store/tasks.js";
import { renderError, type ErrorKey, type ErrorParams } from "@shared/errors.js";
import { HttpError, httpError } from "../errors.js";
import { readRoutingRules, ruleMatches } from "../events/rules.js";
import { taskTemplatePreference } from "./templates/preference.js";
import { dispatchEnabled } from "../dispatch-settings.js";
import { hasProjectDirectRunEnv } from "./project-direct-run.js";

export type InboundEventInput = {
  sourceId: string | null;
  sourceType: string;
  externalKey: string;
  deliveryId: string | null;
  eventType: string;
  title: string;
  body: string;
  externalUrl: string;
  author: string;
  labels: string[];
  priority: string | null;
  projectId: string | null;
  templateId: string | null;
  autoStart: boolean | null;
  defaultAction?: "create_or_update" | "comment_only" | "ignore";
  derivedMeta?: Record<string, string | number | boolean>;
  payload: unknown;
};

export type ActiveExternalTarget =
  | { kind: "none" }
  | { kind: "match"; task: TaskRow }
  | { kind: "ambiguous"; taskIds: string[] };

export type InboundPlan = {
  kind: "dedup" | "ignored" | "error" | "append" | "create";
  namespace: string;
  externalRef: string;
  existing: ExternalEventRow | null;
  matchedRuleIndex: number | null;
  action: "create_or_update" | "comment_only" | "ignore" | null;
  projectId: string | null;
  routedProjectId: string | null;
  specifiedTemplate: string | undefined;
  autoStart: boolean;
  preference: string | null;
  projectDefaultTemplateId: string | null;
  targetTaskId: string | null;
  predictedStart: "pending" | "skipped_no_template" | "not_requested";
  startMode: "template" | "dispatch" | "direct" | "none";
  error: string | null;
  errorKey: ErrorKey | null;
  errorParams: ErrorParams | null;
  errorCode: "bad_project" | "bad_template" | "project_archived" | "ambiguous_external_target" | null;
  errorStatus: number | null;
};

export function sourceNamespace(sourceId: string | null, sourceType: string): string {
  return sourceId ? `src:${sourceId}` : `direct:${sourceType}`;
}

export function resolveActiveExternalTarget(
  store: FolioStore,
  projectId: string,
  namespace: string,
  externalRef: string,
): ActiveExternalTarget {
  const local = store.tasks.findActiveTaskByExternalIdentity(projectId, namespace, externalRef);
  if (local) return { kind: "match", task: local };
  if (projectId !== DEFAULT_PROJECT_ID) return { kind: "none" };
  const dispatched = store.tasks.listActiveDispatchedTasksByExternalIdentity(namespace, externalRef);
  if (dispatched.length === 0) return { kind: "none" };
  if (dispatched.length === 1) return { kind: "match", task: dispatched[0]! };
  return { kind: "ambiguous", taskIds: dispatched.map((item) => item.id) };
}

export function planInboundEvent(
  store: FolioStore,
  input: InboundEventInput,
  draftRules?: RoutingRule[],
  options?: { ensureDefaultProject?: boolean },
): InboundPlan {
  const source = input.sourceId ? store.events.getEventSource(input.sourceId) : null;
  if (input.sourceId && !source) throw httpError(400, "bad_source", "event.source_not_found");
  const namespace = sourceNamespace(input.sourceId, input.sourceType);
  const externalRef = `${input.sourceType}:${input.externalKey}`;
  const base = {
    namespace,
    externalRef,
    existing: null as ExternalEventRow | null,
    matchedRuleIndex: null as number | null,
    action: null as InboundPlan["action"],
    projectId: null as string | null,
    routedProjectId: null as string | null,
    specifiedTemplate: undefined as string | undefined,
    autoStart: false,
    preference: null as string | null,
    projectDefaultTemplateId: null as string | null,
    targetTaskId: null as string | null,
    predictedStart: "not_requested" as const,
    startMode: "none" as "template" | "dispatch" | "direct" | "none",
    error: null as string | null,
    errorKey: null as ErrorKey | null,
    errorParams: null as ErrorParams | null,
    errorCode: null as InboundPlan["errorCode"],
    errorStatus: null as number | null,
  };
  if (input.deliveryId) {
    const existing = store.events.findExternalEventByNamespace(namespace, input.deliveryId);
    if (existing) return { ...base, kind: "dedup", existing };
  }
  const rules = draftRules ?? readRoutingRules(source?.routing_rules_json ?? "[]");
  const matchedRuleIndex = rules.findIndex((item) => ruleMatches(item, {
    eventType: input.eventType,
    title: input.title,
    author: input.author,
    labels: input.labels,
    priority: input.priority,
    payload: input.payload,
    derivedMeta: input.derivedMeta,
  }));
  const rule = matchedRuleIndex >= 0 ? rules[matchedRuleIndex] : null;
  const action = rule ? (rule.action ?? "create_or_update") : (input.defaultAction ?? "create_or_update");
  const dispatchOn = dispatchEnabled(store);
  const explicitProjectId = rule?.projectId ?? input.projectId ?? source?.default_project_id ?? null;
  const dispatchFallback = !explicitProjectId && dispatchOn;
  const projectId = explicitProjectId ?? (dispatchFallback ? DEFAULT_PROJECT_ID : null);
  const specifiedTemplate = rule?.templateId ?? input.templateId ?? source?.default_template_id ?? undefined;
  const autoStart = rule?.autoStart !== undefined ? rule.autoStart : input.autoStart !== null ? input.autoStart : source?.auto_start === 1;
  const matched = {
    ...base,
    matchedRuleIndex: matchedRuleIndex >= 0 ? matchedRuleIndex : null,
    action,
    projectId,
    routedProjectId: projectId,
    specifiedTemplate,
    autoStart,
  };
  if (action === "ignore") return { ...matched, kind: "ignored" };
  const explicitProject = explicitProjectId ? store.tasks.getProject(explicitProjectId) : null;
  if (explicitProjectId && !explicitProject) return projectMissing(matched);
  let project = explicitProject ?? (dispatchFallback ? store.tasks.getDefaultProject() : null);
  if (!projectId) return projectMissing(matched);
  const resolved = resolveActiveExternalTarget(store, projectId, namespace, externalRef);
  if (resolved.kind === "ambiguous") {
    const errorParams = { taskIds: resolved.taskIds.join(", ") };
    return {
      ...matched,
      kind: "error",
      error: renderError("event.ambiguous_external_target", "zh", errorParams),
      errorKey: "event.ambiguous_external_target",
      errorParams,
      errorCode: "ambiguous_external_target",
      errorStatus: 409,
    };
  }
  const task = resolved.kind === "match" ? resolved.task : null;
  if (!task && action === "comment_only") return { ...matched, kind: "ignored", projectDefaultTemplateId: project?.default_template_id ?? null };
  if (task) {
    const targetProject = task.project_id === project?.id ? project : store.tasks.getProject(task.project_id);
    return {
      ...matched,
      kind: "append",
      projectId: task.project_id,
      targetTaskId: task.id,
      projectDefaultTemplateId: targetProject?.default_template_id ?? null,
      preference: task.template_id,
    };
  }
  if (dispatchFallback && !project) {
    project = options?.ensureDefaultProject ? store.tasks.ensureDefaultProject() : store.tasks.getDefaultProject();
    if (!project) return projectMissing(matched);
  }
  if (!project) return projectMissing(matched);
  if (project.archived_at !== null) {
    return { ...matched, kind: "error", error: renderError("project.archived", "zh"), errorKey: "project.archived", errorCode: "project_archived" };
  }
  let preference: string | null;
  try {
    preference = taskTemplatePreference(store, specifiedTemplate);
  } catch (error) {
    if (error instanceof HttpError) return { ...matched, kind: "error", error: error.message, errorKey: error.errorKey ?? null, errorCode: "bad_template" };
    throw error;
  }
  const dispatchPending = projectId === DEFAULT_PROJECT_ID && dispatchOn && preference === null && !project.default_template_id;
  const directRun = hasProjectDirectRunEnv(store, project);
  const predictedStart = !autoStart ? "not_requested" : preference !== null || Boolean(project.default_template_id) || dispatchPending || directRun ? "pending" : "skipped_no_template";
  const startMode = preference !== null || Boolean(project.default_template_id) ? "template" : dispatchPending ? "dispatch" : directRun ? "direct" : "none";
  return { ...matched, kind: "create", preference, projectDefaultTemplateId: project.default_template_id, predictedStart, startMode };
}

function projectMissing(matched: Omit<InboundPlan, "kind">): InboundPlan {
  return { ...matched, kind: "error", error: renderError("event.target_project_missing", "zh"), errorKey: "event.target_project_missing", errorCode: "bad_project" };
}

export function dryRunFromPlan(plan: InboundPlan): EventDryRun {
  const outcome = dryOutcome(plan);
  const autoStart = plan.kind === "create"
    ? plan.predictedStart === "pending" ? "start" : plan.predictedStart === "skipped_no_template" ? "skip_no_template" : "not_requested"
    : "not_requested";
  const templateId = plan.kind === "create" ? plan.preference ?? plan.specifiedTemplate ?? plan.projectDefaultTemplateId : plan.preference;
  return {
    dryRun: true,
    deduplicated: plan.kind === "dedup",
    matchedRuleIndex: plan.matchedRuleIndex,
    matchedRuleAction: plan.action,
    outcome,
    projectId: plan.projectId,
    templateId: templateId ?? null,
    targetTaskId: plan.targetTaskId,
    autoStart,
    error: plan.error,
    summaryText: drySummary(plan, outcome, autoStart),
  };
}

function dryOutcome(plan: InboundPlan): EventRunOutcome {
  if (plan.kind === "dedup") return "deduplicated";
  if (plan.kind === "error") return "error";
  if (plan.kind === "ignored") return "ignored";
  if (plan.kind === "append") return "appended_comment";
  return "created_task";
}

function drySummary(plan: InboundPlan, outcome: EventRunOutcome, autoStart: EventDryRun["autoStart"]): string {
  const rule = plan.matchedRuleIndex == null
    ? `未命中路由规则，使用默认策略（${plan.action ?? "create_or_update"}）`
    : `命中规则 ${plan.matchedRuleIndex + 1}（${plan.action}）`;
  if (outcome === "deduplicated") return `会去重：投递号已处理。${rule}。不会创建任务、评论或启动流程。`;
  if (outcome === "error") return `不会写入：${(plan.error ?? "无法处理").replace(/。$/, "")}。${rule}。`;
  if (outcome === "ignored") return `会忽略：${rule}。不会创建任务或评论。`;
  if (outcome === "appended_comment") return `会向已有任务 ${plan.targetTaskId} 追加评论，不新建任务。${rule}。`;
  const start = autoStart === "start" ? "会自动启动流程" : autoStart === "skip_no_template" ? "不会启动流程（没有可用模板）" : "不会自动启动流程";
  const template = plan.preference ?? plan.projectDefaultTemplateId;
  const mode = plan.startMode === "template" ? `模板 ${template}` : plan.startMode === "dispatch" ? "自动分发" : plan.startMode === "direct" ? "无模板直接执行（按项目默认执行环境）" : "模板 未指定";
  return `会新建任务。项目 ${plan.projectId}，${mode}。${start}。${rule}。`;
}
