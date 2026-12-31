import type { ConnectionDto } from "@shared/dto/connection";
import { capabilitiesForDriver, type ExecutionDriverCapabilities, type ExecutionDriverType } from "@shared/dto/execution-driver";
import type { ProjectDto } from "@shared/dto/task";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";

export type ProjectDriverState = {
  connection: ConnectionDto | null;
  driver: ExecutionDriverType | null;
  capabilities: ExecutionDriverCapabilities | null;
  templateAllowsWorktree: boolean;
  supportsWorktree: boolean;
};

/** Resolves a project's driver the same way task start does: default connection first, then driver capabilities. */
export function projectDriverState(
  project: ProjectDto | null | undefined,
  connections: readonly ConnectionDto[],
  templates: readonly WorkflowTemplateDto[] = [],
): ProjectDriverState {
  if (!project) {
    return { connection: null, driver: null, capabilities: null, templateAllowsWorktree: false, supportsWorktree: false };
  }
  const connection = connections.find((item) => item.id === project.defaultConnectionId) ?? null;
  const driver = connection ? connection.driverType ?? "paseo" : null;
  const capabilities = connection && driver ? connection.capabilities ?? capabilitiesForDriver(driver) : null;
  const template = project.defaultTemplateId ? templates.find((item) => item.id === project.defaultTemplateId) : undefined;
  const stages = project.defaultTemplateStages ?? template?.stages;
  const templateAllowsWorktree = !stages || stages.length === 0 || stages.some((stage) => stage.isolateWorkspace);
  return {
    connection,
    driver,
    capabilities,
    templateAllowsWorktree,
    supportsWorktree: Boolean(capabilities?.worktree && project.worktreeEnabled !== false && templateAllowsWorktree),
  };
}
