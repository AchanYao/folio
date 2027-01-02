import type { ExplainedError, FolioLanguage } from "./common.js";
import type { ExecutionDriverCapabilities, ExecutionDriverType, WebhookDriverConfigViewDto } from "./execution-driver.js";
import type { NormalizedPendingPermission } from "../permission-proxy.js";

export type HostControlFeaturesDto = {
  unarchiveAgent: boolean;
  uploadedImageAttachments: boolean;
  agentConfigApply: boolean;
  providerSwitching: boolean;
  nonAgentMessageQueue: boolean;
  timelineRewindOperations: boolean;
  providerSubagents: boolean;
  workspaceArchiveWarnings: boolean;
  workspaceArchiveUndo: boolean;
  workspaceRecovery: boolean;
  agentForkContext: boolean;
  dictation: boolean;
  dictationReason?: string | null;
  realtimeVoice: boolean;
  realtimeVoiceReason?: string | null;
  workspaceTerminals: boolean;
};

export type ModelCandidate = {
  provider: string;
  modeId?: string | null;
  thinkingOptionId?: string | null;
  fast?: boolean;
};

/** Dispatch candidates may pin the host that owns the model. */
export type DispatchModelCandidate = ModelCandidate & {
  connectionId?: string | null;
};

/** Whitelisted Paseo profile summary; never carries prompts, options, or provider secrets. */
export type PaseoAgentProfileSummary = {
  id: string;
  name: string;
  provider: string;
  model: string | null;
  modeId: string | null;
  thinkingOptionId: string | null;
};

export type ModelSwitchMode = "in_place" | "respawn" | "continue";

export type ModelSwitchEvent = {
  fromProvider: string;
  toProvider: string;
  reason: string;
  switchedAt: string;
  mode: ModelSwitchMode;
  source?: "stage_candidate" | "mapping" | "global_fallback";
  ruleId?: string | null;
  ruleName?: string | null;
  fromModeId?: string | null;
  fromThinkingOptionId?: string | null;
  toModeId?: string | null;
  toThinkingOptionId?: string | null;
  toFast?: boolean;
};

export function normalizeStageModels(input: {
  provider?: string | null;
  modeId?: string | null;
  thinkingOptionId?: string | null;
  modelCandidates?: ModelCandidate[] | null;
}): { provider: string | null; modeId: string | null; thinkingOptionId: string | null; modelCandidates: ModelCandidate[] } {
  const explicit = (input.modelCandidates ?? []).filter((item) => item.provider.trim().length > 0).map((item) => ({
    provider: item.provider.trim(),
    modeId: item.modeId ?? null,
    thinkingOptionId: item.thinkingOptionId ?? null,
    ...(typeof item.fast === "boolean" ? { fast: item.fast } : {}),
  }));
  if (explicit.length > 0) {
    const first = explicit[0];
    if (!first) return { provider: null, modeId: null, thinkingOptionId: null, modelCandidates: [] };
    return {
      provider: first.provider,
      modeId: first.modeId ?? null,
      thinkingOptionId: first.thinkingOptionId ?? null,
      modelCandidates: explicit,
    };
  }
  const provider = input.provider?.trim() ?? "";
  if (!provider) return { provider: null, modeId: null, thinkingOptionId: null, modelCandidates: [] };
  const single: ModelCandidate = {
    provider,
    modeId: input.modeId ?? null,
    thinkingOptionId: input.thinkingOptionId ?? null,
  };
  return { provider: single.provider, modeId: single.modeId ?? null, thinkingOptionId: single.thinkingOptionId ?? null, modelCandidates: [single] };
}

export const AGENT_LIFECYCLES = [
  "initializing",
  "idle",
  "running",
  "error",
  "closed",
] as const;

type AgentLifecycle = (typeof AGENT_LIFECYCLES)[number];

type AttentionReason = "finished" | "error" | "permission";

export type AgentUsageDto = {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  totalCostUsd: number | null;
  contextWindowUsedTokens: number | null;
  contextWindowMaxTokens: number | null;
};

export type AgentCapabilitiesDto = {
  supportsRewindConversation?: boolean;
  supportsRewindFiles?: boolean;
  supportsRewindBoth?: boolean;
  supportsDynamicModes?: boolean;
};

export type NormalizedAgent = {
  id: string;
  title: string | null;
  provider: string;
  model: string | null;
  cwd: string;
  modeId?: string | null;
  thinkingOptionId?: string | null;
  capabilities?: AgentCapabilitiesDto;
  status: AgentLifecycle | "unknown";
  activeTurn: { turnId: string; startedAt: string | null } | null;
  pendingPermissions: NormalizedPendingPermission[];
  attentionReason: AttentionReason | null;
  requiresAttention: boolean;
  lastError: string | null;
  archivedAt: string | null;
  updatedAt: string;
  background: boolean;
  /** Number of awaited subagents or background work items keeping this session active while idle/closed. */
  waitingOn?: number;
  /** Last admitted user-message timestamp; omitted when the host snapshot did not carry it. */
  lastUserMessageAt?: string | null;
  /** A queued next turn is waiting; omitted when the host snapshot did not carry it. */
  nextTurnPending?: boolean;
  workspaceId: string | null;
  /** Omitted by legacy snapshots. Do not retain the provider's persistence handle. */
  resumable?: boolean;
  labels?: Record<string, string>;
  parentAgentId?: string | null;
  parentServerId?: string | null;
  branch?: string | null;
  isWorktree?: boolean;
  /** Server-internal checkout root metadata; never exposed to read-only share pages. */
  mainRepoRoot?: string | null;
  lastUsage?: AgentUsageDto | null;
  /** Cumulative-counter range. A change means the host reset usage on a new provider session. */
  usageScopeKey?: string | null;
};

export type RunStatus = "idle" | "error" | "permission" | "timeout";

export type DispatchState =
  | "reserved"
  | "running"
  | "turn_finished"
  | "permission"
  | "error"
  | "timeout"
  | "send_failed"
  | "unknown"
  | "rejected_busy"
  | "rejected_permission"
  | "rejected_closed"
  | "rejected_unsafe";

export type AssociationDto = {
  id: string;
  taskId: string;
  connectionId: string;
  agentId: string;
  agentTitle: string;
  createdAt: string;
};

export type DispatchDto = {
  id: string;
  taskId: string;
  connectionId: string;
  agentId: string;
  agentTitle: string;
  idempotencyKey: string;
  state: DispatchState;
  paseoStatus: RunStatus | null;
  lastMessage: string | null;
  error: string | null;
  allowInterrupt: boolean;
  createdAt: string;
  updatedAt: string;
};

export type CurrentWorkspaceDto = {
  url: string;
  workspaceId: string;
  connectionId: string;
  connectionName: string;
  stageRunId: string;
};

export type HistoricalAgentDto = {
  url: string;
  agentId: string;
  stageId: string;
  stageName: string;
  stageRunId: string;
  connectionId: string;
  connectionName: string;
};

export type AgentLinkedTaskDto = {
  taskId: string;
  taskTitle: string;
  kind: "stage" | "association";
  stageId?: string;
  stageName?: string;
  runId?: string;
};

export type AgentActivityEntryDto = {
  role: "user" | "assistant";
  text: string;
  at: string | null;
};

export type AgentActivityPreviewDto = {
  connectionId: string;
  agentId: string;
  freshness: "live" | "stale";
  entries: AgentActivityEntryDto[];
  truncated: boolean;
  observedAt: string | null;
};

export type AgentViewDto = NormalizedAgent & {
  snapshot: "none" | "live" | "stale";
  execution: string;
  label: string;
  parentAgentId?: string | null;
  parentServerId?: string | null;
  contextUsedTokens?: number | null;
  contextMaxTokens?: number | null;
  pendingPermissionCount?: number;
  branch?: string | null;
  isWorktree?: boolean;
  /** Safe Paseo session link when the host id and web base are known; null otherwise. */
  paseoUrl?: string | null;
  activeStageBinding?: {
    taskId: string;
    taskTitle: string;
    stageId: string;
    stageName: string;
    runId: string;
  } | null;
  linkedTask?: AgentLinkedTaskDto | null;
};

/** Redacted provider metadata from the last successful model fetch. */
export type ModelCatalogProvider = {
  id: string;
  label: string;
  enabled: boolean;
  status: string;
  error?: string | null;
  message?: string | null;
  modes: Array<{ id: string; label: string; isUnattended?: boolean }>;
  models: Array<{ id: string; label: string; thinkingOptions?: Array<{ id: string; label: string }>; isDefault?: boolean }>;
};

/** Saved model list for one connection. Not host liveness, and not projects or workspaces. */
export type ModelCatalogSnapshot = {
  providers: ModelCatalogProvider[];
  profiles?: PaseoAgentProfileSummary[];
  fetchedAt: string;
};

export type ConnectionFleetSummaryDto = {
  total: number;
  active: number;
  running: number;
  attention: number;
  hasCriticalAttention: boolean;
  treeCount: number;
};

export type ConnectionDto = {
  id: string;
  name: string;
  url: string;
  transport: "direct" | "relay" | "webhook";
  driverType?: ExecutionDriverType;
  capabilities?: ExecutionDriverCapabilities;
  webhookConfig?: WebhookDriverConfigViewDto;
  place: string;
  hasPassword: boolean;
  hasRelayKey: boolean;
  watchEnabled: boolean;
  injectFolioMcp: boolean;
  allowHumanPermissionProxy?: boolean;
  systemPrompt: string;
  defaultChatCwd?: string;
  connection: "idle" | "connecting" | "connected" | "disconnected" | "disposed" | "error";
  subscription: "none" | "healthy" | "restoring" | "error";
  freshness: "none" | "live" | "stale";
  observedAt: string | null;
  retrying: boolean;
  nextRetryAt: string | null;
  retryAttempt: number;
  lastError: ExplainedError | null;
  placeText?: Record<FolioLanguage, string>;
  overviewText?: Record<FolioLanguage, string>;
  compatWarning: string | null;
  agents: AgentViewDto[];
  fleetSummary?: ConnectionFleetSummaryDto;
  hostFeatures?: HostControlFeaturesDto;
  modelCatalog: ModelCatalogSnapshot | null;
};
