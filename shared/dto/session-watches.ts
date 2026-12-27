import type { InboxItemDto } from "./inbox.js";

export const SESSION_WATCH_TOOLS = [
  "subscribe_task",
  "list_task_subscriptions",
  "unsubscribe_task",
] as const;

export type SessionWatchToolName = (typeof SESSION_WATCH_TOOLS)[number];

export const SESSION_WATCH_SOURCE_KINDS = ["manual", "creation"] as const;
export type SessionWatchSourceKind = (typeof SESSION_WATCH_SOURCE_KINDS)[number];

export const SESSION_WATCH_ORIGIN_KINDS = ["manual", "creation", "migration"] as const;
export type SessionWatchOriginKind = (typeof SESSION_WATCH_ORIGIN_KINDS)[number];

export const SESSION_WATCH_STATUSES = [
  "active",
  "terminal_pending",
  "canceled",
  "revoked",
  "expired",
  "archived",
  "missing",
  "ineligible",
  "endpoint_changed",
  "completed",
  "closed",
] as const;

export type SessionWatchStatus = (typeof SESSION_WATCH_STATUSES)[number];

export const SESSION_WATCH_DELIVERY_STATES = [
  "queued",
  "sending",
  "confirmed",
  "unconfirmed",
  "abandoned",
] as const;

export type SessionWatchDeliveryState = (typeof SESSION_WATCH_DELIVERY_STATES)[number];

export const SESSION_WATCH_PENDING_KINDS = ["attention", "completed", "closed"] as const;
export type SessionWatchPendingKind = (typeof SESSION_WATCH_PENDING_KINDS)[number];

export const SESSION_WATCH_MIGRATION_STATUSES = [
  "watching",
  "pending_delivery",
  "woken",
  "expired",
  "skipped_archived",
  "skipped_missing",
  "skipped_ineligible",
  "skipped_deleted",
] as const;

export type SessionWatchMigrationStatus = (typeof SESSION_WATCH_MIGRATION_STATUSES)[number];

export const SESSION_WATCH_HANDOFF_RESULTS = ["accepted", "ignored", "pending"] as const;
export type SessionWatchHandoffResult = (typeof SESSION_WATCH_HANDOFF_RESULTS)[number];

export const SESSION_WATCH_START_PHASES = [
  "not_started",
  "pending_start",
  "starting",
  "started",
  "start_failed_kept",
  "aborted_deleted",
] as const;

export type SessionWatchStartPhase = (typeof SESSION_WATCH_START_PHASES)[number];

export type SessionWatchTargetInput = {
  paseoAgentId?: string;
  serverId?: string;
  connectionId?: string;
};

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

export type SessionWatchSubscriptionDto = {
  id: string;
  taskId: string;
  status: SessionWatchStatus;
  sourceKind: SessionWatchSourceKind;
  originKind: SessionWatchOriginKind;
  connectionId: string;
  endpointGeneration: number;
  serverId: string;
  paseoAgentId: string;
  watchGeneration: number;
  cursorSeq: number;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  progress: SessionWatchTaskProgressDto;
};

export type SubscribeTaskResultDto = {
  subscribed: boolean;
  created: boolean;
  alreadySubscribed: boolean;
  alreadyTerminal: boolean;
  terminalPending?: boolean;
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

export type CreationWatchIntentDto = {
  handoffId: string;
  siteId: string;
  serverId: string;
  paseoAgentId: string;
  connectionId?: string;
  wakeEnabled: boolean;
  expiresAt?: string;
};

export type SessionWatchHandoffReceiptDto = {
  handoffId: string;
  result: SessionWatchHandoffResult;
  reason: string | null;
  recordKey?: string;
  tokenInvalidationGen: number;
  taskId?: string | null;
  startPhase?: SessionWatchStartPhase | null;
  alreadyMigrated?: boolean;
};

export type SessionWatchPendingAttentionV1 = {
  key: string;
  episode: number;
  kind: string;
};

export type SessionWatchMigrationRecordV1 = {
  version: 1;
  siteId: string;
  serverId: string;
  connectionId?: string;
  paseoAgentId: string;
  taskId: string;
  legacyHostId: string;
  legacyOrigin: {
    siteOrigin: string;
    siteUrl: string;
  };
  legacyCreatedAt: string;
  status: SessionWatchMigrationStatus;
  expiresAt: string;
  terminalKind: string | null;
  activeAttentionKey: string | null;
  lastNotifiedAttentionKey: string | null;
  attentionEpisode: number;
  pendingAttention: SessionWatchPendingAttentionV1 | null;
};

export type SessionWatchCutoverItemInput = {
  taskId: string;
  paseoAgentId: string;
  legacyCreatedAt: string;
  expiresAt: string;
  legacyStatus: SessionWatchMigrationStatus;
  recordKey: string;
  coreDigest: string;
};

export type SessionWatchCutoverItemDto = {
  taskId: string;
  paseoAgentId: string;
  recordKey: string;
  coreDigest: string;
  cutoverSeq: number;
  legacyStatus: SessionWatchMigrationStatus;
  expiresAt: string;
};

export type SessionWatchCutoverDto = {
  cutoverId: string;
  tokenId: string;
  siteId: string;
  connectionId: string;
  endpointGeneration: number;
  serverId: string;
  businessBaseUrl: string;
  tokenInvalidationGen: number;
  supersedesCutoverId: string | null;
  status: "active" | "superseded" | "revoked";
  items: SessionWatchCutoverItemDto[];
  createdAt: string;
  revokedAt: string | null;
};
