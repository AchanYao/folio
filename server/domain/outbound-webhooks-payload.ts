import { randomBytes } from "node:crypto";
import {
  OUTBOUND_WEBHOOK_EVENT_TYPES,
  type OutboundWebhookDeliveryDto,
  type OutboundWebhookDeliverySummaryDto,
  type OutboundWebhookDto,
  type OutboundWebhookEnvelopeV1,
  type OutboundWebhookEventType,
} from "@shared/dto/outbound-webhooks.js";
import { httpError } from "../errors.js";
import {
  validateOutboundWebhookUrl,
  type OutboundWebhookSecurityPolicy,
} from "../outbound-webhook-sender.js";
import { redactSensitiveText } from "../redact.js";
import type { FolioStore } from "../store/index.js";
import type { OutboundWebhookDeliveryRow, OutboundWebhookRow } from "../store/outbound-webhooks.js";
import { redactEventPayload, TASK_EVENT_PROTOCOL, type TaskEventDto } from "../store/task-events.js";

export const VALID_OUTBOUND_EVENT_SET = new Set<string>(OUTBOUND_WEBHOOK_EVENT_TYPES);
const MAX_SUMMARY_LENGTH = 300;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasSecretForbiddenChar(value: string): boolean {
  return /\s/.test(value) || hasControlChar(value);
}

export function generateSigningSecret(): string {
  return `whs_${randomBytes(24).toString("base64url")}`;
}

export function parseWebhookName(raw: unknown): string {
  if (typeof raw !== "string") throw httpError(400, "bad_field", "outbound_webhook.name_invalid");
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > 80 || hasControlChar(trimmed)) {
    throw httpError(400, "bad_field", "outbound_webhook.name_invalid");
  }
  return trimmed;
}

export function parseWebhookUrl(raw: unknown, policy: OutboundWebhookSecurityPolicy) {
  if (typeof raw !== "string") throw httpError(400, "bad_field", "outbound_webhook.url_invalid");
  const result = validateOutboundWebhookUrl(raw, policy);
  if (!result.ok) {
    throw httpError(400, "bad_field", result.errorKey);
  }
  return result;
}

export function parseWebhookEventTypes(raw: unknown): OutboundWebhookEventType[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw httpError(400, "bad_field", "outbound_webhook.events_invalid");
  }
  const seen = new Set<OutboundWebhookEventType>();
  for (const item of raw) {
    if (typeof item !== "string" || !VALID_OUTBOUND_EVENT_SET.has(item)) {
      throw httpError(400, "bad_field", "outbound_webhook.events_invalid");
    }
    seen.add(item as OutboundWebhookEventType);
  }
  return OUTBOUND_WEBHOOK_EVENT_TYPES.filter((type) => seen.has(type));
}

export function parseWebhookProjectId(raw: unknown, store: FolioStore): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") throw httpError(400, "bad_field", "outbound_webhook.project_missing");
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!store.tasks.getProject(trimmed)) {
    throw httpError(400, "bad_field", "outbound_webhook.project_missing");
  }
  return trimmed;
}

export function parseOptionalSigningSecret(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string" || raw.length < 16 || raw.length > 200 || hasSecretForbiddenChar(raw)) {
    throw httpError(400, "bad_field", "outbound_webhook.secret_invalid");
  }
  return raw;
}

export function parseExpectedVersion(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
    throw httpError(400, "bad_field", "outbound_webhook.version_required");
  }
  return raw;
}

export function parseRotateSecret(raw: unknown): boolean {
  if (raw === undefined) return false;
  if (typeof raw !== "boolean") throw httpError(400, "bad_field", "outbound_webhook.rotate_secret_invalid");
  return raw;
}

export function parseStoredEventTypes(raw: string): OutboundWebhookEventType[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is OutboundWebhookEventType => typeof item === "string" && VALID_OUTBOUND_EVENT_SET.has(item));
  } catch {
    return [];
  }
}

export function presentOutboundWebhook(
  row: OutboundWebhookRow,
  existingProjects: ReadonlySet<string>,
  lastDelivery: OutboundWebhookDeliveryRow | null,
  hasSigningSecret: boolean,
): OutboundWebhookDto {
  return {
    id: row.id,
    name: row.name,
    urlOrigin: row.url_origin,
    hasUrlPathOrQuery: row.has_url_path_or_query === 1,
    eventTypes: parseStoredEventTypes(row.event_types_json),
    projectId: row.project_id,
    projectDeleted: row.project_id !== null && !existingProjects.has(row.project_id),
    hasSigningSecret,
    version: row.version,
    droppedCount: row.dropped_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastDelivery: lastDelivery ? presentDeliverySummary(lastDelivery) : null,
  };
}

export function presentDeliverySummary(row: OutboundWebhookDeliveryRow): OutboundWebhookDeliverySummaryDto {
  return {
    id: row.id,
    eventType: row.event_type,
    status: row.status,
    attemptCount: row.attempt_count,
    maxAttempts: row.max_attempts,
    nextAttemptAt: row.next_attempt_at,
    lastAttemptAt: row.last_attempt_at,
    responseStatus: row.response_status,
    durationMs: row.duration_ms,
    errorSummary: row.error_summary,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function presentDelivery(row: OutboundWebhookDeliveryRow): OutboundWebhookDeliveryDto {
  return {
    ...presentDeliverySummary(row),
    webhookId: row.webhook_id,
    eventSeq: row.event_seq,
    eventId: row.event_id,
    taskId: row.task_id,
  };
}

export function sanitizeErrorSummary(value: string | null, secrets: readonly string[]): string | null {
  if (!value) return null;
  return clipSingleLine(value, secrets);
}

export function buildOutboundEventEnvelope(
  store: FolioStore,
  deliveryId: string,
  sub: OutboundWebhookRow,
  event: TaskEventDto,
  eventType: OutboundWebhookEventType,
  secrets: readonly string[],
): OutboundWebhookEnvelopeV1 {
  const task = store.tasks.getTask(event.taskId);
  const project = store.tasks.getProject(event.projectId) ?? (task ? store.tasks.getProject(task.project_id) : null);
  const stage = event.stageId ? store.workflow.getTaskStage(event.stageId) : null;
  const data = buildBoundedEventData(eventType, event.payload, secrets);
  const title = task?.title ?? event.taskId;
  const summary = clipSingleLine(buildEventSummary(eventType, title, stage?.name ?? null, data), secrets);

  const envelope: OutboundWebhookEnvelopeV1 = {
    schemaVersion: 1,
    deliveryId,
    eventId: event.id,
    eventSeq: event.seq,
    eventType,
    occurredAt: event.at,
    subscription: { id: sub.id, name: sub.name },
    task: {
      id: event.taskId,
      title,
      projectId: event.projectId,
      projectName: project?.name ?? task?.project_name ?? "",
      status: task?.status ?? "unknown",
      workflowState: task?.workflow_state ?? "unknown",
      priority: task?.priority ?? "none",
      external: {
        ref: task?.external_ref ?? null,
        url: task?.external_url ?? "",
        sourceId: task?.external_source_id ?? null,
      },
      stage: stage ? { id: stage.id, name: stage.name, kind: stage.kind } : null,
      stageRunId: event.stageRunId,
    },
    data,
    summary,
  };
  return redactOutboundWebhookEnvelope(envelope, secrets);
}

export function redactOutboundWebhookEnvelope(envelope: OutboundWebhookEnvelopeV1, secrets: readonly string[]): OutboundWebhookEnvelopeV1 {
  return redactEventPayload(envelope, secrets, {
    deliveryId: true, eventId: true, eventType: true, occurredAt: true, subscription: { id: true },
    task: { id: true, projectId: true, status: true, workflowState: true, priority: true, stage: { id: true, kind: true }, stageRunId: true, external: { sourceId: true } },
    data: TASK_EVENT_PROTOCOL[envelope.eventType] ?? {},
  });
}

function clipSingleLine(value: string, secrets: readonly string[]): string {
  const safe = redactSensitiveText(value, secrets).replace(/\s+/g, " ").trim();
  return safe.length <= MAX_SUMMARY_LENGTH ? safe : `${safe.slice(0, MAX_SUMMARY_LENGTH - 1)}…`;
}

function clipField(value: unknown, secrets: readonly string[]): string | null {
  if (typeof value !== "string") return null;
  const trimmed = clipSingleLine(value, secrets);
  return trimmed || null;
}

function buildBoundedEventData(
  eventType: OutboundWebhookEventType,
  payload: Record<string, unknown>,
  secrets: readonly string[],
): Record<string, unknown> {
  switch (eventType) {
    case "inbox.entered":
      return {
        reason: typeof payload.reason === "string" ? payload.reason : "unknown",
        previousReason: typeof payload.previousReason === "string" ? payload.previousReason : null,
        stageName: clipField(payload.stageName, secrets),
        stageKind: typeof payload.stageKind === "string" ? payload.stageKind : null,
        ...(typeof payload.detail === "string" ? { detail: clipSingleLine(payload.detail, secrets) } : {}),
      };
    case "stage.rejected":
      return {
        stageName: clipField(payload.stageName, secrets),
        targetStageId: typeof payload.targetStageId === "string" ? payload.targetStageId : null,
        targetStageName: clipField(payload.targetStageName, secrets),
        reason: clipField(payload.reason, secrets),
      };
    case "stage.timeout_escalated":
      return {
        stageName: clipField(payload.stageName, secrets),
        timeoutSeconds: typeof payload.timeoutSeconds === "number" ? payload.timeoutSeconds : null,
        escalationCount: typeof payload.escalationCount === "number" ? payload.escalationCount : null,
        mode: typeof payload.mode === "string" ? payload.mode : null,
      };
    case "workflow.completed":
      return {};
    case "task.closed":
      return {
        closeReason: clipField(payload.closeReason, secrets),
      };
    case "stage.delivered":
      return {
        stageName: clipField(payload.stageName, secrets),
        summary: clipField(payload.summary, secrets),
      };
    case "stage.entered":
      return {
        stageName: clipField(payload.stageName, secrets),
        attempt: typeof payload.attempt === "number" ? payload.attempt : null,
        kind: typeof payload.kind === "string" ? payload.kind : null,
      };
  }
}

function buildEventSummary(
  eventType: OutboundWebhookEventType,
  taskTitle: string,
  stageName: string | null,
  data: Record<string, unknown>,
): string {
  const stagePart = stageName ? ` (${stageName})` : "";
  switch (eventType) {
    case "inbox.entered":
      return `[${String(data.reason ?? "inbox")}] ${taskTitle}${stagePart}`;
    case "stage.rejected":
      return `Stage sent back: ${taskTitle}${stagePart}`;
    case "stage.timeout_escalated":
      return `Stage timed out: ${taskTitle}${stagePart}`;
    case "workflow.completed":
      return `Workflow completed: ${taskTitle}`;
    case "task.closed":
      return `Task closed: ${taskTitle}`;
    case "stage.delivered":
      return `Stage delivered: ${taskTitle}${stagePart}`;
    case "stage.entered":
      return `Stage entered: ${taskTitle}${stagePart}`;
  }
}
