export type CatalogProject = { id: string; name: string; rootPath: string; kind?: string };

export type CatalogWorkspace = { id?: string; cwd: string; title?: string | null };

export function catalogProjects(payload: { projects?: CatalogProject[]; workspaces?: CatalogWorkspace[] }): CatalogProject[] {
  if (payload.projects && payload.projects.length > 0) return payload.projects;
  const seen = new Set<string>();
  const projects: CatalogProject[] = [];
  for (const workspace of payload.workspaces ?? []) {
    const rootPath = workspace.cwd.trim();
    const norm = rootPath.replace(/\\/g, "/");
    if (!rootPath || seen.has(rootPath) || /\/\.paseo(?:\/|$)/.test(norm) || /\/(?:\.git\/)?worktrees\/[^/]+$/.test(norm)) continue;
    seen.add(rootPath);
    const title = workspace.title?.trim() ?? "";
    const base = rootPath.split(/[/\\]/).filter(Boolean).pop() || rootPath;
    projects.push({
      id: workspace.id || rootPath,
      name: title && !/[\\/]/.test(title) && title.length <= 60 ? title : base,
      rootPath,
    });
  }
  return projects;
}
