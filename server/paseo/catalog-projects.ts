import { catalogRootKey } from "@shared/catalog-root.js";
import type { CatalogProject, PaseoCatalog } from "../domain/ports/paseo.js";
import { isTempWorktreePath } from "../domain/ports/paseo-helpers.js";

export type RankedProject = CatalogProject & { custom?: boolean };

export type WorkspaceCatalogEntry = {
  id: string;
  projectId?: string | null;
  projectRootPath?: string | null;
  workspaceDirectory?: string | null;
  projectKind?: string | null;
  workspaceKind?: string | null;
  parentWorkspaceId?: string | null;
  gitRuntime?: { isPaseoOwnedWorktree?: boolean } | null;
};

/** projects.list wins. An empty or unsupported call falls back to workspace roots, never chat titles or worktree paths. */
export function workspacesFromProjects(projects: CatalogProject[]): PaseoCatalog["workspaces"] {
  return projects.map((project) => ({ id: project.id, cwd: project.rootPath, title: project.name }));
}

export function completeCatalogProjects(catalog: PaseoCatalog): CatalogProject[] {
  if (catalog.projects && catalog.projects.length > 0) return dedupeCatalogProjects(catalog.projects);
  return projectsFromLegacyWorkspaces(catalog.workspaces);
}

export function dedupeCatalogProjects(projects: RankedProject[]): CatalogProject[] {
  const best = new Map<string, { project: CatalogProject; score: number; index: number }>();
  projects.forEach((project, index) => {
    const rootPath = project.rootPath.trim();
    if (!rootPath) return;
    const name = project.name.trim() || baseName(rootPath);
    const score = nameClarity(name, rootPath, project.custom === true);
    const key = catalogRootKey(rootPath);
    const current = best.get(key);
    if (current && (score < current.score || (score === current.score && index > current.index))) return;
    best.set(key, {
      project: {
        id: project.id,
        name,
        rootPath,
        ...(project.kind ? { kind: project.kind } : {}),
      },
      score,
      index,
    });
  });
  return [...best.values()].sort((left, right) => left.index - right.index).map((item) => item.project);
}

export function projectsFromWorkspaceEntries(entries: WorkspaceCatalogEntry[]): CatalogProject[] {
  const projects: CatalogProject[] = [];
  for (const entry of entries) {
    const root = (entry.projectRootPath ?? "").trim();
    const dir = (entry.workspaceDirectory ?? "").trim();
    const kind = entry.projectKind ?? (entry.workspaceKind === "directory"
      ? "directory"
      : entry.workspaceKind === "local_checkout" || entry.workspaceKind === "checkout" || entry.workspaceKind === "worktree"
        ? "git"
        : undefined);
    if (!root) {
      if (!dir || isTempWorktree(entry, dir)) continue;
      projects.push({
        id: entry.id,
        name: baseName(dir),
        rootPath: dir,
        ...(kind ? { kind } : {}),
      });
      continue;
    }
    projects.push({
      id: (entry.projectId ?? "").trim() || entry.id,
      name: baseName(root),
      rootPath: root,
      ...(kind ? { kind } : {}),
    });
  }
  return dedupeCatalogProjects(projects);
}

function projectsFromLegacyWorkspaces(workspaces: PaseoCatalog["workspaces"]): CatalogProject[] {
  const projects: RankedProject[] = [];
  for (const workspace of workspaces) {
    const rootPath = workspace.cwd.trim();
    if (!rootPath || isTempWorktreePath(rootPath)) continue;
    const title = workspace.title?.trim() ?? "";
    projects.push({
      id: workspace.id,
      name: title && !/[\\/]/.test(title) ? title : baseName(rootPath),
      rootPath,
    });
  }
  return dedupeCatalogProjects(projects);
}

function isTempWorktree(entry: WorkspaceCatalogEntry, dir: string): boolean {
  return entry.workspaceKind === "worktree"
    || Boolean(entry.parentWorkspaceId)
    || entry.gitRuntime?.isPaseoOwnedWorktree === true
    || isTempWorktreePath(dir);
}

function baseName(value: string): string {
  const normalized = value.replace(/\\/g, "/").replace(/\/+$/, "");
  const slash = normalized.lastIndexOf("/");
  const name = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  return name || value;
}

function nameClarity(name: string, rootPath: string, custom: boolean): number {
  let score = custom ? 100 : 0;
  if (name === baseName(rootPath)) score += 40;
  if (!/[\\/]/.test(name)) score += 20;
  if (!/\s/.test(name)) score += 8;
  if (name.length <= 40) score += 6;
  if (name.length > 60) score -= 25;
  return score;
}
