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

function isDotSegment(value: string): boolean {
  return value === "." || value === "..";
}
