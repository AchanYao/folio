import { useCallback, useEffect, useRef, useState } from "react";
import type { CurrentWorkspaceDto } from "@shared/dto/connection";
import type { WorkspaceToolsStatusDto } from "@shared/dto/workspace-tools";
import { resolveFileLinkToWorkspacePath } from "@shared/workspace-paths";
import type { FileLinkInfo } from "@/views/detail/sheet/renderers/file-link";
import { fetchWorkspaceStatus } from "./api";
import type { WorkspaceToolOpenRequest, WorkspaceToolTabId } from "./workspace-tools-overlay";

export type FileLinkFallbackReason =
  | "outside_workspace"
  | "git_dir"
  | "unavailable"
  | "unsupported";

export type OpenFileLinkHandler = (
  info: FileLinkInfo,
  onFallback: (reason: FileLinkFallbackReason) => void,
) => void;

const ABS_PATH_RE = /^(?:\/|[A-Za-z]:[\\/])/;

export function useWorkspaceToolsController({
  taskId,
  workspace,
  canOpen,
  isWebhook,
  supportsTerminal = !isWebhook,
  demo = false,
}: {
  taskId: string;
  workspace: CurrentWorkspaceDto | null;
  canOpen: boolean;
  isWebhook: boolean;
  supportsTerminal?: boolean;
  demo?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [initialTab, setInitialTab] = useState<WorkspaceToolTabId>("files");
  const [openRequest, setOpenRequest] = useState<WorkspaceToolOpenRequest | null>(null);
  const [cachedStatus, setCachedStatus] = useState<WorkspaceToolsStatusDto | null>(null);

  const tickRef = useRef(0);
  const statusRef = useRef<WorkspaceToolsStatusDto | null>(null);
  const scopeKey = `${taskId}:${workspace?.stageRunId ?? ""}`;
  const prevScopeRef = useRef(scopeKey);

  // Close & clear cached status when switching tasks or active stage run.
  useEffect(() => {
    if (prevScopeRef.current === scopeKey) return;
    prevScopeRef.current = scopeKey;
    setOpen(false);
    setOpenRequest(null);
    setCachedStatus(null);
    statusRef.current = null;
  }, [scopeKey]);

  const handleStatusLoaded = useCallback((next: WorkspaceToolsStatusDto) => {
    statusRef.current = next;
    setCachedStatus(next);
  }, []);

  const openOverlay = useCallback((tab: WorkspaceToolTabId = "files") => {
    if (!canOpen || !workspace) return;
    setOpenRequest(null);
    setInitialTab(tab);
    setOpen(true);
  }, [canOpen, workspace]);

  const closeOverlay = useCallback(() => {
    setOpen(false);
    setOpenRequest(null);
  }, []);

  const openFileLink = useCallback<OpenFileLinkHandler>((info, onFallback) => {
    if (!canOpen || !workspace) {
      onFallback(isWebhook ? "unsupported" : "unavailable");
      return;
    }

    const launchResolved = (relativePath: string) => {
      const tick = ++tickRef.current;
      setInitialTab("files");
      setOpenRequest({
        path: relativePath,
        lineStart: info.lineStart,
        lineEnd: info.lineEnd,
        source: "assistant",
        tick,
      });
      setOpen(true);
    };

    const mapAndLaunch = (rootPath: string | null | undefined) => {
      const resolved = resolveFileLinkToWorkspacePath(info.path, rootPath);
      if (resolved.ok) {
        launchResolved(resolved.relativePath);
        return;
      }
      if (resolved.reason === "git_dir") {
        onFallback("git_dir");
      } else {
        onFallback("outside_workspace");
      }
    };

    if (!ABS_PATH_RE.test(info.path)) {
      mapAndLaunch(null);
      return;
    }

    // A5: Absolute paths use authoritative `rootPath` from `GET status` (omitted when redacted).
    const cached = statusRef.current;
    if (cached && cached.stageRunId === workspace.stageRunId) {
      mapAndLaunch(cached.rootPath);
      return;
    }

    const expectedScope = scopeKey;
    void fetchWorkspaceStatus(taskId, { runId: workspace.stageRunId })
      .then((next) => {
        if (prevScopeRef.current !== expectedScope) return;
        statusRef.current = next;
        setCachedStatus(next);
        mapAndLaunch(next.rootPath);
      })
      .catch(() => {
        if (prevScopeRef.current !== expectedScope) return;
        onFallback("unavailable");
      });
  }, [canOpen, workspace, isWebhook, taskId, scopeKey]);

  return {
    open,
    canOpen: Boolean(canOpen && workspace),
    supportsTerminal: Boolean(supportsTerminal && !isWebhook && !demo),
    demo,
    workspaceUrl: workspace?.url ?? null,
    stageRunId: workspace?.stageRunId ?? null,
    connectionName: workspace?.connectionName ?? "",
    initialTab,
    openRequest,
    cachedStatus,
    openOverlay,
    closeOverlay,
    openFileLink,
    handleStatusLoaded,
  };
}
