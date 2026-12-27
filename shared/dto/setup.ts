import type { HostWeight, ResourceClaimDto } from "../resource-pools.js";
import type { SetupProposalStatus, StageKind } from "../vocab.js";
import type { ModelCandidate } from "./connection.js";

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
  hostWeight?: HostWeight | null;
  resourceClaims?: ResourceClaimDto[];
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
