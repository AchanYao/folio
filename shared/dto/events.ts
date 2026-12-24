import type { ExternalEventStatus } from "../vocab.js";
import type { EventRunSummary } from "../event-run-summary.js";

export type RoutingRule = {
  match?: {
    eventTypes?: string[];
    labelsAny?: string[];
    authors?: string[];
    titleContains?: string;
    priorities?: string[];
    payloadEquals?: Record<string, string | number | boolean>;
  };
  action?: "create_or_update" | "comment_only" | "ignore";
  projectId?: string;
  templateId?: string;
  autoStart?: boolean;
};

export type EventSourceDto = {
  id: string;
  name: string;
  sourceType: string;
  enabled: boolean;
  hasWebhookSecret: boolean;
  defaultProjectId: string | null;
  defaultTemplateId: string | null;
  autoStart: boolean;
  routingRules: RoutingRule[];
  createdAt: string;
  updatedAt: string;
};

export type ExternalEventDto = {
  id: string;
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
  taskId: string | null;
  status: ExternalEventStatus;
  startStatus: "not_requested" | "pending" | "skipped_no_template" | "launching" | "started" | "queued" | "failed" | null;
  error: string | null;
  runSummary: EventRunSummary | null;
  createdAt: string;
};
