import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import type { FolioStore } from "./store/index.js";
import type { ProjectRow } from "./store/tasks.js";
import { httpError } from "./errors.js";

/** Omitted, null, or blank project ids land on the default project. Anything else must already exist. */
export function resolveTaskProject(store: FolioStore, projectId: unknown): ProjectRow {
  if (projectId === undefined || projectId === null || (typeof projectId === "string" && projectId.trim() === "")) {
    return store.tasks.ensureDefaultProject();
  }
  if (typeof projectId !== "string") {
    throw httpError(400, "bad_project", "service.project_required");
  }
  const project = store.tasks.getProject(projectId.trim());
  if (!project) throw httpError(400, "bad_project", "service.project_required");
  return project;
}

export function assertProjectDeletable(id: string): void {
  if (id !== DEFAULT_PROJECT_ID) return;
  throw httpError(409, "default_project_protected", "service.default_project_protected");
}

export function assertProjectArchivable(id: string): void {
  if (id !== DEFAULT_PROJECT_ID) return;
  throw httpError(409, "default_project_protected", "service.default_project_protected");
}

export function assertProjectActive(project: Pick<ProjectRow, "archived_at">): void {
  if (project.archived_at === null || project.archived_at === undefined) return;
  throw httpError(400, "project_archived", "project.archived");
}
