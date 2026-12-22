export const OUTBOUND_WEBHOOK_CORE_EVENT_TYPES = [
  "inbox.entered",
  "stage.rejected",
  "stage.timeout_escalated",
  "workflow.completed",
] as const;

export const OUTBOUND_WEBHOOK_OPTIONAL_EVENT_TYPES = [
  "task.closed",
  "stage.delivered",
  "stage.entered",
] as const;

export const OUTBOUND_WEBHOOK_EVENT_TYPES = [
  ...OUTBOUND_WEBHOOK_CORE_EVENT_TYPES,
  ...OUTBOUND_WEBHOOK_OPTIONAL_EVENT_TYPES,
] as const;

export type OutboundWebhookEventType = (typeof OUTBOUND_WEBHOOK_EVENT_TYPES)[number];
export const OUTBOUND_WEBHOOK_TEST_EVENT_TYPE = "webhook.test" as const;
export type OutboundWebhookPayloadEventType = OutboundWebhookEventType | typeof OUTBOUND_WEBHOOK_TEST_EVENT_TYPE;

export const OUTBOUND_WEBHOOK_DELIVERY_STATUSES = [
  "pending",
  "in_flight",
  "retrying",
  "delivered",
  "failed",
  "canceled",
] as const;

export type OutboundWebhookDeliveryStatus = (typeof OUTBOUND_WEBHOOK_DELIVERY_STATUSES)[number];

export const OUTBOUND_WEBHOOK_MAX_COUNT = 20;
export const OUTBOUND_WEBHOOK_ACTIVE_QUEUE_LIMIT = 200;
export const OUTBOUND_WEBHOOK_TERMINAL_RETENTION = 50;

export type OutboundWebhookDeliverySummaryDto = {
  id: string;
  eventType: OutboundWebhookPayloadEventType;
  status: OutboundWebhookDeliveryStatus;
  attemptCount: number;
  maxAttempts: number;
  nextAttemptAt: string | null;
  lastAttemptAt: string | null;
  responseStatus: number | null;
  durationMs: number | null;
  errorSummary: string | null;
  createdAt: string;
  updatedAt: string;
};

export type OutboundWebhookDeliveryDto = OutboundWebhookDeliverySummaryDto & {
  webhookId: string;
  eventSeq: number | null;
  eventId: string | null;
  taskId: string | null;
};

export type OutboundWebhookDto = {
  id: string;
  name: string;
  urlOrigin: string;
  hasUrlPathOrQuery: boolean;
  eventTypes: OutboundWebhookEventType[];
  projectId: string | null;
  projectDeleted: boolean;
  hasSigningSecret: boolean;
  version: number;
  droppedCount: number;
  createdAt: string;
  updatedAt: string;
  lastDelivery: OutboundWebhookDeliverySummaryDto | null;
};

export type OutboundWebhookListResponseDto = {
  webhooks: OutboundWebhookDto[];
  demoBlocked: boolean;
  allowedOriginsCount: number;
};

export type OutboundWebhookSaveResponseDto = {
  webhook: OutboundWebhookDto;
  signingSecret?: string;
};

export type OutboundWebhookTestResponseDto = {
  delivery: OutboundWebhookDeliveryDto;
};

export type OutboundWebhookDeliveriesResponseDto = {
  deliveries: OutboundWebhookDeliveryDto[];
};

export type OutboundWebhookEnvelopeV1 = {
  schemaVersion: 1;
  deliveryId: string;
  eventId: string | null;
  eventSeq: number | null;
  eventType: OutboundWebhookPayloadEventType;
  occurredAt: string;
  subscription: {
    id: string;
    name: string;
  };
  task: {
    id: string;
    title: string;
    projectId: string;
    projectName: string;
    status: string;
    workflowState: string;
    priority: string;
    external: {
      ref: string | null;
      url: string;
      sourceId: string | null;
    };
    stage: {
      id: string;
      name: string;
      kind: string;
    } | null;
    stageRunId: string | null;
  } | null;
  data: Record<string, unknown>;
  summary: string;
};
