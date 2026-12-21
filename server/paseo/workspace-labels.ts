import {
  normalizeWorkspaceLabelName,
  workspaceLabelKey,
  type PaseoWorkspaceLabelColor,
} from "@shared/paseo-workspace-labels.js";
import type {
  SetWorkspaceLabelResult,
  WorkspaceLabelsInspection,
  WorkspaceLabelSpec,
} from "../domain/ports/paseo.js";

export type WorkspaceLabelDaemon = {
  getLastServerInfoMessage(): { features?: { workspaceLabels?: boolean } } | null;
  findWorkspace(workspaceId: string): Promise<{
    id: string;
    labels?: string[];
    archivingAt?: string | null;
  } | null>;
  listWorkspaceLabels(): Promise<{
    labels: Array<{ name: string; color: PaseoWorkspaceLabelColor }>;
  }>;
  setWorkspaceLabel(options: {
    workspaceId: string;
    label: { name: string; color: PaseoWorkspaceLabelColor };
    assigned: boolean;
  }): Promise<{
    label: { name: string; color: PaseoWorkspaceLabelColor };
    workspaceLabels: string[];
  }>;
};

export function daemonSupportsWorkspaceLabels(
  connected: boolean,
  daemon: WorkspaceLabelDaemon | null,
): boolean | null {
  if (!connected || !daemon) return null;
  const info = daemon.getLastServerInfoMessage();
  if (!info) return null;
  return info.features?.workspaceLabels === true;
}

export async function inspectDaemonWorkspaceLabels(
  connected: boolean,
  daemon: WorkspaceLabelDaemon | null,
  workspaceId: string,
): Promise<WorkspaceLabelsInspection> {
  const ready = requireWorkspaceLabelDaemon(connected, daemon);
  const entry = await ready.findWorkspace(workspaceId);
  if (!entry || entry.archivingAt) return { found: false, labels: [] };
  const labels = Array.isArray(entry.labels)
    ? entry.labels.filter((item): item is string => typeof item === "string")
    : [];
  return { found: true, labels };
}

export async function setDaemonWorkspaceLabel(
  connected: boolean,
  daemon: WorkspaceLabelDaemon | null,
  workspaceId: string,
  label: WorkspaceLabelSpec,
  assigned: boolean,
): Promise<SetWorkspaceLabelResult> {
  const ready = requireWorkspaceLabelDaemon(connected, daemon);
  const normalizedName = normalizeWorkspaceLabelName(label.name);
  const key = workspaceLabelKey(normalizedName);
  const catalog = await ready.listWorkspaceLabels();
  const existing = catalog.labels.find((item) => workspaceLabelKey(item.name) === key);
  const effectiveLabel: WorkspaceLabelSpec = existing
    ? { name: existing.name, color: existing.color }
    : { name: normalizedName, color: label.color };
  try {
    const result = await ready.setWorkspaceLabel({
      workspaceId,
      label: effectiveLabel,
      assigned,
    });
    return {
      found: true,
      label: { name: result.label.name, color: result.label.color },
      workspaceLabels: Array.isArray(result.workspaceLabels)
        ? result.workspaceLabels.filter((item): item is string => typeof item === "string")
        : [],
    };
  } catch (error) {
    if (isWorkspaceNotFoundError(error)) {
      return { found: false, label: null, workspaceLabels: [] };
    }
    throw error;
  }
}

export function isWorkspaceNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = "code" in error && typeof error.code === "string" ? error.code.toLowerCase() : "";
  if (code === "workspace_not_found") return true;
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  return message.includes("workspace_not_found") || message.includes("workspace not found");
}

function requireWorkspaceLabelDaemon(
  connected: boolean,
  daemon: WorkspaceLabelDaemon | null,
): WorkspaceLabelDaemon {
  if (!connected || !daemon) {
    throw Object.assign(new Error("Paseo 连接尚未就绪，未读写工作区标签。"), { code: "not_live" as const });
  }
  if (daemonSupportsWorkspaceLabels(connected, daemon) !== true) {
    throw Object.assign(new Error("当前 Paseo 宿主机不支持工作区标签。"), { code: "unsupported" as const });
  }
  return daemon;
}
