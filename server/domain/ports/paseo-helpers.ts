import type { StageRunRow } from "../../store/stage-runs.js";
import type { ConnectionRow } from "../../store/connections.js";

export function sameEndpoint(
  run: Pick<StageRunRow, "connection_id" | "paseo_endpoint_generation">,
  connection: ConnectionRow | null,
): connection is ConnectionRow {
  // Legacy bindings predate endpoint generations and only belong to unretargeted connections.
  return connection !== null
    && run.connection_id === connection.id
    && (run.paseo_endpoint_generation ?? 0) === connection.endpoint_generation;
}

export function isUnknownDelivery(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: string }).code;
  const outcome = (error as { outcome?: string }).outcome;
  return code === "DAEMON_CONNECTION_LOST" || outcome === "unknown";
}

export function commandFailureKind(error: unknown): "not_sent" | "unknown" | "rejected" {
  const detail = error && typeof error === "object" ? error as { name?: string; code?: string; outcome?: string } : {};
  const message = error instanceof Error ? error.message : "";
  // A daemon rejection is a reply, even if its own operation timed out.
  if (detail.name === "DaemonRpcError") return "rejected";
  // The SDK sets outcome=unknown only after a submitted request loses its connection.
  if (detail.outcome === "unknown") return "unknown";
  if (detail.code === "not_live" || detail.code === "DAEMON_NOT_CONNECTED" || /没有发送|^Transport not connected$/i.test(message)) return "not_sent";
  if (detail.code === "unknown" || detail.code === "DAEMON_REQUEST_TIMEOUT" || isUnknownDelivery(error)
    || /^Transport (?:closed|error)\b/i.test(message)) return "unknown";
  return "rejected";
}

export function isTempWorktreePath(dir: string): boolean {
  const norm = dir.replace(/\\/g, "/");
  return /\/\.paseo(?:\/|$)/.test(norm) || /\/(?:\.git\/)?worktrees\/[^/]+$/.test(norm);
}

export function resolveServerId(connection: Pick<ConnectionRow, "server_id" | "transport" | "url">): string | null {
  const stored = connection.server_id?.trim() ?? "";
  if (stored) return stored;
  if (connection.transport !== "relay") return null;
  try {
    return new URL(connection.url).searchParams.get("serverId")?.trim() || null;
  } catch {
    return null;
  }
}
