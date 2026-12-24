import type { SetWorkspaceTitleResult, WorkspaceTitleInspection } from "../domain/ports/paseo.js";
import { isWorkspaceNotFoundError } from "./workspace-labels.js";

export type WorkspaceTitleDaemon = {
  findWorkspace(workspaceId: string): Promise<{
    id: string;
    title?: string | null;
    archivingAt?: string | null;
  } | null>;
  setWorkspaceTitle(workspaceId: string, title: string | null): Promise<{
    title: string | null;
  }>;
};

export async function inspectDaemonWorkspaceTitle(
  connected: boolean,
  daemon: WorkspaceTitleDaemon | null,
  workspaceId: string,
): Promise<WorkspaceTitleInspection> {
  const ready = requireWorkspaceTitleDaemon(connected, daemon);
  const entry = await ready.findWorkspace(workspaceId);
  if (!entry || entry.archivingAt) return { found: false, title: null };
  return {
    found: true,
    title: typeof entry.title === "string" ? entry.title : null,
  };
}

export async function setDaemonWorkspaceTitle(
  connected: boolean,
  daemon: WorkspaceTitleDaemon | null,
  workspaceId: string,
  title: string,
): Promise<SetWorkspaceTitleResult> {
  const ready = requireWorkspaceTitleDaemon(connected, daemon);
  try {
    const result = await ready.setWorkspaceTitle(workspaceId, title);
    return {
      found: true,
      title: typeof result.title === "string" ? result.title : title,
    };
  } catch (error) {
    if (isWorkspaceNotFoundError(error)) {
      return { found: false, title: null };
    }
    throw error;
  }
}

function requireWorkspaceTitleDaemon(
  connected: boolean,
  daemon: WorkspaceTitleDaemon | null,
): WorkspaceTitleDaemon {
  if (!connected || !daemon) {
    throw Object.assign(new Error("Paseo 连接尚未就绪，未读写工作区标题。"), { code: "not_live" as const });
  }
  return daemon;
}
