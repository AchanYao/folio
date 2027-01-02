import type { ChatCursor, StageChatDeliveryStatusResponse } from "@shared/dto/stage-chat";
import type {
  AgentCommandsResponseDto,
  AgentQueueResponseDto,
  CreateFreeAgentResultDto,
  CreateWorkspaceResultDto,
  DirectorySuggestionsResponseDto,
  ForkAgentResultDto,
  FreeChatSendResponseDto,
  FreeChatTimelineResponseDto,
  ProviderSwitchInputDto,
  RestoreAgentResultDto,
  RewindAgentResultDto,
  RewindModeDto,
  SubagentTimelineResponseDto,
  SubagentsListResponseDto,
  UploadedAttachmentReceiptDto,
  WorkspaceArchiveResponseDto,
  WorkspaceDetailResponseDto,
  WorkspaceListResponseDto,
  WorkspaceRecentResponseDto,
  WorkspaceRecoveryDto,
} from "@shared/dto/workspace-controls";
import { api } from "@/lib/api";

export function fetchRecentWorkspaces(limit = 4): Promise<WorkspaceRecentResponseDto> {
  return api.request<WorkspaceRecentResponseDto>(`/api/workspaces/recent?limit=${limit}`);
}

export function fetchHostWorkspaces(connectionId: string, query?: string, limit = 40): Promise<WorkspaceListResponseDto> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (query?.trim()) params.set("query", query.trim());
  return api.request<WorkspaceListResponseDto>(`/api/connections/${encodeURIComponent(connectionId)}/workspaces?${params.toString()}`);
}

export function fetchWorkspaceDetail(connectionId: string, workspaceId: string): Promise<WorkspaceDetailResponseDto> {
  return api.request<WorkspaceDetailResponseDto>(
    `/api/connections/${encodeURIComponent(connectionId)}/workspaces/${encodeURIComponent(workspaceId)}`,
  );
}

export function createHostWorkspaceApi(
  connectionId: string,
  body: {
    clientRequestId: string;
    mode: "directory" | "worktree";
    cwd: string;
    title?: string;
    baseBranch?: string;
    branchName?: string;
    intakeMode?: "plain" | "conversational_dispatch";
    agent?: {
      provider?: string;
      model?: string | null;
      modeId?: string | null;
      thinkingOptionId?: string | null;
      title?: string | null;
      initialPrompt?: string;
      uploadIds?: string[];
    };
  },
): Promise<CreateWorkspaceResultDto> {
  return api.request<CreateWorkspaceResultDto>(`/api/connections/${encodeURIComponent(connectionId)}/workspaces`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function renameWorkspaceApi(connectionId: string, workspaceId: string, title: string | null): Promise<{ workspaceId: string; title: string | null }> {
  return api.request(`/api/connections/${encodeURIComponent(connectionId)}/workspaces/${encodeURIComponent(workspaceId)}`, {
    method: "PATCH",
    body: JSON.stringify({ title }),
  });
}

export function archiveWorkspaceApi(connectionId: string, workspaceId: string): Promise<WorkspaceArchiveResponseDto> {
  return api.request<WorkspaceArchiveResponseDto>(
    `/api/connections/${encodeURIComponent(connectionId)}/workspaces/${encodeURIComponent(workspaceId)}/archive`,
    { method: "POST", body: "{}" },
  );
}

export function undoWorkspaceArchiveApi(connectionId: string, workspaceId: string): Promise<{ ok: true; workspaceId: string }> {
  return api.request(
    `/api/connections/${encodeURIComponent(connectionId)}/workspaces/${encodeURIComponent(workspaceId)}/undo-archive`,
    { method: "POST", body: "{}" },
  );
}

export function inspectWorkspaceRecoveryApi(connectionId: string, workspaceId: string): Promise<WorkspaceRecoveryDto> {
  return api.request<WorkspaceRecoveryDto>(
    `/api/connections/${encodeURIComponent(connectionId)}/workspaces/${encodeURIComponent(workspaceId)}/recovery`,
  );
}

export function restoreWorkspaceApi(connectionId: string, workspaceId: string): Promise<{ ok: true; workspaceId: string }> {
  return api.request(
    `/api/connections/${encodeURIComponent(connectionId)}/workspaces/${encodeURIComponent(workspaceId)}/restore`,
    { method: "POST", body: "{}" },
  );
}

export function fetchDirectorySuggestionsApi(
  connectionId: string,
  options: { query: string; cwd?: string; workspaceId?: string; includeFiles?: boolean; includeDirectories?: boolean; limit?: number },
): Promise<DirectorySuggestionsResponseDto> {
  const params = new URLSearchParams({ query: options.query });
  if (options.cwd) params.set("cwd", options.cwd);
  if (options.workspaceId) params.set("workspaceId", options.workspaceId);
  if (options.includeFiles !== undefined) params.set("includeFiles", String(options.includeFiles));
  if (options.includeDirectories !== undefined) params.set("includeDirectories", String(options.includeDirectories));
  if (options.limit !== undefined) params.set("limit", String(options.limit));
  return api.request<DirectorySuggestionsResponseDto>(
    `/api/connections/${encodeURIComponent(connectionId)}/directories?${params.toString()}`,
  );
}

export function createFreeAgentApi(
  connectionId: string,
  workspaceId: string,
  body: {
    clientRequestId: string;
    provider: string;
    model?: string | null;
    modeId?: string | null;
    thinkingOptionId?: string | null;
    title?: string | null;
    initialPrompt?: string;
    uploadIds?: string[];
  },
): Promise<CreateFreeAgentResultDto> {
  return api.request<CreateFreeAgentResultDto>(
    `/api/connections/${encodeURIComponent(connectionId)}/workspaces/${encodeURIComponent(workspaceId)}/agents`,
    { method: "POST", body: JSON.stringify(body) },
  );
}

export function restoreFreeAgentApi(connectionId: string, agentId: string): Promise<RestoreAgentResultDto> {
  return api.request<RestoreAgentResultDto>(
    `/api/connections/${encodeURIComponent(connectionId)}/agents/${encodeURIComponent(agentId)}/restore`,
    { method: "POST", body: "{}" },
  );
}

export function fetchFreeAgentTimelineApi(
  connectionId: string,
  agentId: string,
  options: { direction: "tail" | "before" | "after"; cursor?: ChatCursor | null; limit?: number },
): Promise<FreeChatTimelineResponseDto> {
  const params = new URLSearchParams({ direction: options.direction, limit: String(options.limit ?? 32) });
  if (options.cursor) {
    params.set("epoch", options.cursor.epoch);
    params.set("seq", String(options.cursor.seq));
  }
  return api.request<FreeChatTimelineResponseDto>(
    `/api/connections/${encodeURIComponent(connectionId)}/agents/${encodeURIComponent(agentId)}/timeline?${params.toString()}`,
  );
}

export function freeAgentStreamPath(connectionId: string, agentId: string, cursor: ChatCursor | null): string {
  const base = `/api/connections/${encodeURIComponent(connectionId)}/agents/${encodeURIComponent(agentId)}/stream`;
  if (!cursor) return base;
  const params = new URLSearchParams({ afterEpoch: cursor.epoch, afterSeq: String(cursor.seq) });
  return `${base}?${params.toString()}`;
}

export function sendFreeAgentMessageApi(
  connectionId: string,
  agentId: string,
  body: {
    text: string;
    clientMessageId: string;
    activeTurnBehavior: "queue" | "steer";
    uploadIds?: string[];
    providerSwitch?: ProviderSwitchInputDto;
  },
): Promise<FreeChatSendResponseDto> {
  return api.request<FreeChatSendResponseDto>(
    `/api/connections/${encodeURIComponent(connectionId)}/agents/${encodeURIComponent(agentId)}/messages`,
    { method: "POST", body: JSON.stringify(body) },
  );
}

export function fetchFreeMessageStatusApi(
  connectionId: string,
  agentId: string,
  messageId: string,
): Promise<StageChatDeliveryStatusResponse> {
  return api.request<StageChatDeliveryStatusResponse>(
    `/api/connections/${encodeURIComponent(connectionId)}/agents/${encodeURIComponent(agentId)}/messages/${encodeURIComponent(messageId)}/status`,
  );
}

export function applyFreeAgentConfigApi(
  connectionId: string,
  agentId: string,
  body: { provider?: string; modelId?: string | null; modeId?: string | null; thinkingOptionId?: string | null },
): Promise<{ ok: true }> {
  return api.request(`/api/connections/${encodeURIComponent(connectionId)}/agents/${encodeURIComponent(agentId)}/config`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function uploadConnectionFileApi(connectionId: string, file: File): Promise<UploadedAttachmentReceiptDto> {
  const form = new FormData();
  form.append("file", file, file.name);
  return api.upload<UploadedAttachmentReceiptDto>(`/api/connections/${encodeURIComponent(connectionId)}/uploads`, form);
}

export type ControlTargetScope =
  | { kind: "free"; connectionId: string; agentId: string }
  | { kind: "task"; taskId: string; runId: string };

function scopeBase(scope: ControlTargetScope): string {
  return scope.kind === "free"
    ? `/api/connections/${encodeURIComponent(scope.connectionId)}/agents/${encodeURIComponent(scope.agentId)}`
    : `/api/tasks/${encodeURIComponent(scope.taskId)}/runs/${encodeURIComponent(scope.runId)}`;
}

export function cancelAgentApi(scope: ControlTargetScope): Promise<{ ok: true }> {
  return api.request(`${scopeBase(scope)}/cancel`, { method: "POST", body: "{}" });
}

export function fetchAgentQueueApi(scope: ControlTargetScope): Promise<AgentQueueResponseDto> {
  return api.request<AgentQueueResponseDto>(`${scopeBase(scope)}/queue`);
}

export function withdrawQueueItemApi(scope: ControlTargetScope, messageId: string): Promise<{ ok: true; withdrawn: boolean }> {
  return api.request(`${scopeBase(scope)}/queue/${encodeURIComponent(messageId)}`, { method: "DELETE" });
}

export function promoteQueueItemApi(scope: ControlTargetScope, messageId: string): Promise<{ ok: true; promoted: boolean }> {
  return api.request(`${scopeBase(scope)}/queue/${encodeURIComponent(messageId)}/promote`, { method: "POST", body: "{}" });
}

export function fetchAgentCommandsApi(scope: ControlTargetScope): Promise<AgentCommandsResponseDto> {
  return api.request<AgentCommandsResponseDto>(`${scopeBase(scope)}/commands`);
}

export function forkAgentApi(
  scope: ControlTargetScope,
  body: { clientRequestId: string; boundaryMessageId?: string; boundaryCursor?: ChatCursor; title?: string },
): Promise<ForkAgentResultDto> {
  return api.request<ForkAgentResultDto>(`${scopeBase(scope)}/fork`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function rewindAgentApi(
  scope: ControlTargetScope,
  body: { messageId: string; mode: RewindModeDto; confirmFiles?: boolean },
): Promise<RewindAgentResultDto> {
  return api.request<RewindAgentResultDto>(`${scopeBase(scope)}/rewind`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function fetchSubagentsApi(scope: ControlTargetScope): Promise<SubagentsListResponseDto> {
  return api.request<SubagentsListResponseDto>(`${scopeBase(scope)}/subagents`);
}

export function fetchSubagentTimelineApi(scope: ControlTargetScope, subagentId: string, limit = 32): Promise<SubagentTimelineResponseDto> {
  return api.request<SubagentTimelineResponseDto>(
    `${scopeBase(scope)}/subagents/${encodeURIComponent(subagentId)}/timeline?limit=${limit}`,
  );
}
