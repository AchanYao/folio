import type { StageKind, StageRunStatus, TaskStageStatus, TimeoutEscalationMode } from "../vocab.js";
import type { TimeoutSource } from "../stage-timeout.js";
import type { HostWeight, ResourceClaimDto, SlotWaitDto } from "../resource-pools.js";
import type { FolioLanguage } from "./common.js";
import type { AgentUsageDto, ModelCandidate, ModelSwitchEvent } from "./connection.js";
import type { RolePromptDelivery } from "./role.js";
import type { SharedPromptMetadata } from "./prompt-template.js";
import type { DriverDispatchMetaDto, ExecutionDriverCapabilities, ExecutionDriverType } from "./execution-driver.js";

export type StageRunUsageDto = AgentUsageDto & { observedAt: string | null };

export type WorkflowStageDto = SharedPromptMetadata & {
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
  /** Absent on older payloads. True only when this agent stage dispatches tasks in place. */
  allowAgentDispatch?: boolean;
  /** Coarse host compute weight (0|1|2|3); null means default 1 for agent stages. */
  hostWeight: HostWeight | null;
  /** Explicit claims against global or per_project resource pools. */
  resourceClaims: ResourceClaimDto[];
  /** Global role bound to this agent stage, if any. */
  roleId?: string | null;
  /** Current name of the bound role, or null when unbound or deleted. */
  roleName?: string | null;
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
  version: number;
  createdAt: string;
  updatedAt: string;
  stages: WorkflowStageDto[];
};

export type TaskStageDto = SharedPromptMetadata & {
  id: string;
  taskId: string;
  sourceStageId: string | null;
  position: number;
  name: string;
  kind: StageKind;
  promptTemplate: string;
  sharedPromptContent?: string | null;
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
  /** Absent on older payloads. True only when this agent stage dispatches tasks in place. */
  allowAgentDispatch?: boolean;
  hostWeight: HostWeight | null;
  resourceClaims: ResourceClaimDto[];
  /** Global role bound to this agent stage, if any. */
  roleId?: string | null;
  /** Current name of the bound role, or null when unbound or deleted. */
  roleName?: string | null;
  status: TaskStageStatus;
  createdAt: string;
  updatedAt: string;
};

/** Why a task is waiting for resources right now. Absent or null when it is not waiting. */
export type { SlotWaitDto };

export type PaseoSessionFailure = "archived" | "missing" | "not_resumable" | "invalid_workspace";

const STAGE_STOP_KINDS = ["permission", "execution_error", "runtime_interrupted", "runtime_collected", "turn_finished", "unrecorded"] as const; // eslint-disable-line @typescript-eslint/no-unused-vars -- type-only union source

type StageStopKind = (typeof STAGE_STOP_KINDS)[number];

export type RuntimeInterruptedCause = "unsafe_tool" | "unverified_timeline" | "resume_limit" | "resume_unconfirmed" | "resume_failed" | "blocked_state";

export type RuntimeInterruptedInfo = {
  cause: RuntimeInterruptedCause;
  toolName: string | null;
  detail: string | null;
  attempts: number;
  maxAttempts: number;
  at: string;
};

/** Why the current agent stage stopped before delivery. Null when it is not in a stop state. */
export type StageStopReasonDto = {
  kind: StageStopKind;
  /** Recorded permission, error, or assistant text. Null when that text was not stored. */
  text: string | null;
  /** Assistant text shown beside an execution error. */
  message: string | null;
  /** An execution error whose process was later collected, or a collection stop. */
  collected: boolean;
  /** Structured cause of a resumed-after-restart interruption stop. */
  interruption?: RuntimeInterruptedInfo | null;
};

export type StageRunDto = SharedPromptMetadata & {
  driverType?: ExecutionDriverType;
  capabilities?: ExecutionDriverCapabilities;
  driverDispatch?: DriverDispatchMetaDto | null;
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
  /** Human task detail only. Direct Paseo session link when the run binding is still valid. */
  paseoAgentUrl?: string | null;
  /** Human task detail only. Bound Paseo endpoint generation for stage chat identity. */
  paseoEndpointGeneration?: number | null;
  startedAt: string;
  activeRunningSince?: string | null;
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
  timeoutSource?: TimeoutSource | null;
  timeoutEffectiveSeconds?: number | null;
  externalSession?: boolean;
  roleId?: string | null;
  roleName?: string | null;
  roleVersion?: number | null;
  rolePromptDelivery?: RolePromptDelivery | null;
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
    promptDiff: {
      before: string;
      after: string;
      beforeShared?: SharedPromptMetadata;
      afterShared?: SharedPromptMetadata;
    } | null;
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

export const STAGE_WAIT_EVENT_TYPES = [
  "stage.delivered",
  "stage.entered",
  "stage.rejected",
  "task.done",
  "task.closed",
  "task.terminal",
] as const;

export type StageWaitEventType = (typeof STAGE_WAIT_EVENT_TYPES)[number];

export type StageWaitBlockedReason = "target_deleted" | "target_closed" | "target_done" | "stage_missing";

export type StageWaitConditionDto = {
  targetTaskId: string;
  targetTitle: string;
  targetStageId: string | null;
  stageName: string | null;
  eventType: StageWaitEventType;
  satisfied: boolean;
  blocked: boolean;
  blockedReason?: StageWaitBlockedReason | null;
  outcome?: "done" | "closed";
};

export type StageWaitDto = {
  id: string;
  reason: string;
  conditions: StageWaitConditionDto[];
  blocked: boolean;
};
