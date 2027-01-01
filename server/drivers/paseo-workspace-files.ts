import type { DriverWorkspaceFilesAdapter } from "../domain/ports/execution-driver.js";
import {
  readWorkspaceFile,
  readWorkspaceGitDiff,
  readWorkspaceGitStatus,
  readWorkspaceTree,
  writeWorkspaceFile,
} from "../paseo/workspace-files-session.js";
import { resolveAuthoritativeRoot, type PaseoWorkspaceRootDeps } from "./paseo-workspace-root.js";

export type PaseoWorkspaceFilesAdapterDeps = PaseoWorkspaceRootDeps;

export function paseoWorkspaceFilesAdapter(
  deps: PaseoWorkspaceFilesAdapterDeps,
): DriverWorkspaceFilesAdapter {
  return {
    async getStatus(target) {
      const { session, root, workspaceKind } = await resolveAuthoritativeRoot(deps, target);
      return readWorkspaceGitStatus(session, root, {
        taskId: target.taskId,
        stageRunId: target.stageRunId,
        workspaceId: target.workspaceId,
        connectionName: target.connectionName,
        workspaceKind,
      });
    },

    async listTree(target, options) {
      const { session, root } = await resolveAuthoritativeRoot(deps, target);
      return readWorkspaceTree(session, root, options.path, options.showIgnored, target.stageRunId);
    },

    async readFile(target, options) {
      const { session, root } = await resolveAuthoritativeRoot(deps, target);
      return readWorkspaceFile(session, root, options.path, target.stageRunId, { demo: options.demo });
    },

    async writeFile(target, options) {
      const { session, root } = await resolveAuthoritativeRoot(deps, target);
      return writeWorkspaceFile(session, root, options, target.stageRunId);
    },

    async getGitDiff(target, options) {
      const { session, root, workspaceKind } = await resolveAuthoritativeRoot(deps, target);
      return readWorkspaceGitDiff(
        session,
        root,
        {
          taskId: target.taskId,
          stageRunId: target.stageRunId,
          workspaceId: target.workspaceId,
          connectionName: target.connectionName,
          workspaceKind,
        },
        options,
      );
    },
  };
}
