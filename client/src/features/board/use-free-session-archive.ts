import type { ConnectionDto } from "@shared/dto/connection";
import { ApiError, api } from "@/lib/api";
import { errorText } from "@/lib/labels";
import type { DisplayText } from "@/lib/messages";

export type BoardArchiveResult =
  | { ok: true; alreadyArchived: boolean }
  | { ok: false; status: number; code: string; message: DisplayText; refreshFailed?: boolean };

export function useFreeSessionArchive({
  applyMutation,
  onExpired,
}: {
  applyMutation: (update: (current: ConnectionDto[]) => ConnectionDto[]) => void;
  onExpired: () => void;
}) {
  async function reloadConnections(): Promise<void> {
    const data = await api.request<{ connections: ConnectionDto[] }>("/api/connections");
    const connections = Array.isArray(data.connections) ? data.connections : [];
    applyMutation(() => connections);
  }

  return async function archiveFreeSession(connectionId: string, agentId: string): Promise<BoardArchiveResult> {
    try {
      const result = await api.request<{ archivedAt: string; alreadyArchived: boolean }>(
        `/api/connections/${encodeURIComponent(connectionId)}/agents/${encodeURIComponent(agentId)}/archive`,
        { method: "POST", body: "{}" },
      );
      applyMutation((current) => current.map((connection) => connection.id !== connectionId
        ? connection
        : {
          ...connection,
          agents: connection.agents.map((agent) => agent.id !== agentId ? agent : { ...agent, archivedAt: result.archivedAt }),
        }));
      return { ok: true, alreadyArchived: result.alreadyArchived };
    } catch (err: unknown) {
      if (!(err instanceof ApiError)) return { ok: false, status: 0, code: "network", message: errorText(err) };
      if (err.status === 401) {
        onExpired();
        return { ok: false, status: err.status, code: err.code, message: err.displayText };
      }
      let refreshFailed = false;
      if (err.status === 404 || err.status === 409) {
        try {
          await reloadConnections();
        } catch (refreshErr) {
          if (refreshErr instanceof ApiError && refreshErr.status === 401) {
            onExpired();
            return { ok: false, status: refreshErr.status, code: refreshErr.code, message: refreshErr.displayText };
          }
          refreshFailed = true;
        }
      }
      return { ok: false, status: err.status, code: err.code, message: err.displayText, refreshFailed };
    }
  };
}
