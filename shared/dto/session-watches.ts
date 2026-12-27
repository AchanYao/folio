import type { InboxItemDto } from "./inbox.js";

export const SESSION_WATCH_TOKEN_PREFIX = "folio_watch_";

export const SESSION_WATCH_TOOLS = [
  "subscribe_task",
  "list_task_subscriptions",
  "unsubscribe_task",
] as const;

export type SessionWatchToolName = (typeof SESSION_WATCH_TOOLS)[number];

export const SESSION_WATCH_STATUSES = [
  "active",
  "canceled",
  "completed",
  "closed",
  "revoked",
  "archived",
  "missing",
  "ineligible",
  "endpoint_changed",
] as const;

export type SessionWatchStatus = (typeof SESSION_WATCH_STATUSES)[number];

export const SESSION_WATCH_PENDING_STATES = [
  "idle",
  "queued",
  "sending",
  "unconfirmed",
  "retry",
] as const;

export type SessionWatchPendingState = (typeof SESSION_WATCH_PENDING_STATES)[number];

export const SESSION_WATCH_PENDING_KINDS = ["attention", "completed", "closed"] as const;

export type SessionWatchPendingKind = (typeof SESSION_WATCH_PENDING_KINDS)[number];

export type SessionWatchAttentionSnapshotDto = {
  reason: InboxItemDto["reason"];
  summary: string;
  stageId: string | null;
  stageName: string | null;
  runId: string | null;
};

export type SessionWatchTaskProgressDto = {
  taskId: string;
  title: string;
  projectId: string;
  projectName: string;
  status: string;
  workflowState: string;
  stageId: string | null;
  stageName: string | null;
  stageKind: string | null;
  currentRunId: string | null;
  outcome: "completed" | "closed" | null;
  needsAttention: boolean;
  attention: SessionWatchAttentionSnapshotDto | null;
  summary: string;
  taskUrl: string;
  updatedAt: string;
};

export type SessionWatchGrantDto = {
  id: string;
  tokenPrefix: string;
  connectionId: string;
  endpointGeneration: number;
  serverId: string;
  paseoAgentId: string;
  parentTokenId: string | null;
  requireParentToken: boolean;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
};

export type SessionWatchSubscriptionDto = {
  id: string;
  taskId: string;
  status: SessionWatchStatus;
  watchGeneration: number;
  cursorSeq: number;
  createdAt: string;
  updatedAt: string;
  progress: SessionWatchTaskProgressDto;
};

export type SubscribeTaskResultDto = {
  subscribed: boolean;
  created: boolean;
  alreadySubscribed: boolean;
  alreadyTerminal: boolean;
  outcome: "completed" | "closed" | null;
  watch: SessionWatchSubscriptionDto | null;
  progress: SessionWatchTaskProgressDto;
};

export type UnsubscribeTaskResultDto = {
  unsubscribed: true;
  wasActive: boolean;
  taskId: string;
};

export type ListTaskSubscriptionsResultDto = {
  subscriptions: SessionWatchSubscriptionDto[];
};
