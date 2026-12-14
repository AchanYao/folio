import { Buffer } from "node:buffer";

const SAFE_WORKSPACE_SEGMENT = /^[A-Za-z0-9._~-]+$/;

export function buildPaseoWorkspaceUrl(input: {
  webBaseUrl: string;
  serverId: string | null;
  workspaceId: string | null;
}): string | null {
  const serverId = input.serverId?.trim() ?? "";
  const workspaceId = input.workspaceId?.trim() ?? "";
  const base = input.webBaseUrl.trim().replace(/\/+$/, "");
  if (!serverId || !workspaceId || !base || isDotSegment(serverId) || isDotSegment(workspaceId)) return null;
  const encoded = SAFE_WORKSPACE_SEGMENT.test(workspaceId)
    ? workspaceId
    : `b64_${Buffer.from(workspaceId, "utf8").toString("base64url")}`;
  if (isDotSegment(encoded)) return null;
  return `${base}/h/${encodeURIComponent(serverId)}/workspace/${encodeURIComponent(encoded)}`;
}

export function buildPaseoAgentUrl(input: {
  webBaseUrl: string;
  serverId: string | null;
  agentId: string | null;
}): string | null {
  const serverId = input.serverId?.trim() ?? "";
  const agentId = input.agentId?.trim() ?? "";
  const base = input.webBaseUrl.trim().replace(/\/+$/, "");
  if (!serverId || !agentId || !base || isDotSegment(serverId) || isDotSegment(agentId)) return null;
  return `${base}/h/${encodeURIComponent(serverId)}/agent/${encodeURIComponent(agentId)}`;
}

function isDotSegment(value: string): boolean {
  return value === "." || value === "..";
}
