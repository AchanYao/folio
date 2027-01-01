import type {
  WorkspaceTerminalCreateRequestDto,
  WorkspaceTerminalCreateResponseDto,
  WorkspaceTerminalDeleteResponseDto,
  WorkspaceTerminalListResponseDto,
  WorkspaceTerminalTicketRequestDto,
  WorkspaceTerminalTicketResponseDto,
} from "@shared/dto/workspace-terminals";
import { api } from "@/lib/api";

function withQuery(base: string, params: Record<string, string | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") sp.set(k, v);
  }
  const qs = sp.toString();
  return qs ? `${base}?${qs}` : base;
}

export function fetchWorkspaceTerminals(
  taskId: string,
  options?: { runId?: string | null; signal?: AbortSignal },
): Promise<WorkspaceTerminalListResponseDto> {
  return api.request<WorkspaceTerminalListResponseDto>(
    withQuery(`/api/tasks/${encodeURIComponent(taskId)}/workspace/terminals`, {
      runId: options?.runId,
    }),
    { signal: options?.signal },
  );
}

export function createWorkspaceTerminal(
  taskId: string,
  body: WorkspaceTerminalCreateRequestDto,
): Promise<WorkspaceTerminalCreateResponseDto> {
  return api.request<WorkspaceTerminalCreateResponseDto>(
    `/api/tasks/${encodeURIComponent(taskId)}/workspace/terminals`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

export function deleteWorkspaceTerminal(
  taskId: string,
  terminalId: string,
  options: { expectedRunId: string },
): Promise<WorkspaceTerminalDeleteResponseDto> {
  return api.request<WorkspaceTerminalDeleteResponseDto>(
    withQuery(
      `/api/tasks/${encodeURIComponent(taskId)}/workspace/terminals/${encodeURIComponent(terminalId)}`,
      { expectedRunId: options.expectedRunId },
    ),
    { method: "DELETE" },
  );
}

export function issueWorkspaceTerminalTicket(
  taskId: string,
  terminalId: string,
  body: WorkspaceTerminalTicketRequestDto,
  options?: { signal?: AbortSignal },
): Promise<WorkspaceTerminalTicketResponseDto> {
  return api.request<WorkspaceTerminalTicketResponseDto>(
    `/api/tasks/${encodeURIComponent(taskId)}/workspace/terminals/${encodeURIComponent(terminalId)}/ticket`,
    {
      method: "POST",
      body: JSON.stringify(body),
      signal: options?.signal,
    },
  );
}

export function buildWorkspaceTerminalWsUrl(
  taskId: string,
  terminalId: string,
  ticket: string,
  loc: Pick<Location, "protocol" | "host"> = window.location,
): string {
  const wsProto = loc.protocol === "https:" ? "wss:" : "ws:";
  const path = `/api/tasks/${encodeURIComponent(taskId)}/workspace/terminals/${encodeURIComponent(terminalId)}/ws`;
  const params = new URLSearchParams({ ticket });
  return `${wsProto}//${loc.host}${path}?${params.toString()}`;
}
