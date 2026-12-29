import type { FolioLanguage } from "@shared/dto/common.js";
import { buildEventRunSummary, type EventRunSummary } from "@shared/event-run-summary.js";
import { newId } from "../crypto.js";
import type { FolioStore } from "../store/index.js";
import type { ExternalEventRow } from "../store/events.js";
import type { TaskRow } from "../store/tasks.js";
import { assertProjectActive } from "../default-project.js";
import { HttpError, httpError } from "../errors.js";
import { emitFolioEvent, publishComment } from "../events/bus.js";
import { parseRoutingRules } from "../events/rules.js";
import { humanName } from "../human-name.js";
import { redactSensitiveText } from "../redact.js";
import { taskTemplatePreference } from "./templates/preference.js";
import { dispatchEnabled } from "../dispatch-settings.js";
import { hasProjectDirectRunEnv } from "./project-direct-run.js";
import { needsRemoteTaskStartEnv } from "./task-env.js";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import { buildTaskRow } from "./tasks/factory.js";
import { dryRunFromPlan, planInboundEvent, resolveActiveExternalTarget, sourceNamespace, type InboundEventInput, type InboundPlan } from "./event-plan.js";
import { classifyStart, type ExternalStartStatus } from "./workflow/rules.js";

// The only engine action an external event takes. Naming it here keeps this module
// out of the workflow engine's dependency graph: the engine starts workflows, and
// this is the whole surface it offers events.
export type WorkflowStarter = {
  startWorkflow(taskId: string, actor: { kind: "system"; name: string }, options?: { deferRemote?: boolean }): Promise<void>;
  trackBackground?(work: Promise<void>): void;
  isStopped?(): boolean;
  knownSecrets?(): readonly string[];
};

export type IngestTimings = {
  onStartWorkflowMs?: (durationMs: number) => void;
};

export type { InboundEventInput };
export { sourceNamespace };

export type IngestResult = {
  status: "processed" | "deduplicated" | "ignored" | "error";
  event: ExternalEventRow;
  task: TaskRow | null;
};

export async function ingestExternalEvent(
  store: FolioStore,
  engine: WorkflowStarter,
  input: InboundEventInput,
  timings?: IngestTimings,
): Promise<IngestResult> {
  const plan = planInboundEvent(store, input, undefined, { ensureDefaultProject: true });
  if (plan.kind === "dedup" && plan.existing) return duplicated(store, plan.existing);
  if (plan.kind === "ignored") return finish(store, input, "ignored", null, null, runSummary(plan, {}));
  if (plan.kind === "error") {
    finish(store, input, "error", null, plan.error, runSummary(plan, { error: plan.error }));
    throw httpError(plan.errorStatus ?? 400, plan.errorCode ?? "bad_event", plan.errorKey ?? "event.unhandled", plan.errorParams ?? undefined);
  }
  const source = input.sourceId ? store.events.getEventSource(input.sourceId) : null;
  const namespace = plan.namespace;
  const projectId = plan.routedProjectId ?? plan.projectId ?? "";
  const specifiedTemplate = plan.specifiedTemplate;
  const autoStart = plan.autoStart;
  const externalRef = plan.externalRef;
  const action = plan.action ?? "create_or_update";
  const now = new Date().toISOString();
  const taskId = newId("tsk");
  const owner = humanName(store);
  const href = httpUrl(input.externalUrl);
  const row = buildTaskRow({
    id: taskId,
    project_id: projectId,
    title: input.title.slice(0, 160),
    description: input.body.slice(0, 20000),
    owner_name: owner,
    reviewer_name: owner,
    external_ref: externalRef,
    external_url: href ?? "",
    external_source_id: input.sourceId,
    external_namespace: namespace,
    created_at: now,
    updated_at: now,
  });
  let claim: Claim;
  try {
    claim = await writeClaim(store, input, {
      projectId,
      namespace,
      externalRef,
      action,
      specifiedTemplate,
      autoStart,
      sourceName: source?.name ?? input.sourceType,
      now,
      href,
      row,
      inbound: plan,
    });
  } catch (error) {
    const again = replay(store, input, error);
    if (again) return again;
    if (error instanceof HttpError) {
      finish(store, input, "error", null, error.message, buildEventRunSummary({
        outcome: "error",
        matchedRuleIndex: plan.matchedRuleIndex,
        matchedRuleAction: plan.action,
        error: error.message,
      }));
    }
    throw error;
  }
  if (claim.mode === "dedup") return duplicated(store, claim.existing);
  if (claim.mode === "comment_only") return finish(store, input, "ignored", null, null, runSummary(plan, {}));
  if (claim.mode === "merged") publishComment(claim.comment);
  if (claim.mode === "created" && claim.pending) {
    if (engine.trackBackground && needsRemoteTaskStartEnv(store, claim.taskId)) {
      engine.trackBackground(startCreatedEventInBackground(store, engine, plan, claim));
    } else {
      const startStarted = performance.now();
      try {
        await engine.startWorkflow(claim.taskId, { kind: "system", name: "Folio" }, { deferRemote: true });
        const outcome = classifyStart(store, claim.taskId);
        settleCreatedStart(store, plan, claim, outcome.status, outcome.error ? redactSensitiveText(outcome.error, engine.knownSecrets?.()) : null);
      } catch (error) {
        settleStartError(store, engine, plan, claim, error);
      } finally {
        timings?.onStartWorkflowMs?.(performance.now() - startStarted);
      }
    }
  }
  const saved = store.tasks.getTask(claim.taskId);
  const event = requireEvent(store, claim.eventId);
  const result = { status: "processed" as const, event, task: saved ?? null };
  emitProcessed(result, input);
  return result;
}

export function existingDelivery(store: FolioStore, namespace: string, deliveryId: string | null): IngestResult | null {
  if (!deliveryId) return null;
  const existing = store.events.findExternalEventByNamespace(namespace, deliveryId);
  return existing ? duplicated(store, existing) : null;
}

export function recordIgnoredInbound(store: FolioStore, input: InboundEventInput, reason: string): IngestResult {
  const summary = buildEventRunSummary({
    outcome: "ignored",
    matchedRuleIndex: null,
    matchedRuleAction: null,
    reason,
  });
  return finish(store, input, "ignored", null, null, summary);
}

export function recordAcknowledgedInbound(store: FolioStore, input: InboundEventInput): IngestResult {
  const summary = buildEventRunSummary({
    outcome: "acknowledged",
    matchedRuleIndex: null,
    matchedRuleAction: null,
  });
  return finish(store, input, "processed", null, null, summary);
}

export function dryRunExternalEvent(
  store: FolioStore,
  body: Record<string, unknown>,
  language?: FolioLanguage,
  options?: { includeTranslations?: boolean },
) {
  const draft = Object.hasOwn(body, "routingRules") ? parseRoutingRules(body.routingRules) : undefined;
  const fields = { ...body };
  delete fields.routingRules;
  return dryRunFromPlan(planInboundEvent(store, inboundFromBody(store, fields), draft), language, options);
}

export function planInboundEventFromBody(store: FolioStore, body: Record<string, unknown>): InboundPlan {
  return planInboundEvent(store, inboundFromBody(store, body), undefined, { ensureDefaultProject: false });
}

export async function ingestFromBody(store: FolioStore, engine: WorkflowStarter, body: Record<string, unknown>): Promise<IngestResult> {
  return ingestExternalEvent(store, engine, inboundFromBody(store, body));
}

function inboundFromBody(store: FolioStore, body: Record<string, unknown>): InboundEventInput {
  const sourceId = body.sourceId == null || body.sourceId === "" ? null : required(body.sourceId, "事件源");
  const source = sourceId ? store.events.getEventSource(sourceId) : null;
  if (sourceId && !source) throw httpError(400, "bad_source", "event.source_not_found");
  const sourceType = body.sourceType == null || body.sourceType === ""
    ? source?.source_type ?? ""
    : required(body.sourceType, "来源类型");
  if (!sourceType) throw httpError(400, "bad_event", "event.source_type_required");
  const labels = body.labels === undefined ? [] : stringLabels(body.labels);
  const autoStart = body.autoStart === undefined ? null : boolFlag(body.autoStart, "自动启动");
  return {
    sourceId,
    sourceType,
    externalKey: required(body.externalKey, "外部键"),
    deliveryId: body.deliveryId == null || body.deliveryId === "" ? null : required(body.deliveryId, "投递号"),
    eventType: required(body.eventType, "事件类型"),
    title: required(body.title, "标题"),
    body: body.body === undefined ? "" : required(body.body, "正文", true),
    externalUrl: body.externalUrl === undefined ? "" : required(body.externalUrl, "外部链接", true),
    author: body.author === undefined ? "" : required(body.author, "作者", true),
    labels,
    priority: body.priority == null || body.priority === "" ? null : required(body.priority, "优先级"),
    projectId: body.projectId == null || body.projectId === "" ? null : required(body.projectId, "项目"),
    templateId: body.templateId == null || body.templateId === "" ? null : required(body.templateId, "模板"),
    autoStart,
    payload: body.payload ?? body,
  };
}

function finish(
  store: FolioStore,
  input: InboundEventInput,
  status: "processed" | "ignored" | "error",
  task: TaskRow | null,
  error: string | null,
  summary?: EventRunSummary,
): IngestResult {
  const stored = summary ?? buildEventRunSummary({
    outcome: status === "error" ? "error" : status === "processed" ? "acknowledged" : "ignored",
    matchedRuleIndex: null,
    matchedRuleAction: null,
    error,
  });
  const now = new Date().toISOString();
  let eventId = "";
  try {
    store.transaction(() => {
      eventId = insertEvent(store, input, status, task?.id ?? null, error, now, null, stored);
    });
  } catch (caught) {
    const again = replay(store, input, caught);
    if (again) return again;
    throw caught;
  }
  const result = {
    status,
    event: requireEvent(store, eventId),
    task: task ? store.tasks.getTask(task.id) ?? task : null,
  };
  emitProcessed(result, input);
  return result;
}

function duplicated(store: FolioStore, existing: ExternalEventRow): IngestResult {
  const task = existing.task_id ? store.tasks.getTask(existing.task_id) : null;
  const result = {
    status: "deduplicated" as const,
    event: existing,
    task,
  };
  emitFolioEvent({
    type: "external_event.processed",
    taskId: task?.id,
    at: new Date().toISOString(),
    payload: { eventId: existing.id, status: "deduplicated", externalKey: existing.external_key },
  });
  return result;
}

function replay(store: FolioStore, input: InboundEventInput, error: unknown): IngestResult | null {
  if (!input.deliveryId || !isDeliveryDuplicate(error)) return null;
  const existing = store.events.findExternalEventByNamespace(sourceNamespace(input.sourceId, input.sourceType), input.deliveryId);
  return existing ? duplicated(store, existing) : null;
}

function insertEvent(
  store: FolioStore,
  input: InboundEventInput,
  status: "processed" | "ignored" | "error",
  taskId: string | null,
  error: string | null,
  now: string,
  startStatus: ExternalStartStatus | null,
  summary: EventRunSummary | null,
): string {
  const id = newId("evt");
  store.events.insertExternalEvent({
    id,
    source_id: input.sourceId,
    source_namespace: sourceNamespace(input.sourceId, input.sourceType),
    source_type: input.sourceType,
    external_key: input.externalKey,
    delivery_id: input.deliveryId,
    event_type: input.eventType,
    title: input.title.slice(0, 500),
    body: input.body,
    external_url: input.externalUrl,
    author: input.author,
    labels_json: JSON.stringify(input.labels),
    payload_json: JSON.stringify(input.payload ?? {}),
    task_id: taskId,
    status,
    start_status: startStatus,
    error,
    run_summary_json: summary ? JSON.stringify(summary) : null,
    created_at: now,
  });
  return id;
}

function runSummary(plan: InboundPlan, extra: { taskId?: string | null; commentId?: string | null; artifactId?: string | null; startStatus?: string | null; templateId?: string | null; error?: string | null }): EventRunSummary {
  const outcome = plan.kind === "dedup" ? "deduplicated" : plan.kind === "error" ? "error" : plan.kind === "append" ? "appended_comment" : plan.kind === "create" ? "created_task" : "ignored";
  return buildEventRunSummary({
    outcome,
    matchedRuleIndex: plan.matchedRuleIndex,
    matchedRuleAction: plan.action,
    ...extra,
  });
}

function settleCreatedStart(store: FolioStore, plan: InboundPlan, claim: Extract<Claim, { mode: "created" }>, startStatus: ExternalStartStatus, error: string | null): void {
  const summary = buildEventRunSummary({
    outcome: "created_task",
    matchedRuleIndex: plan.matchedRuleIndex,
    matchedRuleAction: plan.action,
    taskId: claim.taskId,
    startStatus,
    templateId: claim.templateId,
    artifactId: claim.artifactId,
    error,
  });
  store.events.setExternalEventStart(claim.eventId, startStatus, error, JSON.stringify(summary));
  store.collaboration.updateActivityBody(claim.activityId, summary.summaryText);
}

function settleStartError(
  store: FolioStore,
  engine: WorkflowStarter,
  plan: InboundPlan,
  claim: Extract<Claim, { mode: "created" }>,
  error: unknown,
): void {
  // 建单与启动之间项目默认模板可能被清空或删除：此时没有可用模板是预期竞态，按跳过结算。
  if (error instanceof HttpError && error.code === "no_template") {
    settleCreatedStart(store, plan, claim, "skipped_no_template", null);
    return;
  }
  const reason = redactSensitiveText(error instanceof Error ? error.message : "流程没有启动。", engine.knownSecrets?.());
  settleCreatedStart(store, plan, claim, "failed", reason);
}

function eventStillPending(store: FolioStore, claim: Extract<Claim, { mode: "created" }>): boolean {
  if (!store.tasks.getTask(claim.taskId)) return false;
  return store.events.getExternalEvent(claim.eventId)?.start_status === "pending";
}

async function startCreatedEventInBackground(
  store: FolioStore,
  engine: WorkflowStarter,
  plan: InboundPlan,
  claim: Extract<Claim, { mode: "created" }>,
): Promise<void> {
  if (engine.isStopped?.() || !store.isOpen() || !eventStillPending(store, claim)) return;
  try {
    await engine.startWorkflow(claim.taskId, { kind: "system", name: "Folio" }, { deferRemote: true });
    if (engine.isStopped?.() || !store.isOpen() || !eventStillPending(store, claim)) return;
    const outcome = classifyStart(store, claim.taskId);
    const error = outcome.error ? redactSensitiveText(outcome.error, engine.knownSecrets?.()) : null;
    settleCreatedStart(store, plan, claim, outcome.status, error);
  } catch (error) {
    if (engine.isStopped?.() || !store.isOpen() || !eventStillPending(store, claim)) return;
    if (error instanceof HttpError && (error.code === "workflow_busy" || error.code === "already_done")) {
      const outcome = classifyStart(store, claim.taskId);
      const redacted = outcome.error ? redactSensitiveText(outcome.error, engine.knownSecrets?.()) : null;
      settleCreatedStart(store, plan, claim, outcome.status, redacted);
      return;
    }
    if (error instanceof HttpError && error.code === "task_closed") {
      settleCreatedStart(store, plan, claim, "failed", "任务已关闭。");
      return;
    }
    settleStartError(store, engine, plan, claim, error);
  }
}

function requireEvent(store: FolioStore, id: string): ExternalEventRow {
  const row = store.events.getExternalEvent(id);
  if (row) return row;
  throw httpError(500, "internal", "event.insert_failed");
}

function emitProcessed(result: IngestResult, input: InboundEventInput): void {
  emitFolioEvent({
    type: "external_event.processed",
    taskId: result.task?.id,
    at: result.event.created_at,
    payload: { eventId: result.event.id, status: result.status, externalKey: input.externalKey, sourceId: input.sourceId },
  });
}

function commentBody(sourceName: string, input: InboundEventInput): string {
  return [`来源 ${sourceName}${input.author ? ` · ${input.author}` : ""}`, input.title, input.body].filter((line) => line.length > 0).join("\n");
}

function httpUrl(value: string): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if ([...value].some((char) => char.charCodeAt(0) < 32)) return null;
    return value;
  } catch {
    return null;
  }
}

function isDeliveryDuplicate(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  if (String(error.code) !== "SQLITE_CONSTRAINT_UNIQUE" || !("message" in error)) return false;
  return String(error.message).includes("external_events.");
}

function isTaskMergeConflict(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  if (String(error.code) !== "SQLITE_CONSTRAINT_UNIQUE" || !("message" in error)) return false;
  return String(error.message).includes("tasks.external_namespace");
}

function isSqliteBusy(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  const code = String(error.code);
  return code === "SQLITE_BUSY" || code === "SQLITE_BUSY_SNAPSHOT";
}

async function writeClaim(
  store: FolioStore,
  input: InboundEventInput,
  plan: Parameters<typeof claimInbound>[2],
): Promise<Claim> {
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return store.transaction(() => claimInbound(store, input, plan));
    } catch (error) {
      last = error;
      if (!isSqliteBusy(error) || attempt === 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
  throw last;
}

type Claim =
  | { mode: "dedup"; existing: ExternalEventRow }
  | { mode: "comment_only" }
  | { mode: "merged"; eventId: string; taskId: string; activityId: string; comment: { id: string; task_id: string; stage_run_id: null; actor_type: "system"; created_at: string } }
  | { mode: "created"; eventId: string; taskId: string; pending: boolean; activityId: string; templateId: string | null; artifactId: string | null };

function claimInbound(
  store: FolioStore,
  input: InboundEventInput,
  plan: {
    projectId: string;
    namespace: string;
    externalRef: string;
    action: string;
    specifiedTemplate: string | undefined;
    autoStart: boolean;
    sourceName: string;
    now: string;
    href: string | null;
    row: TaskRow;
    inbound: InboundPlan;
  },
): Claim {
  if (input.deliveryId) {
    const existing = store.events.findExternalEventByNamespace(plan.namespace, input.deliveryId);
    if (existing) return { mode: "dedup", existing };
  }
  const resolved = resolveActiveExternalTarget(store, plan.projectId, plan.namespace, plan.externalRef);
  if (resolved.kind === "ambiguous") {
    throw httpError(409, "ambiguous_external_target", "event.ambiguous_external_target", {
      taskIds: resolved.taskIds.join(", "),
    });
  }
  let task = resolved.kind === "match" ? resolved.task : null;
  if (!task && plan.action === "comment_only") return { mode: "comment_only" };
  if (!task) {
    const targetProject = store.tasks.getProject(plan.projectId);
    if (!targetProject) throw httpError(400, "bad_project", "event.target_project_missing");
    assertProjectActive(targetProject);
    // 建单只保存经过校验的显式偏好，不固化项目默认模板，也不生成 task_stages 快照。
    const preference = taskTemplatePreference(store, plan.specifiedTemplate);
    try {
      store.tasks.insertTask({ ...plan.row, template_id: preference });
    } catch (error) {
      if (!isTaskMergeConflict(error)) throw error;
      const retried = resolveActiveExternalTarget(store, plan.projectId, plan.namespace, plan.externalRef);
      if (retried.kind === "ambiguous") {
        throw httpError(409, "ambiguous_external_target", "event.ambiguous_external_target", {
          taskIds: retried.taskIds.join(", "),
        });
      }
      task = retried.kind === "match" ? retried.task : null;
      if (!task) throw error;
    }
    if (!task) {
      const artifactId = plan.href ? newId("art") : null;
      if (artifactId && plan.href) {
        store.collaboration.insertArtifact({
          id: artifactId,
          task_id: plan.row.id,
          label: "外部链接",
          href: plan.href,
          created_by: "Folio",
          created_at: plan.now,
        });
      }
      const activityId = newId("act");
      let startStatus: ExternalStartStatus = "not_requested";
      if (plan.autoStart) {
        const project = store.tasks.getProject(plan.projectId);
        const dispatchPending = plan.projectId === DEFAULT_PROJECT_ID && dispatchEnabled(store) && preference === null && !project?.default_template_id;
        const directRun = hasProjectDirectRunEnv(store, project);
        startStatus = preference !== null || Boolean(project?.default_template_id) || dispatchPending || directRun ? "pending" : "skipped_no_template";
      }
      const summary = buildEventRunSummary({
        outcome: "created_task",
        matchedRuleIndex: plan.inbound.matchedRuleIndex,
        matchedRuleAction: plan.inbound.action,
        taskId: plan.row.id,
        artifactId,
        startStatus,
        templateId: preference,
      });
      store.collaboration.insertActivity({
        id: activityId,
        task_id: plan.row.id,
        actor_type: "system",
        actor_name: "Folio",
        kind: "event_ingested",
        body: summary.summaryText,
        created_at: plan.now,
      });
      return {
        mode: "created",
        eventId: insertEvent(store, input, "processed", plan.row.id, null, plan.now, startStatus, summary),
        taskId: plan.row.id,
        pending: startStatus === "pending",
        activityId,
        templateId: preference,
        artifactId,
      };
    }
  }
  const note = commentBody(plan.sourceName, input);
  const activityId = newId("act");
  const comment = {
    id: newId("cmt"),
    task_id: task.id,
    stage_run_id: null,
    actor_type: "system" as const,
    actor_name: input.author || plan.sourceName || "外部事件",
    body: note,
    created_at: plan.now,
  };
  const summary = buildEventRunSummary({
    outcome: "appended_comment",
    matchedRuleIndex: plan.inbound.matchedRuleIndex,
    matchedRuleAction: plan.inbound.action,
    taskId: task.id,
    commentId: comment.id,
  });
  store.collaboration.insertComment(comment);
  store.collaboration.insertActivity({
    id: activityId,
    task_id: task.id,
    actor_type: "system",
    actor_name: "Folio",
    kind: "event_synced",
    body: `${summary.summaryText}\n${note}`,
    created_at: plan.now,
  });
  return {
    mode: "merged",
    eventId: insertEvent(store, input, "processed", task.id, null, plan.now, null, summary),
    taskId: task.id,
    activityId,
    comment,
  };
}

function required(value: unknown, label: string, allowEmpty = false): string {
  if (typeof value !== "string") throw httpError(400, "bad_field", "field.must_be_text", { label });
  const trimmed = value.trim();
  if (!allowEmpty && trimmed.length === 0) throw httpError(400, "bad_field", "field.required", { label });
  if (trimmed.length > 20000) throw httpError(400, "bad_field", "field.too_long", { label });
  return allowEmpty ? value.trim() : trimmed;
}

function boolFlag(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw httpError(400, "bad_field", "field.must_be_boolean", { label });
  return value;
}

function stringLabels(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw httpError(400, "bad_field", "event.label_list");
  }
  return value.map((item) => item.trim()).filter((item) => item.length > 0);
}
