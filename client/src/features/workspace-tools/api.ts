import type {
  WorkspaceFileReadResponseDto,
  WorkspaceFileWriteRequestDto,
  WorkspaceFileWriteResponseDto,
  WorkspaceGitDiffResponseDto,
  WorkspaceToolsDiffMode,
  WorkspaceToolsStatusDto,
  WorkspaceTreeResponseDto,
} from "@shared/dto/workspace-tools";
import { api } from "@/lib/api";

function withQuery(base: string, params: Record<string, string | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") sp.set(k, v);
  }
  const qs = sp.toString();
  return qs ? `${base}?${qs}` : base;
}

export function fetchWorkspaceStatus(
  taskId: string,
  options?: { runId?: string | null; signal?: AbortSignal },
): Promise<WorkspaceToolsStatusDto> {
  return api.request<WorkspaceToolsStatusDto>(
    withQuery(`/api/tasks/${encodeURIComponent(taskId)}/workspace/status`, {
      runId: options?.runId,
    }),
    { signal: options?.signal },
  );
}

export function fetchWorkspaceTree(
  taskId: string,
  options: { path: string; showIgnored: boolean; runId?: string | null; signal?: AbortSignal },
): Promise<WorkspaceTreeResponseDto> {
  return api.request<WorkspaceTreeResponseDto>(
    withQuery(`/api/tasks/${encodeURIComponent(taskId)}/workspace/tree`, {
      path: options.path,
      showIgnored: options.showIgnored ? "1" : "0",
      runId: options.runId,
    }),
    { signal: options.signal },
  );
}

export function fetchWorkspaceFile(
  taskId: string,
  options: { path: string; runId?: string | null; signal?: AbortSignal },
): Promise<WorkspaceFileReadResponseDto> {
  return api.request<WorkspaceFileReadResponseDto>(
    withQuery(`/api/tasks/${encodeURIComponent(taskId)}/workspace/file`, {
      path: options.path,
      runId: options.runId,
    }),
    { signal: options.signal },
  );
}

export function saveWorkspaceFile(
  taskId: string,
  body: WorkspaceFileWriteRequestDto,
): Promise<WorkspaceFileWriteResponseDto> {
  return api.request<WorkspaceFileWriteResponseDto>(
    `/api/tasks/${encodeURIComponent(taskId)}/workspace/file`,
    {
      method: "PUT",
      body: JSON.stringify(body),
    },
  );
}

export function fetchWorkspaceGitDiff(
  taskId: string,
  options: {
    mode: WorkspaceToolsDiffMode;
    ignoreWhitespace: boolean;
    runId?: string | null;
    signal?: AbortSignal;
  },
): Promise<WorkspaceGitDiffResponseDto> {
  return api.request<WorkspaceGitDiffResponseDto>(
    withQuery(`/api/tasks/${encodeURIComponent(taskId)}/workspace/git/diff`, {
      mode: options.mode,
      ignoreWhitespace: options.ignoreWhitespace ? "1" : "0",
      runId: options.runId,
    }),
    { signal: options.signal },
  );
}
