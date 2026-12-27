import type {
  ResourcePoolDto,
  ResourcePoolPartitionCapacity,
  ResourcePoolRelease,
  ResourcePoolScope,
} from "@shared/resource-pools.js";

export type ResourceMigrationPoolSpec = {
  poolRef: string;
  name: string;
  scope: ResourcePoolScope;
  targetId?: string | null;
  capacity: number;
  release: ResourcePoolRelease;
  partitionCapacities?: ResourcePoolPartitionCapacity[];
};

export type ResourceMigrationDecision = {
  source: string;
  action: "remove" | "bind";
  poolRef?: string;
  reason?: string;
};

export type ResourceMigrationHostDecision = {
  connectionId: string;
  poolRef?: string;
  unbounded?: boolean;
};

export type ResourceMigrationManifest = {
  sourceVersion: number;
  planToken: string;
  decisions: ResourceMigrationDecision[];
  pools: ResourceMigrationPoolSpec[];
  hosts: ResourceMigrationHostDecision[];
  /** Explicit operator confirmation when projected in-flight holdings exceed proposed pool capacities. */
  confirmOverBudget?: boolean;
};

export type MigrationSourceKind =
  | "project_cap"
  | "key_scope"
  | "template_key"
  | "stage_cap"
  | "stage_cap_orphan";

export type MigrationSourceItem = {
  source: string;
  kind: MigrationSourceKind;
  projectId: string | null;
  projectName: string | null;
  projectArchived?: boolean;
  templateId?: string | null;
  templateName?: string | null;
  stageId?: string | null;
  stageName?: string | null;
  concurrencyKey?: string | null;
  legacyCapacity: number;
  candidateCapacities?: number[];
  affectedOpenTasks: number;
  affectedTotalTasks: number;
  suggestedAction: "bind" | "remove" | "confirm";
  suggestedPoolRef: string | null;
  requiresConfirmation: boolean;
  conflictCodes: string[];
};

export type MigrationConflictItem = {
  code:
    | "unknown_project_cap_motive"
    | "heterogeneous_partition_limit"
    | "heterogeneous_stage_limit"
    | "ambiguous_template_key_scope"
    | "host_budget_unconfirmed"
    | "unreconciled_inflight_creation"
    | "over_budget_inflight"
    | "invalid_manifest";
  source: string;
  message: string;
  details?: Record<string, unknown>;
};

export type MigrationHostRequirement = {
  connectionId: string;
  connectionName: string;
  serverId: string | null;
  aliasConnectionIds: string[];
  requiredBecauseSources: string[];
  suggestedCapacity: number;
};

export type MigrationTaskDiff = {
  taskId: string;
  projectId: string;
  workflowState: string;
  runStatus: string | null;
  legacyLimitSummary: string;
  projectedPools: string[];
};

export type ResourceMigrationPreviewReport = {
  alreadyMigrated: boolean;
  requiresCutover: boolean;
  sourceVersion: number;
  baselineHash: string;
  planToken: string;
  sources: MigrationSourceItem[];
  conflicts: MigrationConflictItem[];
  suggestedPools: ResourceMigrationPoolSpec[];
  hosts: MigrationHostRequirement[];
  taskDiffs: MigrationTaskDiff[];
  summary: {
    legacySourcesCount: number;
    unresolvedConflictsCount: number;
    affectedOpenTasksCount: number;
    affectedHostsCount: number;
  };
};

export type BackupVerificationResult = {
  ok: true;
  backupPath: string;
  sha256: string;
  baselineHash: string;
  attachmentsVerified: boolean;
};

export type ResourceMigrationApplyResult = {
  status: "applied" | "already_migrated" | "auto_empty";
  planToken: string | null;
  backupSha256: string | null;
  createdPools: ResourcePoolDto[];
  updatedWorkflowStages: number;
  updatedTaskStages: number;
  updatedTasks: number;
  clearedProjects: number;
  completedAt: string;
};
