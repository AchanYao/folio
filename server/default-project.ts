import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import type { DeskStore, ProjectRow } from "./db.js";
import { HttpError } from "./errors.js";

export function isDefaultProject(id: string): boolean {
  return id === DEFAULT_PROJECT_ID;
}

/** Omitted, null, or blank project ids land on the default project. Anything else must already exist. */
export function resolveTaskProject(store: DeskStore, projectId: unknown): ProjectRow {
  if (projectId === undefined || projectId === null || (typeof projectId === "string" && projectId.trim() === "")) {
    return store.ensureDefaultProject();
  }
  if (typeof projectId !== "string") {
    throw new HttpError(400, "bad_project", "请选择一个项目。", undefined, "Select a project.");
  }
  const project = store.getProject(projectId.trim());
  if (!project) throw new HttpError(400, "bad_project", "请选择一个项目。", undefined, "Select a project.");
  return project;
}

export function assertProjectDeletable(id: string): void {
  if (id !== DEFAULT_PROJECT_ID) return;
  throw new HttpError(409, "default_project_protected", "默认项目不能删除。", undefined, "The default project cannot be deleted.");
}
