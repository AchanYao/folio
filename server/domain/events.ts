import { HUMAN_ACTOR_NAME } from "@shared/human-identity.js";
import type { ExternalEventDto, TaskDto } from "@shared/types.js";
import { newId } from "../crypto.js";
import type { DeskStore, ExternalEventRow, TaskRow } from "../db.js";
import { HttpError } from "../errors.js";
import { emitFolioEvent, publishComment } from "../events/bus.js";
import { readRoutingRules, ruleMatches } from "../events/rules.js";
import { redactSensitiveText } from "../redact.js";
import { presentExternalEvent, presentTask } from "../present.js";
import { taskTemplatePreference } from "../workflow-api.js";
import type { WorkflowEngine } from "./workflow.js";

export type ExternalStartStatus = "not_requested" | "pending" | "skipped_no_template" | "launching" | "started" | "queued" | "failed";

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
  payload: unknown;
};

export type IngestResult = {
  status: "processed" | "deduplicated" | "ignored" | "error";
  event: ExternalEventDto;
  task: TaskDto | null;
};

export function sourceNamespace(sourceId: string | null, sourceType: string): string {
  return sourceId ? `src:${sourceId}` : `direct:${sourceType}`;
}

export async function ingestExternalEvent(store: DeskStore, engine: WorkflowEngine, input: InboundEventInput): Promise<IngestResult> {
  const source = input.sourceId ? store.getEventSource(input.sourceId) : null;
  if (input.sourceId && !source) throw new HttpError(400, "bad_source", "事件源不存在。");
  const namespace = sourceNamespace(input.sourceId, input.sourceType);
  if (input.deliveryId) {
    const existing = store.findExternalEventByNamespace(namespace, input.deliveryId);
    if (existing) return duplicated(store, existing);
  }
  const rules = readRoutingRules(source?.routing_rules_json ?? "[]");
  const rule = rules.find((item) => ruleMatches(item, {
    eventType: input.eventType,
    title: input.title,
    labels: input.labels,
    priority: input.priority,
    payload: input.payload,
  })) ?? null;
  const action = rule?.action ?? "create_or_update";
  if (action === "ignore") return finish(store, input, "ignored", null, null);
  const projectId = rule?.projectId ?? input.projectId ?? source?.default_project_id ?? null;
  const specifiedTemplate = rule?.templateId ?? input.templateId ?? source?.default_template_id ?? undefined;
  const autoStart = rule?.autoStart !== undefined ? rule.autoStart : input.autoStart !== null ? input.autoStart : source?.auto_start === 1;
  const externalRef = `${input.sourceType}:${input.externalKey}`;
  if (!projectId || !store.getProject(projectId)) {
    finish(store, input, "error", null, "目标项目不存在。");
    throw new HttpError(400, "bad_project", "目标项目不存在。");
  }
  const now = new Date().toISOString();
  const taskId = newId("tsk");
  const owner = HUMAN_ACTOR_NAME;
  const href = httpUrl(input.externalUrl);
  const row: TaskRow = {
    id: taskId,
    project_id: projectId,
    title: input.title.slice(0, 160),
    description: input.body.slice(0, 20000),
    status: "backlog",
    owner_type: "human",
    owner_name: owner,
    owner_agent_key: null,
    reviewer_name: owner,
    next_action: "",
    acceptance_criteria: "",
    acceptance_checklist_revision: 0,
    template_id: null,
    archive_agent_on_stage_deliver: 0,
    archive_workspace_on_workflow_complete: 0,
    reuse_stage_agent: 0,
    current_stage_id: null,
    workflow_state: "idle",
    completed_at: null,
    closed_at: null,
    closed_by: null,
    close_reason: null,
    external_ref: externalRef,
    external_url: href ?? "",
    external_source_id: input.sourceId,
    external_namespace: namespace,
    current_run_id: null,
    auto_reject_count: 0,
    max_rejects: 3,
    reject_limit_prompt: "",
    auto_reject_source_stage_id: null,
    worktree_enabled: null,
    worktree_base: null,
    priority: "none",
    created_at: now,
    updated_at: now,
  };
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
    });
  } catch (error) {
    const again = replay(store, input, error);
    if (again) return again;
    if (error instanceof HttpError) finish(store, input, "error", null, error.message);
    throw error;
  }
  if (claim.mode === "dedup") return duplicated(store, claim.existing);
  if (claim.mode === "comment_only") return finish(store, input, "ignored", null, null);
  if (claim.mode === "merged") publishComment(claim.comment);
  if (claim.mode === "created" && claim.pending) {
    try {
      await engine.startWorkflow(claim.taskId, { kind: "system", name: "Folio" });
      const outcome = classifyStart(store, claim.taskId);
      store.setExternalEventStart(claim.eventId, outcome.status, outcome.error);
    } catch (error) {
      // 建单与启动之间项目默认模板可能被清空或删除：此时没有可用模板是预期竞态，按跳过结算。
      if (error instanceof HttpError && error.code === "no_template") {
        store.setExternalEventStart(claim.eventId, "skipped_no_template", null);
      } else {
        const reason = redactSensitiveText(error instanceof Error ? error.message : "流程没有启动。");
        store.setExternalEventStart(claim.eventId, "failed", reason);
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

export async function ingestFromBody(store: DeskStore, engine: WorkflowEngine, body: Record<string, unknown>): Promise<IngestResult> {
  const sourceId = body.sourceId == null || body.sourceId === "" ? null : required(body.sourceId, "事件源");
  const source = sourceId ? store.getEventSource(sourceId) : null;
  if (sourceId && !source) throw new HttpError(400, "bad_source", "事件源不存在。");
  const sourceType = body.sourceType == null || body.sourceType === ""
    ? source?.source_type ?? ""
    : required(body.sourceType, "来源类型");
  if (!sourceType) throw new HttpError(400, "bad_event", "来源类型不能为空。");
  const labels = body.labels === undefined ? [] : stringLabels(body.labels);
  const autoStart = body.autoStart === undefined ? null : boolFlag(body.autoStart, "自动启动");
  return ingestExternalEvent(store, engine, {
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
  });
}

function finish(
  store: DeskStore,
  input: InboundEventInput,
  status: "ignored" | "error",
  task: TaskRow | null,
  error: string | null,
): IngestResult {
  const now = new Date().toISOString();
  let eventId = "";
  try {
    store.transaction(() => {
      eventId = insertEvent(store, input, status, task?.id ?? null, error, now, null);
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
    created_at: now,
  });
  return id;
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
  | { mode: "merged"; eventId: string; taskId: string; comment: { id: string; task_id: string; stage_run_id: null; actor_type: "system"; created_at: string } }
  | { mode: "created"; eventId: string; taskId: string; pending: boolean };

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
      if (plan.href) {
        store.insertArtifact({
          id: newId("art"),
          task_id: plan.row.id,
          label: "外部链接",
          href: plan.href,
          created_by: "Folio",
          created_at: plan.now,
        });
      }
      store.insertActivity({
        id: newId("act"),
        task_id: plan.row.id,
        actor_type: "system",
        actor_name: "Folio",
        kind: "event_ingested",
        body: `${input.sourceType} ${input.externalKey}`,
        created_at: plan.now,
      });
      let startStatus: ExternalStartStatus = "not_requested";
      if (plan.autoStart) {
        const project = store.getProject(plan.projectId);
        startStatus = preference !== null || Boolean(project?.default_template_id) ? "pending" : "skipped_no_template";
      }
      return {
        mode: "created",
        eventId: insertEvent(store, input, "processed", plan.row.id, null, plan.now, startStatus),
        taskId: plan.row.id,
        pending: startStatus === "pending",
      };
    }
  }
  const note = commentBody(plan.sourceName, input);
  const comment = {
    id: newId("cmt"),
    task_id: task.id,
    stage_run_id: null,
    actor_type: "system" as const,
    actor_name: input.author || plan.sourceName || "外部事件",
    body: note,
    created_at: plan.now,
  };
  store.insertComment(comment);
  store.insertActivity({
    id: newId("act"),
    task_id: task.id,
    actor_type: "system",
    actor_name: "Folio",
    kind: "event_synced",
    body: note,
    created_at: plan.now,
  });
  return {
    mode: "merged",
    eventId: insertEvent(store, input, "processed", task.id, null, plan.now, null),
    taskId: task.id,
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
