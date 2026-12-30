import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import { capabilitiesForDriver } from "@shared/dto/execution-driver.js";
import type { FolioStore } from "../store/index.js";
import { hasProjectDirectRunEnv, projectDefaultModelCandidates } from "./project-direct-run.js";

export type DispatchConnectionStatus = "online" | "offline" | "unknown";

export function mapConnectionPhase(phase: string | null | undefined): DispatchConnectionStatus {
  if (phase === "connected") return "online";
  if (phase === "idle" || phase === "unknown" || phase == null || phase === "") return "unknown";
  return "offline";
}

/** Sanitized read-only snapshot for the dispatch stage: no URLs, passwords, relay keys, or tokens. */
export function dispatchContext(store: FolioStore, connectionStatus: (connectionId: string) => DispatchConnectionStatus) {
  const templates = store.templates.listWorkflowTemplates();
  const connections = store.connections.listConnections();
  const webhookIds = new Set(connections.filter((row) => row.driver_type === "webhook").map((row) => row.id));
  const status = (id: string) => webhookIds.has(id) ? "online" as const : connectionStatus(id);
  const templateNames = new Map(templates.map((template) => [template.id, template.name]));
  return {
    projects: store.tasks.listProjects({ includeArchived: false }).map((project) => ({
      id: project.id,
      name: project.name,
      summary: project.summary,
      isDefault: project.id === DEFAULT_PROJECT_ID,
      defaultConnectionId: project.default_connection_id,
      defaultConnectionStatus: project.default_connection_id ? status(project.default_connection_id) : "unknown" as const,
      defaultCwd: project.default_cwd,
      defaultTemplateId: project.default_template_id,
      defaultTemplateName: project.default_template_id ? templateNames.get(project.default_template_id) ?? null : null,
      defaultModelCandidates: projectDefaultModelCandidates(project),
      hasDefaultPrompt: (project.default_prompt_template ?? "").trim().length > 0,
      hasDirectRunEnv: hasProjectDirectRunEnv(store, project),
      worktreeEnabled: project.worktree_enabled === 1,
      worktreeBase: project.worktree_base,
    })),
    connections: connections.map((connection) => {
      const catalog = connection.driver_type === "paseo" ? store.connections.getModelCatalog(connection.id) : null;
      return {
        id: connection.id,
        label: connection.name,
        driverType: connection.driver_type,
        capabilities: capabilitiesForDriver(connection.driver_type),
        ...(connection.driver_type === "webhook" ? { place: connection.url } : {}),
        status: status(connection.id),
        availableProviders: catalog
          ? catalog.providers.filter((provider) => provider.enabled).map((provider) => ({
              id: provider.id,
              label: provider.label,
              models: provider.models.map((model) => ({ id: `${provider.id}/${model.id}`, label: model.label })),
            }))
          : [],
      };
    }),
    templates: templates.map((template) => ({
      id: template.id,
      name: template.name,
      description: template.description,
      stages: store.templates.listWorkflowStages(template.id).map((stage) => ({ name: stage.name, kind: stage.kind })),
    })),
    roles: store.roles.listAllRoleSummaries(),
  };
}