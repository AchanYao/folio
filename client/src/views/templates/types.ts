import type { StageKind } from "@shared/vocab";
import type { HostWeight } from "@shared/resource-pools";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import type { RebindHints, TemplateImportRoleMatch } from "@shared/template-share";
import type { CatalogProject } from "@/lib/catalog-projects";
import type { ModelCatalog } from "@/lib/model-catalog";

export type Catalog = ModelCatalog & {
  workspaces: Array<{ id?: string; cwd: string; title: string | null }>;
  projects?: CatalogProject[];
  fetchedAt?: string;
  source?: "live" | "snapshot";
};

export type CandidateDraft = { key: string; provider: string; modeId: string; thinkingOptionId: string; fast?: boolean };
export type ResourceClaimDraft = { key: string; poolId: string; cost: string };

export type DelayMode = "relative" | "absolute" | "daily";

export type StageDraft = {
  key: string;
  sourceStageId: string | null;
  name: string;
  kind: StageKind;
  promptTemplate: string;
  connectionId: string;
  cwd: string;
  isolateWorkspace: boolean;
  autoAdvance: boolean;
  allowAgentEditTask: boolean;
  allowAgentSpawnTasks: boolean;
  allowAgentEditFutureStages: boolean;
  allowAgentSubmitSetupProposal: boolean;
  allowAgentDispatch: boolean;
  defaultRejectKey: string | null;
  candidates: CandidateDraft[];
  delayMode: DelayMode;
  delayAmount: string;
  delayUnit: "seconds" | "minutes" | "hours" | "days";
  waitUntil: string;
  waitUntilOriginal: string;
  waitUntilEdited: boolean;
  waitUntilTime: string;
  waitTimezone: string;
  timeoutAmount: string;
  timeoutUnit: "seconds" | "minutes" | "hours" | "days";
  timeoutEscalation: "inbox" | "inbox_and_notify";
  hostWeight: HostWeight;
  resourceClaims: ResourceClaimDraft[];
  roleId: string;
  roleName: string;
  sharedPromptId?: string;
};

export type ArchivePolicy = Pick<WorkflowTemplateDto, "archiveAgentOnStageDeliver" | "archiveWorkspaceOnWorkflowComplete">;
export type ImportReviewStage = { rebindHints?: RebindHints; isolationReduced: boolean; roleMatch?: TemplateImportRoleMatch };
export type EditorState = ArchivePolicy & Pick<WorkflowTemplateDto, "reuseStageAgent"> & {
  id: string | null; version: number | null; name: string; description: string; maxRejects: string; rejectLimitPrompt: string;
  catalogConnectionId: string; stages: StageDraft[]; importReview?: Map<string, ImportReviewStage>;
};

export const ARCHIVE_OPTIONS = [
  { key: "archiveAgentOnStageDeliver", label: "templateArchiveAgent", hint: "templateArchiveAgentHint" },
  { key: "archiveWorkspaceOnWorkflowComplete", label: "templateArchiveWorkspace", hint: "templateArchiveWorkspaceHint" },
] as const;

export type TemplateReferencePreview = {
  template: { id: string; name: string };
  references: {
    projectDefaults: Array<{ id: string; name: string }>;
    eventSourceDefaults: Array<{ id: string; name: string }>;
    eventSourceRoutingRules: Array<{ id: string; name: string; matchedRulesCount: number }>;
    unboundPreferenceTaskCount: number;
    boundTaskCount: number;
  };
};

export type LocalTimeIssue = "templateInvalidLocalTime" | "templateLocalTimeGap" | "templateLocalTimeOverlap";
