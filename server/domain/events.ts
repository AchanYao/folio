import type { ExternalEventDto, TaskDto } from "@shared/types.js";
import { buildEventRunSummary, type EventRunSummary } from "@shared/event-run-summary.js";
import { newId } from "../crypto.js";
import type { DeskStore, ExternalEventRow, TaskRow } from "../db.js";
import { HttpError } from "../errors.js";
import { emitFolioEvent, publishComment } from "../events/bus.js";
import { parseRoutingRules } from "../events/rules.js";
import { humanName } from "../human-name.js";
import { redactSensitiveText } from "../redact.js";
import { presentExternalEvent, presentTask } from "../present.js";
import { taskTemplatePreference } from "./templates/preference.js";
import { buildTaskRow } from "./tasks/factory.js";
import { dryRunFromPlan, planInboundEvent, sourceNamespace, type InboundEventInput, type InboundPlan } from "./event-plan.js";
import type { WorkflowEngine } from "./workflow.js";

type ExternalStartStatus = "not_requested" | "pending" | "skipped_no_template" | "launching" | "started" | "queued" | "failed";

export type { InboundEventInput };
export { sourceNamespace };

type IngestResult = {
  status: "processed" | "deduplicated" | "ignored" | "error";
  event: ExternalEventDto;
  task: TaskDto | null;
};

export async function ingestExternalEvent(store: DeskStore, engine: WorkflowEngine, input: InboundEventInput): Promise<IngestResult> {
  const plan = planInboundEvent(store, input);
  if (plan.kind === "dedup" && plan.existing) return duplicated(store, plan.existing);
  if (plan.kind === "ignored") return finish(store, input, "ignored", null, null, runSummary(plan, {}));
  if (plan.kind === "error") {
    finish(store, input, "error", null, plan.error, runSummary(plan, { error: plan.error }));
    throw new HttpError(400, plan.errorCode ?? "bad_event", plan.error ?? "无法处理外部事件。");
  }
  const source = input.sourceId ? store.getEventSource(input.sourceId) : null;
  const namespace = plan.namespace;
  const projectId = plan.projectId ?? "";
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
    if (error instanceof HttpError) finish(store, input, "error", null, error.message, runSummary(plan, { error: error.message }));
    throw error;
  }
  if (claim.mode === "dedup") return duplicated(store, claim.existing);
  if (claim.mode === "comment_only") return finish(store, input, "ignored", null, null, runSummary(plan, {}));
  if (claim.mode === "merged") publishComment(claim.comment);
  if (claim.mode === "created" && claim.pending) {
    try {
      await engine.startWorkflow(claim.taskId, { kind: "system", name: "Folio" });
      const outcome = classifyStart(store, claim.taskId);
      settleCreatedStart(store, plan, claim, outcome.status, outcome.error);
    } catch (error) {
      // 建单与启动之间项目默认模板可能被清空或删除：此时没有可用模板是预期竞态，按跳过结算。
      if (error instanceof HttpError && error.code === "no_template") {
        settleCreatedStart(store, plan, claim, "skipped_no_template", null);
      } else {
        const reason = redactSensitiveText(error instanceof Error ? error.message : "流程没有启动。");
        settleCreatedStart(store, plan, claim, "failed", reason);
      }
    }
  }
  const saved = store.getTask(claim.taskId);
  const event = requireEvent(store, claim.eventId);
  const result = { status: "processed" as const, event: presentExternalEvent(event), task: saved ? presentTask(saved) : null };
  emitProcessed(result, input);
  return result;
}

export function existingDelivery(store: DeskStore, namespace: string, deliveryId: string | null): IngestResult | null {
  if (!deliveryId) return null;
  const existing = store.findExternalEventByNamespace(namespace, deliveryId);
  return existing ? duplicated(store, existing) : null;
}

export function recordIgnoredInbound(store: DeskStore, input: InboundEventInput, reason: string): IngestResult {
  return finish(store, input, "ignored", null, reason);
}

export function dryRunExternalEvent(store: DeskStore, body: Record<string, unknown>) {
  const draft = Object.hasOwn(body, "routingRules") ? parseRoutingRules(body.routingRules) : undefined;
  const fields = { ...body };
  delete fields.routingRules;
  return dryRunFromPlan(planInboundEvent(store, inboundFromBody(store, fields), draft));
}

export async function ingestFromBody(store: DeskStore, engine: WorkflowEngine, body: Record<string, unknown>): Promise<IngestResult> {
  return ingestExternalEvent(store, engine, inboundFromBody(store, body));
}

function inboundFromBody(store: DeskStore, body: Record<string, unknown>): InboundEventInput {
  const sourceId = body.sourceId == null || body.sourceId === "" ? null : required(body.sourceId, "事件源");
  const source = sourceId ? store.getEventSource(sourceId) : null;
  if (sourceId && !source) throw new HttpError(400, "bad_source", "事件源不存在。");
  const sourceType = body.sourceType == null || body.sourceType === ""
    ? source?.source_type ?? ""
    : required(body.sourceType, "来源类型");
  if (!sourceType) throw new HttpError(400, "bad_event", "来源类型不能为空。");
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
  store: DeskStore,
  input: InboundEventInput,
  status: "ignored" | "error",
  task: TaskRow | null,
  error: string | null,
  summary?: EventRunSummary,
): IngestResult {
  const stored = summary ?? buildEventRunSummary({
    outcome: status === "error" ? "error" : "ignored",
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
    event: presentExternalEvent(requireEvent(store, eventId)),
    task: task ? presentTask(store.getTask(task.id) ?? task) : null,
  };
  emitProcessed(result, input);
  return result;
}

function duplicated(store: DeskStore, existing: ExternalEventRow): IngestResult {
  const task = existing.task_id ? store.getTask(existing.task_id) : null;
  const result = {
    status: "deduplicated" as const,
    event: presentExternalEvent(existing),
    task: task ? presentTask(task) : null,
  };
  emitFolioEvent({
    type: "external_event.processed",
    taskId: task?.id,
    at: new Date().toISOString(),
    payload: { eventId: existing.id, status: "deduplicated", externalKey: existing.external_key },
  });
  return result;
}

function replay(store: DeskStore, input: InboundEventInput, error: unknown): IngestResult | null {
  if (!input.deliveryId || !isDeliveryDuplicate(error)) return null;
  const existing = store.findExternalEventByNamespace(sourceNamespace(input.sourceId, input.sourceType), input.deliveryId);
  return existing ? duplicated(store, existing) : null;
}

function insertEvent(
  store: DeskStore,
  input: InboundEventInput,
  status: "processed" | "ignored" | "error",
  taskId: string | null,
  error: string | null,
  now: string,
  startStatus: ExternalStartStatus | null,
  summary: EventRunSummary | null,
): string {
  const id = newId("evt");
  store.insertExternalEvent({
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

function settleCreatedStart(store: DeskStore, plan: InboundPlan, claim: Extract<Claim, { mode: "created" }>, startStatus: ExternalStartStatus, error: string | null): void {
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
  store.setExternalEventStart(claim.eventId, startStatus, error, JSON.stringify(summary));
  store.db.prepare("UPDATE activity SET body = ? WHERE id = ?").run(summary.summaryText, claim.activityId);
}

export function classifyStart(store: DeskStore, taskId: string): { status: ExternalStartStatus; error: string | null } {
  const task = store.getTask(taskId);
  if (!task) return { status: "failed", error: "任务没有写上。" };
  if (task.status === "closed" || task.workflow_state === "closed") return { status: "failed", error: "任务已关闭。" };
  if (task.workflow_state === "waiting_slot" || task.workflow_state === "waiting_dependencies") {
    return { status: "queued", error: null };
  }
  if (task.workflow_state === "failed") {
    const run = store.listStageRuns(taskId).at(-1);
    return { status: "failed", error: redactSensitiveText(run?.error ?? "流程没有启动。") };
  }
  const current = task.current_run_id ? store.getStageRun(task.current_run_id) : null;
  if (current && current.kind === "agent" && current.status === "starting") {
    return { status: "launching", error: null };
  }
  return { status: "started", error: null };
}

function requireEvent(store: DeskStore, id: string): ExternalEventRow {
  const row = store.getExternalEvent(id);
  if (row) return row;
  throw new HttpError(500, "internal", "事件没有写上。");
}

function emitProcessed(result: IngestResult, input: InboundEventInput): void {
  emitFolioEvent({
    type: "external_event.processed",
    taskId: result.task?.id,
    at: result.event.createdAt,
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
  store: DeskStore,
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
  store: DeskStore,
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
    const existing = store.findExternalEventByNamespace(plan.namespace, input.deliveryId);
    if (existing) return { mode: "dedup", existing };
  }
  let task = store.findTaskByExternalIdentity(plan.projectId, plan.namespace, plan.externalRef);
  if (!task && plan.action === "comment_only") return { mode: "comment_only" };
  if (!task) {
    // 建单只保存经过校验的显式偏好，不固化项目默认模板，也不生成 task_stages 快照。
    const preference = taskTemplatePreference(store, plan.specifiedTemplate);
    try {
      store.insertTask({ ...plan.row, template_id: preference });
    } catch (error) {
      if (!isTaskMergeConflict(error)) throw error;
      task = store.findTaskByExternalIdentity(plan.projectId, plan.namespace, plan.externalRef);
      if (!task) throw error;
    }
    if (!task) {
      const artifactId = plan.href ? newId("art") : null;
      if (artifactId && plan.href) {
        store.insertArtifact({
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
        const project = store.getProject(plan.projectId);
        startStatus = preference !== null || Boolean(project?.default_template_id) ? "pending" : "skipped_no_template";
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
      store.insertActivity({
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
  store.insertComment(comment);
  store.insertActivity({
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
  if (typeof value !== "string") throw new HttpError(400, "bad_field", `${label}需要是文字。`);
  const trimmed = value.trim();
  if (!allowEmpty && trimmed.length === 0) throw new HttpError(400, "bad_field", `${label}不能为空。`);
  if (trimmed.length > 20000) throw new HttpError(400, "bad_field", `${label}太长。`);
  return allowEmpty ? value.trim() : trimmed;
}

function boolFlag(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new HttpError(400, "bad_field", `${label}需要是布尔值。`);
  return value;
}

function stringLabels(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new HttpError(400, "bad_field", "标签需要是字符串列表。");
  }
  return value.map((item) => item.trim()).filter((item) => item.length > 0);
}
