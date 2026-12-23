import { normalizeStageModels, type ModelCandidate } from "./dto/connection.js";
import type { WorkflowStageDto, WorkflowTemplateDto } from "./dto/workflow.js";

export const TEMPLATE_SHARE_FORMAT = "folio.workflow-template";

export type RebindHints = { hadConnectionOverride?: boolean; hadCwdOverride?: boolean };

type PortableStageBase = Pick<WorkflowStageDto, "position" | "name" | "promptTemplate" | "defaultRejectPosition" | "allowAgentEditTask">
  & Partial<Pick<WorkflowStageDto, "allowAgentSpawnTasks" | "allowAgentEditFutureStages">>;

export type PortableStage = PortableStageBase & (
  | ({ kind: "agent"; autoAdvance: boolean; isolateWorkspace: boolean; modelCandidates: ModelCandidate[]; roleName?: string; rebindHints?: RebindHints }
    & Partial<Pick<WorkflowStageDto, "timeoutSeconds" | "timeoutEscalation" | "maxConcurrency" | "concurrencyKey">>)
  | { kind: "human_only" }
  | ({ kind: "delay" } & ({ delaySeconds: number } | { waitUntil: string } | { waitUntilTime: string; waitTimezone?: string }))
);

export type TemplateImportRoleMatch = {
  position: number;
  stageName: string;
  roleName: string | null;
  status: "matched" | "unmatched" | "preserved" | "changed" | "cleared";
  matchedRoleId: string | null;
  matchedRoleName: string | null;
  previousRoleId?: string | null;
  previousRoleName?: string | null;
};

export type PortableTemplate = Pick<WorkflowTemplateDto,
  "name" | "description" | "maxRejects" | "rejectLimitPrompt" | "archiveAgentOnStageDeliver" | "archiveWorkspaceOnWorkflowComplete" | "reuseStageAgent"
> & { stages: PortableStage[] };

export type TemplateShare = { format: typeof TEMPLATE_SHARE_FORMAT; schemaVersion: 1; exportedAt?: string; template: PortableTemplate };
export type TemplateImportPreview = { template: PortableTemplate; isolationReducedPositions: number[] };

export function exportTemplateShare(template: WorkflowTemplateDto, exportedAt: string): TemplateShare {
  return {
    format: TEMPLATE_SHARE_FORMAT,
    schemaVersion: 1,
    exportedAt,
    template: {
      name: template.name,
      description: template.description,
      maxRejects: template.maxRejects,
      rejectLimitPrompt: template.rejectLimitPrompt,
      archiveAgentOnStageDeliver: template.archiveAgentOnStageDeliver,
      archiveWorkspaceOnWorkflowComplete: template.archiveWorkspaceOnWorkflowComplete,
      reuseStageAgent: template.reuseStageAgent,
      stages: template.stages.map(portableStage),
    },
  };
}

function portableStage(stage: WorkflowStageDto): PortableStage {
  const base = {
    position: stage.position,
    name: stage.name,
    promptTemplate: stage.promptTemplate,
    defaultRejectPosition: stage.defaultRejectPosition,
    allowAgentEditTask: stage.allowAgentEditTask,
    ...(stage.kind === "agent" ? { allowAgentSpawnTasks: stage.allowAgentSpawnTasks } : {}),
    allowAgentEditFutureStages: stage.allowAgentEditFutureStages,
  };
  if (stage.kind === "agent") {
    const hints = {
      ...(stage.connectionId ? { hadConnectionOverride: true } : {}),
      ...(stage.cwd ? { hadCwdOverride: true } : {}),
    };
    return {
      ...base,
      kind: "agent",
      autoAdvance: stage.autoAdvance,
      isolateWorkspace: stage.isolateWorkspace,
      modelCandidates: normalizeStageModels(stage).modelCandidates,
      ...(stage.timeoutSeconds != null ? { timeoutSeconds: stage.timeoutSeconds, timeoutEscalation: stage.timeoutEscalation ?? "inbox" } : {}),
      maxConcurrency: stage.maxConcurrency,
      concurrencyKey: stage.concurrencyKey,
      ...(stage.roleId && stage.roleName ? { roleName: stage.roleName } : {}),
      ...(Object.keys(hints).length ? { rebindHints: hints } : {}),
    };
  }
  if (stage.kind === "human_only") return { ...base, kind: "human_only" };
  if (stage.waitUntil !== null) return { ...base, kind: "delay", waitUntil: stage.waitUntil };
  if (stage.waitUntilTime !== null) return { ...base, kind: "delay", waitUntilTime: stage.waitUntilTime, waitTimezone: stage.waitTimezone ?? "Asia/Shanghai" };
  return { ...base, kind: "delay", delaySeconds: stage.delaySeconds! };
}
