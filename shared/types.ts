export const TASK_STATUSES = [
  "backlog",
  "in_progress",
  "blocked",
  "awaiting_review",
  "done",
  "closed",
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_PRIORITIES = ["urgent", "high", "medium", "low", "none"] as const;

export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export function isTaskPriority(value: string): value is TaskPriority {
  return (TASK_PRIORITIES as readonly string[]).includes(value);
}

/** Higher rank is more important. Ties fall through to updatedAt, then id. */
const TASK_PRIORITY_RANK: Record<TaskPriority, number> = {
  urgent: 4,
  high: 3,
  medium: 2,
  low: 1,
  none: 0,
};

export function compareTaskPriority(
  a: { priority: TaskPriority; updatedAt: string; id: string },
  b: { priority: TaskPriority; updatedAt: string; id: string },
): number {
  const byRank = TASK_PRIORITY_RANK[b.priority] - TASK_PRIORITY_RANK[a.priority];
  if (byRank !== 0) return byRank;
  if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

const FOLIO_LANGUAGES = ["zh-CN", "en"] as const; // eslint-disable-line @typescript-eslint/no-unused-vars -- type-only union source

export type FolioLanguage = (typeof FOLIO_LANGUAGES)[number];

/** Request header carrying the human UI language to Folio's human API. */
export const FOLIO_LANGUAGE_HEADER = "x-folio-language";

export const MAX_JSON_BYTES = 1024 * 1024;

export type LocalizedTextDto = { message: string; hint?: string };

export type ErrorTranslationsDto = { "zh-CN": LocalizedTextDto; en: LocalizedTextDto };

const WORKFLOW_STATES = [
  "idle", "waiting_dependencies", "waiting_slot", "waiting_timer", "running", "waiting_human",
  "awaiting_delivery", "blocked", "completed", "closed", "failed",
] as const;

export type WorkflowState = (typeof WORKFLOW_STATES)[number];

export function isWorkflowState(value: string): value is WorkflowState {
  return (WORKFLOW_STATES as readonly string[]).includes(value);
}

export type StageKind = "agent" | "human_only" | "delay";
const SCHEDULING_POLICIES = ["continue_current", "earlier_first"] as const; // eslint-disable-line @typescript-eslint/no-unused-vars -- type-only union source
export type SchedulingPolicy = (typeof SCHEDULING_POLICIES)[number];

export function isSchedulingPolicy(value: unknown): value is SchedulingPolicy {
  return value === "continue_current" || value === "earlier_first";
}

export type TimeoutEscalationMode = "inbox" | "inbox_and_notify";
export const STAGE_TIMEOUT_MIN_SECONDS = 60;
export const STAGE_TIMEOUT_MAX_SECONDS = 30 * 86_400;

export type TaskStageStatus = "pending" | "active" | "delivered" | "rejected" | "skipped";

export type StageRunStatus =
  | "starting"
  | "running"
  | "waiting_human"
  | "waiting_timer"
  | "awaiting_delivery"
  | "delivered"
  | "rejected"
  | "error"
  | "canceled";

export type LinkRelation = "relates_to" | "blocks" | "parent_of";

export type ModelCandidate = {
  provider: string;
  modeId?: string | null;
  thinkingOptionId?: string | null;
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

export function isTaskStatus(value: string): value is TaskStatus {
  return (TASK_STATUSES as readonly string[]).includes(value);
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

export type StageRunUsageDto = AgentUsageDto & { observedAt: string | null };

export type TaskCostSummaryDto = Pick<AgentUsageDto, "inputTokens" | "cachedInputTokens" | "outputTokens" | "totalCostUsd"> & {
  usageCoverage: { totalAgentRuns: number; reportedTokenRuns: number; reportedCostRuns: number };
  contextWindow: { usedTokens: number; maxTokens: number | null; ratio: number | null; runId: string; stageName: string; observedAt: string | null } | null;
  duration: { activeRunMs: number; wallClockMs: number | null };
  rejects: { totalRejects: number; currentAutoRejectCount: number; softLimit: number; hardLimit: number };
};

export type NormalizedAgent = {
  id: string;
  title: string | null;
  provider: string;
  model: string | null;
  cwd: string;
  modeId?: string | null;
  thinkingOptionId?: string | null;
  status: AgentLifecycle | "unknown";
  activeTurn: { turnId: string; startedAt: string | null } | null;
  pendingPermissions: Array<{
    id: string;
    name: string;
    kind: string;
    title: string | null;
    description: string | null;
  }>;
  attentionReason: AttentionReason | null;
  requiresAttention: boolean;
  lastError: string | null;
  archivedAt: string | null;
  updatedAt: string;
  background: boolean;
  workspaceId: string | null;
  /** Omitted by legacy snapshots. Do not retain the provider's persistence handle. */
  resumable?: boolean;
  labels?: Record<string, string>;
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

export type TaskDto = {
  id: string;
  projectId: string;
  projectName: string;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  ownerType: "human" | "agent";
  ownerName: string;
  ownerAgentKey: string | null;
  reviewerName: string;
  nextAction: string;
  acceptanceCriteria: string;
  createdAt: string;
  updatedAt: string;
  templateId: string | null;
  archiveAgentOnStageDeliver: boolean;
  archiveWorkspaceOnWorkflowComplete: boolean;
  reuseStageAgent: boolean;
  currentStageId: string | null;
  currentRunId: string | null;
  /** Current run is `starting` and its spawn was left unreconciled. Board and list use this instead of a plain running chip. */
  currentRunUnreconciled?: boolean;
  /** Human task list only. Absent on task detail and agent APIs. */
  currentAgent?: TaskCurrentAgentDto | null;
  workflowState: WorkflowState;
  completedAt: string | null;
  closedAt: string | null;
  closedBy: string | null;
  closeReason: string | null;
  externalRef: string | null;
  externalUrl: string;
  externalSourceId: string | null;
  maxRejects: number;
  rejectLimitPrompt: string;
  autoRejectCount: number;
  autoRejectSourceStageId: string | null;
  worktreeEnabled: boolean | null;
  worktreeBase: string | null;
  currentStageName?: string | null;
  currentStageKind?: StageKind | null;
  currentStagePosition?: number | null;
  stageCount?: number;
  linkCount?: number;
  waitingOn?: Array<{ taskId: string; title: string; unlockStageName: string | null }>;
};

export type TaskCurrentAgentState =
  | "running"
  | "awaiting_delivery"
  | "permission"
  | "disconnected"
  | "unknown";

export type TaskCurrentAgentDto = {
  state: TaskCurrentAgentState;
  hostName: string;
  label: string;
  connectionId: string;
  stageRunId: string;
  url: string | null;
};

export type CloseRemoteNotice = {
  hadActiveAgent: boolean;
  agentId: string | null;
  hostName: string | null;
  remoteStopped: false;
  /** Policy for an open task; whether the close requested an archive check for a closed task. Not a Paseo receipt. */
  workspaceArchiveOnClose: boolean;
};

export type BlockedDependent = {
  taskId: string;
  title: string;
  status: TaskStatus;
  workflowState: WorkflowState;
  unlockStageName: string | null;
};

export type CloseTaskResult = {
  task: TaskDto;
  canceledRunIds: string[];
  remoteNotice: CloseRemoteNotice;
  blockedDependents: BlockedDependent[];
};

export type AcceptanceAction =
  | { kind: "accept_task"; stageId: string | null; expectedRunId: string | null }
  | { kind: "approve_final_stage"; stageId: string; expectedRunId: string };

export const EVIDENCE_KINDS = ["diff", "check", "review", "note"] as const;
export const EVIDENCE_STATUSES = ["pass", "fail", "warn", "skipped", "info"] as const;
export const COVERAGE_STATUSES = ["met", "partial", "unmet", "na"] as const;

export type EvidenceCriteriaRefDto = {
  /** Key and index at submission time, preserved even when the criteria change. */
  itemKey: string;
  index: number;
  currentItemKey: string | null;
  status: (typeof COVERAGE_STATUSES)[number];
  note: string;
};

export type AcceptanceChecklistItemDto = {
  itemKey: string;
  index: number;
  text: string;
  checked: boolean;
  checkedBy: string | null;
  checkedAt: string | null;
  latestEvidenceStatus: EvidenceCriteriaRefDto["status"] | null;
};

export type TaskEvidenceDto = {
  id: string;
  taskId: string;
  taskStageId: string | null;
  stageName: string | null;
  stageRunId: string | null;
  runAttempt: number | null;
  kind: (typeof EVIDENCE_KINDS)[number];
  title: string;
  status: (typeof EVIDENCE_STATUSES)[number];
  summary: string;
  command: string | null;
  commitSha: string | null;
  filesChanged: string[];
  criteriaRefs: EvidenceCriteriaRefDto[];
  artifactIds: string[];
  attachmentIds: string[];
  actorType: "human" | "agent" | "system";
  actorName: string;
  createdAt: string;
  currentCycle: boolean;
};

export type EvidencePackDto = {
  currentCycleSince: string | null;
  evidences: TaskEvidenceDto[];
  missingCategories: Exclude<TaskEvidenceDto["kind"], "note">[];
  hasFailedCheck: boolean;
  counts: { currentEvidences: number; historicalEvidences: number; deliveries: number; artifacts: number; attachments: number };
};

export type ArtifactDto = {
  id: string;
  taskId: string;
  label: string;
  href: string;
  createdBy: string;
  createdAt: string;
};

export type ActivityDto = {
  id: string;
  taskId: string;
  actorType: "human" | "agent" | "system";
  actorName: string;
  kind: string;
  body: string;
  createdAt: string;
};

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

export type ProjectDto = {
  id: string;
  name: string;
  isDefault: boolean;
  summary: string;
  defaultTemplateId: string | null;
  defaultConnectionId: string | null;
  defaultCwd: string;
  maxConcurrency: number;
  worktreeBase: string | null;
  worktreeEnabled: boolean;
  createdAt: string;
  updatedAt: string;
  counts: Record<TaskStatus, number>;
};

export type WorkflowStageDto = {
  id: string;
  templateId: string;
  position: number;
  name: string;
  kind: StageKind;
  promptTemplate: string;
  connectionId: string | null;
  cwd: string | null;
  provider: string | null;
  modeId: string | null;
  thinkingOptionId: string | null;
  modelCandidates: ModelCandidate[];
  isolateWorkspace: boolean;
  autoAdvance: boolean;
  delaySeconds: number | null;
  timeoutSeconds: number | null;
  timeoutEscalation: TimeoutEscalationMode | null;
  waitUntil: string | null;
  waitUntilTime: string | null;
  waitTimezone: string | null;
  defaultRejectPosition: number | null;
  allowAgentEditTask: boolean;
  allowAgentSpawnTasks: boolean;
  allowAgentEditFutureStages: boolean;
  /** Absent on older payloads. True only when this agent stage may submit a setup proposal. */
  allowAgentSubmitSetupProposal?: boolean;
  /** Null means this stage does not add its own cap. */
  maxConcurrency: number | null;
  /** Null means the stage does not share a project concurrency lane. */
  concurrencyKey: string | null;
  createdAt: string;
  updatedAt: string;
};

export type WorkflowTemplateDto = {
  id: string;
  name: string;
  description: string;
  catalogConnectionId: string | null;
  maxRejects: number;
  rejectLimitPrompt: string;
  archiveAgentOnStageDeliver: boolean;
  archiveWorkspaceOnWorkflowComplete: boolean;
  reuseStageAgent: boolean;
  createdAt: string;
  updatedAt: string;
  stages: WorkflowStageDto[];
};

export type TaskStageDto = {
  id: string;
  taskId: string;
  sourceStageId: string | null;
  position: number;
  name: string;
  kind: StageKind;
  promptTemplate: string;
  connectionId: string | null;
  cwd: string | null;
  provider: string | null;
  modeId: string | null;
  thinkingOptionId: string | null;
  modelCandidates: ModelCandidate[];
  isolateWorkspace: boolean;
  autoAdvance: boolean;
  delaySeconds: number | null;
  timeoutSeconds: number | null;
  timeoutEscalation: TimeoutEscalationMode | null;
  waitUntil: string | null;
  waitUntilTime: string | null;
  waitTimezone: string | null;
  defaultRejectPosition: number | null;
  allowAgentEditTask: boolean;
  allowAgentSpawnTasks: boolean;
  allowAgentEditFutureStages: boolean;
  /** Absent on older payloads. True only when this agent stage may submit a setup proposal. */
  allowAgentSubmitSetupProposal?: boolean;
  maxConcurrency: number | null;
  concurrencyKey: string | null;
  status: TaskStageStatus;
  createdAt: string;
  updatedAt: string;
};

const SETUP_PROPOSAL_STATUSES = ["pending_confirmation", "applying", "partial_failed", "applied", "superseded"] as const; // eslint-disable-line @typescript-eslint/no-unused-vars -- type-only union source
type SetupProposalStatus = (typeof SETUP_PROPOSAL_STATUSES)[number];
export type SetupProposalItemStatus = "pending" | "unselected" | "created" | "already_exists" | "failed";
export type SetupProposalBindingStatus =
  | "pending"
  | "bound"
  | "skipped_unselected_template"
  | "skipped_existing_project"
  | "failed"
  | "not_requested";

export type SetupProposalStageView = {
  position: number;
  name: string;
  kind: StageKind;
  promptTemplate: string;
  modelCandidates: ModelCandidate[];
};

export type SetupProposalItemResult = {
  status: SetupProposalItemStatus;
  templateId?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  binding?: {
    status: SetupProposalBindingStatus;
    templateId?: string | null;
    errorCode?: string | null;
    errorMessage?: string | null;
  } | null;
};

export type SetupProposalTemplateView = {
  key: string;
  name: string;
  description: string;
  rationale: string;
  catalogConnectionId: string | null;
  connectionName: string | null;
  connectionMissing: boolean;
  stages: SetupProposalStageView[];
  result: SetupProposalItemResult | null;
};

export type SetupProposalProjectView = {
  key: string;
  connectionId: string;
  connectionName: string | null;
  connectionMissing: boolean;
  name: string;
  defaultCwd: string;
  summary: string;
  rationale: string;
  templateKey: string | null;
  existingTemplateId: string | null;
  defaultTemplateName: string | null;
  existingProject: { id: string; name: string } | null;
  result: SetupProposalItemResult | null;
};

export type SetupProposalDto = {
  id: string;
  taskId: string;
  revision: number;
  status: SetupProposalStatus;
  summary: string;
  templates: SetupProposalTemplateView[];
  projects: SetupProposalProjectView[];
  submittedByName: string;
  appliedByName: string | null;
  appliedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

/** Why a task is in `waiting_slot` right now. Absent or null when it is not waiting. */
export type SlotWaitDto = {
  reason: "project_limit" | "stage_limit" | "concurrency_key" | "earlier_first";
  limit: number | null;
  concurrencyKey: string | null;
  activeCount: number;
};

export type PaseoSessionFailure = "archived" | "missing" | "not_resumable" | "invalid_workspace";

const STAGE_STOP_KINDS = ["permission", "execution_error", "runtime_collected", "turn_finished", "unrecorded"] as const; // eslint-disable-line @typescript-eslint/no-unused-vars -- type-only union source
type StageStopKind = (typeof STAGE_STOP_KINDS)[number];

/** Why the current agent stage stopped before delivery. Null when it is not in a stop state. */
export type StageStopReasonDto = {
  kind: StageStopKind;
  /** Recorded permission, error, or assistant text. Null when that text was not stored. */
  text: string | null;
  /** Assistant text shown beside an execution error. */
  message: string | null;
  /** An execution error whose process was later collected, or a collection stop. */
  collected: boolean;
};

export type StageRunDto = {
  id: string;
  taskId: string;
  taskStageId: string;
  attempt: number;
  kind: StageKind;
  status: StageRunStatus;
  connectionId: string | null;
  paseoAgentId: string | null;
  paseoAgentTitle: string | null;
  provider: string | null;
  candidateIndex: number;
  fallbackHistory: ModelSwitchEvent[];
  cwd: string | null;
  wakeAt: string | null;
  deliverySummary: string | null;
  deliveredBy: string | null;
  lastMessage: string | null;
  error: string | null;
  paseoSessionFailure?: PaseoSessionFailure;
  workspaceRestoreSuggested?: boolean;
  startedAt: string;
  finishedAt: string | null;
  updatedAt: string;
  spawnNonce: string | null;
  unreconciled: boolean;
  autoRejectParked: boolean;
  paseoUnreachableAt: string | null;
  paseoUnreachableReason: string | null;
  paseoWorkspaceId: string | null;
  usage: StageRunUsageDto | null;
  timeoutEscalatedAt: string | null;
  timeoutSnoozedUntil: string | null;
  timeoutEscalationCount: number;
  externalSession?: boolean;
};

export type MigrationStage = Pick<WorkflowStageDto, "id" | "position" | "name" | "kind">;

export type WorkflowPatchSummary = {
  updatedStages: { id: string; name: string; fields: string[] }[];
  insertedStages: { name: string; kind: StageKind }[];
  removedStages: { id: string; name: string }[];
  reordered: boolean;
  policies: Array<"maxRejects" | "rejectLimitPrompt" | "archiveAgentOnStageDeliver" | "archiveWorkspaceOnWorkflowComplete" | "reuseStageAgent">;
};

export const EMPTY_PATCH_SUMMARY: WorkflowPatchSummary = {
  updatedStages: [], insertedStages: [], removedStages: [], reordered: false, policies: [],
};

export type TaskTemplateMigrationPreview = {
  canMigrate: boolean;
  hasChanges: boolean;
  planToken: string | null;
  taskCategory: "unstarted" | "in_progress" | "completed";
  blockingReasons: { code: string; message: string; messageByLanguage?: Record<FolioLanguage, string> }[];
  skippedItems: { code: string; message: string; messageByLanguage?: Record<FolioLanguage, string> }[];
  patchSummary: WorkflowPatchSummary;
  stageDiff: {
    action: "unchanged" | "updated" | "added" | "removed" | "reordered" | "ambiguous";
    previous: (MigrationStage & { status: TaskStageStatus }) | null;
    next: MigrationStage | null;
    configurationChanged: boolean;
    otherConfigurationChanged: boolean;
    promptDiff: { before: string; after: string } | null;
    resultStatus: "delivered" | "pending" | "archived_history" | null;
  }[];
  nextStage: MigrationStage | null;
  policyDiff: {
    maxRejects: { before: number; after: number };
    rejectLimitPrompt: { before: string; after: string };
    archiveAgentOnStageDeliver: { before: boolean; after: boolean };
    archiveWorkspaceOnWorkflowComplete: { before: boolean; after: boolean };
    reuseStageAgent: { before: boolean; after: boolean };
    autoRejectCount: { before: number; after: number };
  };
  affectedUnlockLinks: {
    id: string;
    targetTaskId: string;
    targetTaskTitle: string;
    previousStageName: string;
    nextStageName: string | null;
    compatible: boolean;
  }[];
  warnings: string[];
  warningsByLanguage?: Record<FolioLanguage, string[]>;
};

export type TemplateTaskMigrationReason = {
  code: string;
  message: string;
  messageByLanguage?: Record<FolioLanguage, string>;
};

type TemplateTaskMigrationCounts = {
  candidates: number;
  migrated: number;
  partial: number;
  upToDate: number;
  skipped: number;
};

export type TemplateTaskMigrationResult = {
  taskId: string;
  title: string;
  outcome: "migrated" | "up_to_date" | "skipped";
  patchSummary: WorkflowPatchSummary;
  skippedItems: TemplateTaskMigrationReason[];
  reasons: TemplateTaskMigrationReason[];
};

/** Preview uses `migrated` for a task that will migrate, and includes `planToken`. */
export type TemplateTaskMigrationPlanItem = TemplateTaskMigrationResult & {
  planToken: string | null;
};

export type TemplateTaskMigrationPlan = {
  templateId: string;
  counts: TemplateTaskMigrationCounts;
  results: TemplateTaskMigrationPlanItem[];
};

export type TemplateTaskMigrationReport = {
  templateId: string;
  counts: TemplateTaskMigrationCounts;
  results: TemplateTaskMigrationResult[];
};

export type CurrentWorkspaceDto = {
  url: string;
  workspaceId: string;
  connectionId: string;
  connectionName: string;
  stageRunId: string;
};

export type CommentNotificationResult =
  | { status: "sent" }
  | { status: "unknown"; reason: "unconfirmed" }
  | { status: "failed"; reason: "rejected" }
  | { status: "skipped"; reason: "no_agent" | "endpoint_changed" | "archiving" | "offline" | "inspection_failed"
      | "agent_missing" | "archived" | "permissions" | "agent_closed" | "agent_unknown" | "agent_mismatch"
      | "task_closed" | "target_changed" };

type CommentNotificationTarget = { stageId: string; stageName: string; stagePosition: number };
export type CommentNotification = CommentNotificationTarget & (CommentNotificationResult | { status: "pending"; phase: "checking" | "sending" });

/** Half-open UTF-16 range in the stored Markdown, not in the rendered text. */
export type CommentMention = { stageId: string; label: string; start: number; end: number };

export type CommentDto = {
  id: string;
  taskId: string;
  stageRunId: string | null;
  actorType: "human" | "agent" | "system";
  actorName: string;
  body: string;
  createdAt: string;
  notifications?: CommentNotification[];
  mentions?: CommentMention[];
};

export type AttachmentDto = {
  id: string;
  taskId: string;
  stageRunId: string | null;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  storageBackend: "local" | "s3";
  uploadedByType: "human" | "agent";
  uploadedByName: string;
  createdAt: string;
};

type TaskLinkPeerDto = {
  id: string;
  title: string;
  projectId: string;
  projectName: string;
  status: TaskStatus;
  workflowState: WorkflowState;
  currentStageName: string | null;
};

export type TaskLinkDto = {
  id: string;
  sourceTaskId: string;
  targetTaskId: string;
  relation: LinkRelation;
  unlockStageId: string | null;
  unlockStageName: string | null;
  createdBy: string;
  createdAt: string;
  peer: TaskLinkPeerDto;
  satisfied?: boolean;
  sourceStages?: LinkStageDto[];
};

export type LinkStageDto = Pick<TaskStageDto, "id" | "name" | "position">;

export type TokenDto = {
  id: string;
  name: string;
  tokenPrefix: string;
  createdAt: string;
  revokedAt: string | null;
  scope: "admin";
  canApproveHumanStages: boolean;
};

export type RoutingRule = {
  match?: {
    eventTypes?: string[];
    labelsAny?: string[];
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
  status: "processed" | "deduplicated" | "ignored" | "error";
  startStatus: "not_requested" | "pending" | "skipped_no_template" | "launching" | "started" | "queued" | "failed" | null;
  error: string | null;
  createdAt: string;
};

export const SUGGESTED_DAEMON_URL = "ws://127.0.0.1:6767/ws";
export const SDK_PIN = "0.20.3";

export type ExplainedError = { code: string; message: string; hint: string; translations?: ErrorTranslationsDto };

export type AgentViewDto = NormalizedAgent & {
  snapshot: "none" | "live" | "stale";
  execution: string;
  label: string;
  activeStageBinding?: {
    taskId: string;
    taskTitle: string;
    stageId: string;
    stageName: string;
    runId: string;
  } | null;
};

/** Redacted provider metadata from the last successful model fetch. */
export type ModelCatalogProvider = {
  id: string;
  label: string;
  enabled: boolean;
  status: string;
  error?: string | null;
  message?: string | null;
  modes: Array<{ id: string; label: string }>;
  models: Array<{ id: string; label: string; thinkingOptions?: Array<{ id: string; label: string }> }>;
};

/** Saved model list for one connection. Not host liveness, and not projects or workspaces. */
export type ModelCatalogSnapshot = {
  providers: ModelCatalogProvider[];
  fetchedAt: string;
};

export type ConnectionDto = {
  id: string;
  name: string;
  url: string;
  transport: "direct" | "relay";
  place: string;
  hasPassword: boolean;
  hasRelayKey: boolean;
  watchEnabled: boolean;
  injectFolioMcp: boolean;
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
  modelCatalog: ModelCatalogSnapshot | null;
};

type ScheduleCadenceDto =
  | { type: "cron"; expression: string; timezone?: string }
  | { type: "every"; everyMs: number };

export type ScheduleTargetDto =
  | { type: "agent"; agentId: string }
  | {
      type: "new-agent";
      config: {
        provider: string;
        model?: string | null;
        cwd: string;
        modeId?: string | null;
        thinkingOptionId?: string | null;
        archiveOnFinish?: boolean;
        isolation?: "local" | "worktree";
        title?: string | null;
        systemPrompt?: string | null;
        mcpServers?: Record<string, Record<string, unknown>>;
      };
    };

export type ScheduleRunDto = {
  id: string;
  scheduledFor: string;
  startedAt: string;
  endedAt: string | null;
  status: "running" | "failed" | "succeeded";
  agentId: string | null;
  workspaceId: string | null;
  output: string | null;
  error: string | null;
  importedTask?: ScheduleImportedTaskDto;
};

export type ScheduleImportedTaskDto = {
  id: string;
  title: string;
  projectId: string;
  projectName: string;
  status: TaskStatus;
  workflowState: WorkflowState;
};

export type ScheduleRunTaskPreviewDto = {
  existingTask: ScheduleImportedTaskDto | null;
  source: {
    connectionId: string;
    connectionName: string;
    scheduleId: string;
    scheduleName: string | null;
    runId: string;
    status: ScheduleRunDto["status"] | null;
    scheduledFor: string | null;
    startedAt: string | null;
    endedAt: string | null;
    agentId: string | null;
    workspaceId: string | null;
  };
  draft: { title: string; description: string };
  truncation: {
    truncated: boolean;
    originalOutputLength: number;
    savedOutputLength: number;
    maxDescriptionLength: number;
  };
  /** Null when the run is already imported. Otherwise binds confirm to this exact description. */
  previewToken: string | null;
};

export type ScheduleRunTaskResultDto = {
  created: boolean;
  deduplicated: boolean;
  task: TaskDto;
};

export type ScheduleSummaryDto = {
  id: string;
  connectionId: string;
  connectionName: string;
  name: string | null;
  prompt: string;
  promptRedacted: boolean;
  cadence: ScheduleCadenceDto;
  target: ScheduleTargetDto;
  status: "active" | "paused" | "completed";
  createdAt: string;
  updatedAt: string;
  nextRunAt: string | null;
  lastRunAt: string | null;
  pausedAt: string | null;
  expiresAt: string | null;
  maxRuns: number | null;
};

export type ScheduleDetailDto = ScheduleSummaryDto & { runs: ScheduleRunDto[] };

export type HostSchedulesDto = {
  connectionId: string;
  connectionName: string;
  online: boolean;
  error: string | null;
  schedules: ScheduleSummaryDto[];
};

type InboxBlockedDependentDto = {
  taskId: string;
  title: string;
  unlockStageName: string | null;
};

export type InboxRejectRiskDto = {
  count: number;
  softLimit: number;
  hardLimit: number;
  parked: boolean;
  level: "none" | "soft_limit" | "hard_limit";
};

export type InboxWaitingActorDto = {
  kind: "stage_agent" | "human_stage" | "dispatch_agent" | "reviewer" | "system";
  label: string | null;
};

export type InboxItemDto = {
  taskId: string;
  title: string;
  projectName: string;
  status: TaskStatus;
  reason: "permission" | "blocked" | "needs_check" | "awaiting_review" | "awaiting_delivery" | "workflow_failed" | "execution_error" | "paseo_unreachable" | "upstream_closed" | "stage_wait_blocked" | "stage_timeout";
  timeout?: { runId: string; escalatedAt: string; mode: TimeoutEscalationMode };
  detail: string;
  /** Present only for an explicit supported language header on `/api/inbox`. */
  detailByLanguage?: { "zh-CN": string; en: string };
  updatedAt: string;
  stageKind: StageKind | null;
  stageName: string | null;
  workflowState: WorkflowState;
  waitingSince: string;
  blockedDependentsCount: number;
  blockedDependents: InboxBlockedDependentDto[];
  rejectRisk: InboxRejectRiskDto;
  waitingActor: InboxWaitingActorDto;
};

type StageWaitConditionDto = {
  targetTaskId: string;
  targetTitle: string;
  targetStageId: string | null;
  stageName: string | null;
  eventType: "stage.delivered" | "stage.entered" | "stage.rejected" | "task.done" | "task.closed";
  satisfied: boolean;
  blocked: boolean;
};

export type StageWaitDto = {
  id: string;
  reason: string;
  conditions: StageWaitConditionDto[];
  blocked: boolean;
};

export type MetaDto = {
  name: string;
  demo: boolean;
  authRequired: boolean;
  dataDirName: string;
  sdkVersion: string;
  sdkPin: string;
  sdkOk: boolean;
  suggestedUrl: string;
};

export type SessionDto = { humanName: string; csrf: string; demo: boolean; authRequired: boolean };
