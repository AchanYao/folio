import { DEFAULT_PROJECT_NAME } from "@shared/default-project.js";

type ProjectDescriptor = {
  projectId?: string | null;
  projectRootPath?: string | null;
  projectCustomName?: string | null;
} | null | undefined;

type CreateDirectoryResult = {
  directoryPath?: string | null;
  project?: ProjectDescriptor;
  error?: string | null;
  errorCode?: string | null;
} | null | undefined;

type AddProjectResult = {
  project?: ProjectDescriptor;
  error?: string | null;
  errorCode?: string | null;
} | null | undefined;

export type DefaultTaskDirectoryDaemon = {
  createProjectDirectory?: (input: { parentPath: string; name: string }) => Promise<CreateDirectoryResult>;
  addProject?: (cwd: string) => Promise<AddProjectResult>;
  removeProject?: (projectId: string) => Promise<unknown>;
  renameProject?: (projectId: string, customName: string | null) => Promise<unknown>;
};

/**
 * Idempotently creates and registers `~/.folio/tasks` on a live Paseo daemon.
 * Returns the resolved host path, or null when the daemon is old/denied/broken so
 * callers can safely fall back to a non-Git Paseo directory without throwing.
 */
export async function ensureDefaultTaskDirectory(daemon: unknown): Promise<string | null> {
  const client = daemon as DefaultTaskDirectoryDaemon | null | undefined;
  if (!client || typeof client.createProjectDirectory !== "function" || typeof client.addProject !== "function"
    || typeof client.removeProject !== "function" || typeof client.renameProject !== "function") return null;
  const renameBestEffort = async (projectId: string | null | undefined) => {
    if (projectId) await client.renameProject!(projectId, DEFAULT_PROJECT_NAME).catch(() => undefined);
  };
  try {
    let result = await client.createProjectDirectory({ parentPath: "~/.folio", name: "tasks" });
    if (result?.errorCode === "parent_directory_not_found") {
      const parent = await client.createProjectDirectory({ parentPath: "~", name: ".folio" });
      if (!parent?.error && parent?.project?.projectId) {
        await client.removeProject!(parent.project.projectId).catch(() => undefined);
      }
      result = await client.createProjectDirectory({ parentPath: parent?.directoryPath || "~/.folio", name: "tasks" });
    }
    if (result?.directoryPath && !result.error) {
      await renameBestEffort(result.project?.projectId);
      return result.directoryPath;
    }
    if (result?.errorCode === "directory_exists" && result.directoryPath) {
      const added = await client.addProject(result.directoryPath);
      if (!added || added.error || added.errorCode || !added.project) return null;
      if (!added.project.projectCustomName?.trim()) await renameBestEffort(added.project.projectId);
      return added.project.projectRootPath || result.directoryPath;
    }
    return null;
  } catch {
    return null;
  }
}

/** Bridge adapter delegate: only a connected live session can create/register the default task directory. */
export function liveSessionDefaultTaskDirectory(
  runtime: { connection?: string; session?: { ensureDefaultTaskDirectory?: () => Promise<string | null> } | null } | undefined,
): Promise<string | null> {
  if (runtime?.connection !== "connected" || !runtime.session?.ensureDefaultTaskDirectory) return Promise.resolve(null);
  return runtime.session.ensureDefaultTaskDirectory().catch(() => null);
}