import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  FileText,
  GitBranch,
  RefreshCw,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import type {
  WorkspaceFileReadResponseDto,
  WorkspaceGitDiffResponseDto,
  WorkspaceToolsDiffMode,
  WorkspaceToolsStatusDto,
  WorkspaceTreeEntryDto,
} from "@shared/dto/workspace-tools";
import { serializeContentForLineEnding } from "@shared/workspace-paths";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { notify } from "@/components/ui/feedback";
import { ApiError } from "@/lib/api";
import { errorText } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText } from "@/lib/messages";
import { copyPlainText } from "@/views/detail/sheet/renderers/code-block";
import {
  fetchWorkspaceFile,
  fetchWorkspaceGitDiff,
  fetchWorkspaceStatus,
  fetchWorkspaceTree,
  saveWorkspaceFile,
} from "./api";
import type { LineHighlightRange } from "./codemirror-editor";
import { WorkspaceFileEditorPane } from "./file-editor-pane";
import { WorkspaceFileTreePane, type FileGitMarker } from "./file-tree-pane";
import { WorkspaceGitDiffPane } from "./git-diff-pane";
import { ReviewOverlayExtensionPane, reviewOverlayTabId, useReviewOverlayExtensions } from "@/features/plugins/slot-hosts";

export type WorkspaceToolTabId = "files" | "diff" | "terminal";
type OverlayTabId = WorkspaceToolTabId | `ext:${string}`;

const LazyWorkspaceTerminalPane = lazy(() => import("./terminal/workspace-terminal-pane"));

export type WorkspaceToolOpenRequest = {
  path: string;
  lineStart: number | null;
  lineEnd: number | null;
  source: "assistant" | "diff";
  tick: number;
};

/** Data-driven tab registry — cleanly extensible for T7 terminal without rendering empty tabs. */
const WORKSPACE_TOOL_TABS: ReadonlyArray<{ id: WorkspaceToolTabId }> = [
  { id: "files" },
  { id: "diff" },
  { id: "terminal" },
];

type PendingDiscardAction =
  | { kind: "close" }
  | { kind: "tab"; tab: OverlayTabId }
  | { kind: "selectFile"; path: string; highlight?: LineHighlightRange | null; source?: "assistant" | "diff" }
  | { kind: "exitEdit" }
  | { kind: "refresh" };

type WriteAlertState =
  | { kind: "conflict"; detail: string }
  | { kind: "missing"; detail: string }
  | { kind: "unknown"; detail: string }
  | { kind: "error"; detail: string };

export default function WorkspaceToolsOverlay({
  taskId,
  stageRunId,
  connectionName,
  initialTab,
  openRequest,
  cachedStatus,
  supportsTerminal = true,
  demo = false,
  workspaceUrl = null,
  onStatusLoaded,
  onClose,
}: {
  taskId: string;
  stageRunId: string;
  connectionName: string;
  initialTab: WorkspaceToolTabId;
  openRequest: WorkspaceToolOpenRequest | null;
  cachedStatus: WorkspaceToolsStatusDto | null;
  supportsTerminal?: boolean;
  demo?: boolean;
  workspaceUrl?: string | null;
  onStatusLoaded: (status: WorkspaceToolsStatusDto) => void;
  onClose: () => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const canShowTerminal = supportsTerminal && !demo;
  const visibleTabs = useMemo(
    () => WORKSPACE_TOOL_TABS.filter((tab) => tab.id !== "terminal" || canShowTerminal),
    [canShowTerminal],
  );
  const [activeTab, setActiveTab] = useState<OverlayTabId>(() =>
    initialTab === "terminal" && !canShowTerminal ? "files" : initialTab,
  );
  const [terminalRefreshTick, setTerminalRefreshTick] = useState(0);
  const extTabs = useReviewOverlayExtensions();
  useEffect(() => {
    if (activeTab === "terminal" && !canShowTerminal) setActiveTab("files");
    else if (activeTab.startsWith("ext:") && !extTabs.some((ext) => reviewOverlayTabId(ext.id) === activeTab)) setActiveTab("files");
  }, [activeTab, canShowTerminal, extTabs]);
  const [mobileFilesView, setMobileFilesView] = useState<"tree" | "code">("tree");
  const [status, setStatus] = useState<WorkspaceToolsStatusDto | null>(cachedStatus);

  // Tree state
  const [nodesByDir, setNodesByDir] = useState<Map<string, WorkspaceTreeEntryDto[]>>(() => new Map());
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(() => new Set());
  const [rootLoading, setRootLoading] = useState(false);
  const [rootError, setRootError] = useState<DisplayText | null>(null);
  const [ignoredHiddenCount, setIgnoredHiddenCount] = useState(0);
  const [showIgnored, setShowIgnored] = useState(false);
  const [treeFilter, setTreeFilter] = useState("");

  // File & editor state
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [fileData, setFileData] = useState<WorkspaceFileReadResponseDto | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<DisplayText | null>(null);
  const [editing, setEditing] = useState(false);
  const [draftDoc, setDraftDoc] = useState("");
  const [saving, setSaving] = useState(false);
  const [writeAlert, setWriteAlert] = useState<WriteAlertState | null>(null);
  const [copiedDraft, setCopiedDraft] = useState(false);
  const [pendingDiscard, setPendingDiscard] = useState<PendingDiscardAction | null>(null);
  const [highlightRange, setHighlightRange] = useState<LineHighlightRange | null>(null);
  const [highlightSource, setHighlightSource] = useState<"assistant" | "diff" | null>(null);
  const [locateTick, setLocateTick] = useState(0);

  // Diff state
  const [diffMode, setDiffMode] = useState<WorkspaceToolsDiffMode>("uncommitted");
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
  const [diffData, setDiffData] = useState<WorkspaceGitDiffResponseDto | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<DisplayText | null>(null);
  const [uncommittedCount, setUncommittedCount] = useState<number>(0);

  // Monotonic request sequences prevent stale out-of-order overwrites.
  const statusSeqRef = useRef(0);
  const treeEpochRef = useRef(0);
  const dirSeqMapRef = useRef<Map<string, number>>(new Map());
  const fileSeqRef = useRef(0);
  const diffSeqRef = useRef(0);
  const appliedOpenTickRef = useRef(0);
  const onStatusLoadedRef = useRef(onStatusLoaded);
  useEffect(() => { onStatusLoadedRef.current = onStatusLoaded; }, [onStatusLoaded]);

  const effectiveLineEnding: "lf" | "crlf" = fileData?.lineEnding === "crlf" ? "crlf" : "lf";
  const serializedDraft = useMemo(
    () => serializeContentForLineEnding(draftDoc, effectiveLineEnding),
    [draftDoc, effectiveLineEnding],
  );
  const isDirty = editing
    && fileData?.kind === "text"
    && fileData.content !== null
    && serializedDraft !== fileData.content;

  const gitMarkers = useMemo(() => {
    const map = new Map<string, FileGitMarker>();
    for (const file of diffData?.files ?? []) {
      if (!file.workspaceRelativePath) continue;
      map.set(file.workspaceRelativePath, file.isNew ? "A" : file.isDeleted ? "D" : "M");
    }
    return map;
  }, [diffData]);

  const loadStatus = useCallback(async () => {
    const seq = ++statusSeqRef.current;
    try {
      const next = await fetchWorkspaceStatus(taskId, { runId: stageRunId });
      if (seq !== statusSeqRef.current) return;
      setStatus(next);
      onStatusLoadedRef.current(next);
    } catch {
      /* surfaced by tree/diff error states */
    }
  }, [taskId, stageRunId]);

  const loadDirectory = useCallback(async (dirPath: string, nextShowIgnored: boolean) => {
    const isRoot = dirPath === ".";
    const epoch = isRoot ? ++treeEpochRef.current : treeEpochRef.current;
    if (isRoot) {
      dirSeqMapRef.current.clear();
      setLoadingDirs(new Set());
      setRootLoading(true);
      setRootError(null);
    } else {
      setLoadingDirs((prev) => new Set(prev).add(dirPath));
    }
    const dirSeq = (dirSeqMapRef.current.get(dirPath) ?? 0) + 1;
    dirSeqMapRef.current.set(dirPath, dirSeq);
    const isCurrent = () =>
      epoch === treeEpochRef.current && dirSeqMapRef.current.get(dirPath) === dirSeq;
    try {
      const res = await fetchWorkspaceTree(taskId, {
        path: dirPath,
        showIgnored: nextShowIgnored,
        runId: stageRunId,
      });
      if (!isCurrent()) return;
      setNodesByDir((prev) => {
        const next = isRoot ? new Map<string, WorkspaceTreeEntryDto[]>() : new Map(prev);
        next.set(dirPath, res.entries);
        return next;
      });
      if (isRoot) {
        setIgnoredHiddenCount(res.ignoredHiddenCount);
      }
    } catch (err) {
      if (!isCurrent()) return;
      if (isRoot) {
        setRootError(errorText(err));
      }
    } finally {
      if (isCurrent()) {
        if (isRoot) {
          setRootLoading(false);
        } else {
          setLoadingDirs((prev) => {
            const next = new Set(prev);
            next.delete(dirPath);
            return next;
          });
        }
      }
    }
  }, [taskId, stageRunId]);

  const loadFile = useCallback(async (
    relPath: string,
    options?: { highlight?: LineHighlightRange | null; source?: "assistant" | "diff" | null },
  ) => {
    const seq = ++fileSeqRef.current;
    setSelectedPath(relPath);
    setFileLoading(true);
    setFileError(null);
    setEditing(false);
    setSaving(false);
    setWriteAlert(null);
    setPendingDiscard(null);
    setMobileFilesView("code");
    if (options?.highlight !== undefined) {
      setHighlightRange(options.highlight);
      setHighlightSource(options.source ?? null);
      setLocateTick((n) => n + 1);
    }
    try {
      const res = await fetchWorkspaceFile(taskId, { path: relPath, runId: stageRunId });
      if (seq !== fileSeqRef.current) return;
      setFileData(res);
      setDraftDoc((res.content ?? "").replace(/\r\n/g, "\n"));
    } catch (err) {
      if (seq !== fileSeqRef.current) return;
      setFileData(null);
      setFileError(errorText(err));
    } finally {
      if (seq === fileSeqRef.current) setFileLoading(false);
    }
  }, [taskId, stageRunId]);

  const loadDiff = useCallback(async (mode: WorkspaceToolsDiffMode, nextIgnoreWs: boolean) => {
    const seq = ++diffSeqRef.current;
    setDiffLoading(true);
    setDiffError(null);
    try {
      const res = await fetchWorkspaceGitDiff(taskId, {
        mode,
        ignoreWhitespace: nextIgnoreWs,
        runId: stageRunId,
      });
      if (seq !== diffSeqRef.current) return;
      setDiffData(res);
      setStatus(res.status);
      onStatusLoadedRef.current(res.status);
      if (mode === "uncommitted") {
        setUncommittedCount(res.files.length);
      }
    } catch (err) {
      if (seq !== diffSeqRef.current) return;
      setDiffError(errorText(err));
    } finally {
      if (seq === diffSeqRef.current) setDiffLoading(false);
    }
  }, [taskId, stageRunId]);

  // Initial load on mount / taskId / stageRunId change (no `t` or `language` deps!).
  useEffect(() => {
    const statusSeq = ++statusSeqRef.current;
    const treeEpoch = ++treeEpochRef.current;
    dirSeqMapRef.current.clear();
    const rootSeq = 1;
    dirSeqMapRef.current.set(".", rootSeq);
    const diffSeq = ++diffSeqRef.current;
    setLoadingDirs(new Set());
    setRootLoading(true);
    setRootError(null);
    setDiffLoading(true);
    setDiffError(null);

    void fetchWorkspaceStatus(taskId, { runId: stageRunId }).then((next) => {
      if (statusSeq !== statusSeqRef.current) return;
      setStatus(next);
      onStatusLoadedRef.current(next);
    }).catch(() => undefined);

    void fetchWorkspaceTree(taskId, { path: ".", showIgnored: false, runId: stageRunId }).then((res) => {
      if (treeEpoch !== treeEpochRef.current || dirSeqMapRef.current.get(".") !== rootSeq) return;
      setNodesByDir(new Map([[".", res.entries]]));
      setIgnoredHiddenCount(res.ignoredHiddenCount);
      setExpandedDirs(new Set());
      setRootLoading(false);
    }).catch((err: unknown) => {
      if (treeEpoch !== treeEpochRef.current || dirSeqMapRef.current.get(".") !== rootSeq) return;
      setRootError(errorText(err));
      setRootLoading(false);
    });

    void fetchWorkspaceGitDiff(taskId, { mode: "uncommitted", ignoreWhitespace: false, runId: stageRunId }).then((res) => {
      if (diffSeq !== diffSeqRef.current) return;
      setDiffData(res);
      setUncommittedCount(res.files.length);
      setStatus(res.status);
      onStatusLoadedRef.current(res.status);
      setDiffLoading(false);
    }).catch((err: unknown) => {
      if (diffSeq !== diffSeqRef.current) return;
      setDiffError(errorText(err));
      setDiffLoading(false);
    });
  }, [taskId, stageRunId]);

  // Apply targeted file open request (from T1 assistant file link).
  useEffect(() => {
    if (!openRequest || openRequest.tick === appliedOpenTickRef.current) return;
    appliedOpenTickRef.current = openRequest.tick;
    setActiveTab("files");
    setMobileFilesView("code");
    const range: LineHighlightRange | null = openRequest.lineStart !== null
      ? { start: openRequest.lineStart, end: openRequest.lineEnd ?? openRequest.lineStart }
      : null;
    const seq = ++fileSeqRef.current;
    setSelectedPath(openRequest.path);
    setFileLoading(true);
    setFileError(null);
    setEditing(false);
    setSaving(false);
    setWriteAlert(null);
    setPendingDiscard(null);
    setHighlightRange(range);
    setHighlightSource(openRequest.source);
    setLocateTick((n) => n + 1);
    void fetchWorkspaceFile(taskId, { path: openRequest.path, runId: stageRunId }).then((res) => {
      if (seq !== fileSeqRef.current) return;
      setFileData(res);
      setDraftDoc((res.content ?? "").replace(/\r\n/g, "\n"));
      setFileLoading(false);
    }).catch((err: unknown) => {
      if (seq !== fileSeqRef.current) return;
      setFileData(null);
      setFileError(errorText(err));
      setFileLoading(false);
    });
  }, [openRequest, taskId, stageRunId]);

  const executeAction = useCallback((action: PendingDiscardAction) => {
    setPendingDiscard(null);
    if (action.kind === "close") {
      onClose();
      return;
    }
    if (action.kind === "tab") {
      setEditing(false);
      setWriteAlert(null);
      setActiveTab(action.tab);
      if (
        action.tab === "diff"
        && !diffLoading
        && !diffError
        && (!diffData || diffData.mode !== diffMode || diffData.ignoreWhitespace !== ignoreWhitespace)
      ) {
        void loadDiff(diffMode, ignoreWhitespace);
      }
      return;
    }
    if (action.kind === "selectFile") {
      void loadFile(action.path, {
        highlight: action.highlight ?? null,
        source: action.source ?? null,
      });
      return;
    }
    if (action.kind === "exitEdit") {
      setEditing(false);
      setWriteAlert(null);
      setDraftDoc((fileData?.content ?? "").replace(/\r\n/g, "\n"));
      return;
    }
    if (action.kind === "refresh") {
      void loadStatus();
      void loadDirectory(".", showIgnored);
      setExpandedDirs(new Set());
      if (selectedPath) void loadFile(selectedPath);
      void loadDiff(diffMode, ignoreWhitespace);
      setTerminalRefreshTick((n) => n + 1);
    }
  }, [onClose, loadDiff, diffMode, ignoreWhitespace, diffLoading, diffError, diffData, loadFile, fileData?.content, loadStatus, loadDirectory, showIgnored, selectedPath]);

  const guardDirty = useCallback((action: PendingDiscardAction) => {
    if (isDirty) {
      setPendingDiscard(action);
      return;
    }
    executeAction(action);
  }, [isDirty, executeAction]);

  // Esc closes overlay (with IME composition guard + dirty confirmation).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (event.isComposing || event.keyCode === 229) return;
      if (document.querySelector(".bootstrap-picker-capsule")) return;
      const targetEl = event.target instanceof Element ? event.target : null;
      const activeEl = document.activeElement instanceof Element ? document.activeElement : null;
      if (activeTab === "terminal" && (targetEl?.closest('[data-ws-terminal-viewport="true"]') || activeEl?.closest('[data-ws-terminal-viewport="true"]'))) return;
      event.preventDefault();
      event.stopPropagation();
      guardDirty({ kind: "close" });
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [guardDirty, activeTab]);

  const handleToggleDir = useCallback((dirPath: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) {
        next.delete(dirPath);
      } else {
        next.add(dirPath);
        if (!nodesByDir.has(dirPath)) {
          void loadDirectory(dirPath, showIgnored);
        }
      }
      return next;
    });
  }, [nodesByDir, loadDirectory, showIgnored]);

  const handleToggleShowIgnored = useCallback(() => {
    const next = !showIgnored;
    setShowIgnored(next);
    setExpandedDirs(new Set());
    void loadDirectory(".", next);
  }, [showIgnored, loadDirectory]);

  const handleSave = useCallback(async () => {
    if (!editing || !fileData || fileData.kind !== "text" || !fileData.editable || !fileData.revision || saving || !isDirty) {
      return;
    }
    const seq = fileSeqRef.current;
    const targetPath = fileData.path;
    setSaving(true);
    setWriteAlert(null);
    const contentToSave = serializeContentForLineEnding(draftDoc, effectiveLineEnding);
    try {
      const written = await saveWorkspaceFile(taskId, {
        path: targetPath,
        content: contentToSave,
        expectedModifiedAt: fileData.modifiedAt,
        expectedRevision: fileData.revision,
        expectedRunId: fileData.stageRunId || stageRunId,
      });
      if (seq !== fileSeqRef.current) return;
      const nextRevision = typeof written.revision === "string" && written.revision.trim() ? written.revision : null;
      setFileData((prev) => {
        if (!prev || prev.path !== targetPath) return prev;
        return {
          ...prev,
          content: contentToSave,
          modifiedAt: written.modifiedAt,
          revision: nextRevision,
          size: written.size,
          ...(nextRevision === null ? { editable: false, nonEditableReason: "missing_revision" as const } : {}),
        };
      });
      if (nextRevision === null) {
        setEditing(false);
      }
      notify(message("wsToolsSavedNotice"));
      void loadDiff(diffMode, ignoreWhitespace);
    } catch (err) {
      if (seq !== fileSeqRef.current) return;
      if (err instanceof ApiError) {
        const msg = display(err.displayText, language);
        if (err.code === "file_conflict") {
          setWriteAlert({ kind: "conflict", detail: msg });
        } else if (err.code === "file_missing") {
          setWriteAlert({ kind: "missing", detail: msg });
        } else if (err.code === "write_outcome_unknown") {
          setWriteAlert({ kind: "unknown", detail: msg });
        } else {
          setWriteAlert({ kind: "error", detail: msg });
        }
      } else {
        setWriteAlert({ kind: "error", detail: display(errorText(err), language) });
      }
    } finally {
      if (seq === fileSeqRef.current) setSaving(false);
    }
  }, [editing, fileData, saving, isDirty, draftDoc, effectiveLineEnding, taskId, stageRunId, loadDiff, diffMode, ignoreWhitespace, language]);

  // A10: Reload remote file to verify whether an unknown-outcome write actually landed.
  const handleVerifyUnknownWrite = useCallback(async () => {
    if (!fileData) return;
    const seq = fileSeqRef.current;
    const targetPath = fileData.path;
    const expected = serializeContentForLineEnding(draftDoc, effectiveLineEnding);
    setSaving(true);
    try {
      const remote = await fetchWorkspaceFile(taskId, { path: targetPath, runId: stageRunId });
      if (seq !== fileSeqRef.current) return;
      if (remote.kind === "text" && remote.content === expected) {
        setFileData((prev) => (prev && prev.path === targetPath ? remote : prev));
        if (!remote.editable || !remote.revision) {
          setEditing(false);
        }
        setWriteAlert(null);
        notify(message("wsToolsUnknownVerifiedSaved"));
        void loadDiff(diffMode, ignoreWhitespace);
      } else {
        setWriteAlert({ kind: "conflict", detail: t("wsToolsConflictBanner") });
      }
    } catch (err) {
      if (seq !== fileSeqRef.current) return;
      setWriteAlert({ kind: "error", detail: display(errorText(err), language) });
    } finally {
      if (seq === fileSeqRef.current) setSaving(false);
    }
  }, [fileData, taskId, stageRunId, draftDoc, effectiveLineEnding, loadDiff, diffMode, ignoreWhitespace, t, language]);

  const handleCopyDraft = useCallback(() => {
    const textToCopy = serializeContentForLineEnding(draftDoc, effectiveLineEnding);
    void copyPlainText(textToCopy).then((ok) => {
      if (!ok) return;
      setCopiedDraft(true);
      window.setTimeout(() => setCopiedDraft(false), 2000);
    });
  }, [draftDoc, effectiveLineEnding]);

  const handleOpenFromDiff = useCallback((workspaceRelativePath: string, line: number | null) => {
    const range: LineHighlightRange | null = line !== null && line > 0 ? { start: line, end: line } : null;
    setActiveTab("files");
    setMobileFilesView("code");
    void loadFile(workspaceRelativePath, { highlight: range, source: "diff" });
  }, [loadFile]);

  return (
    <div
      className="ws-tools-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t("wsToolsOverlayTitle")}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) guardDirty({ kind: "close" });
      }}
    >
      <div className="ws-tools-shell" data-tab={activeTab} data-mobile-files-view={mobileFilesView}>
        <header className="ws-tools-header">
          <div className="ws-tools-header-left">
            <div className="ws-tools-seg ws-tools-tabs" role="tablist" aria-label={t("wsToolsOverlayTitle")}>
              {visibleTabs.map((tab) => {
                const selected = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className="ws-tools-seg-btn"
                    onClick={() => {
                      if (tab.id !== activeTab) guardDirty({ kind: "tab", tab: tab.id });
                    }}
                  >
                    {tab.id === "files" ? <FileText size={14} aria-hidden="true" /> : tab.id === "diff" ? <GitBranch size={14} aria-hidden="true" /> : <TerminalIcon size={14} aria-hidden="true" />}
                    <span>{tab.id === "files" ? t("wsToolsTabFiles") : tab.id === "diff" ? t("wsToolsTabDiff") : t("wsToolsTabTerminal")}</span>
                    {tab.id === "diff" && uncommittedCount > 0 ? (
                      <span className="ws-tools-tab-count">{uncommittedCount}</span>
                    ) : null}
                  </button>
                );
              })}
              {extTabs.map((ext) => {
                const tabId = reviewOverlayTabId(ext.id);
                return (
                  <button key={tabId} type="button" role="tab" aria-selected={activeTab === tabId} className="ws-tools-seg-btn" data-slot-id="sheet.reviewOverlay" onClick={() => { if (tabId !== activeTab) guardDirty({ kind: "tab", tab: tabId }); }}>
                    <span>{ext.label}</span>
                    {ext.badge !== undefined ? <span className="ws-tools-tab-count">{ext.badge}</span> : null}
                  </button>
                );
              })}
            </div>

            <div className="ws-tools-meta">
              {status?.cwdDisplay ? <strong className="ws-tools-cwd">{status.cwdDisplay}</strong> : null}
              {status?.isWorktree ? <Badge tone="neutral">{t("wsToolsWorktreeBadge")}</Badge> : null}
              <span className="ws-tools-meta-sub">
                {status?.branch && status.branch !== status.cwdDisplay ? `${status.branch} · ` : ""}
                {status?.connectionName || connectionName}
              </span>
            </div>
          </div>

          <div className="ws-tools-header-right">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="ws-tools-icon-btn"
              title={t("wsToolsRefresh")}
              aria-label={t("wsToolsRefresh")}
              onClick={() => guardDirty({ kind: "refresh" })}
            >
              <RefreshCw size={14} aria-hidden="true" />
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="ws-tools-close-btn"
              onClick={() => guardDirty({ kind: "close" })}
            >
              <X size={14} aria-hidden="true" />
              <span className="ws-tools-close-label">{t("wsToolsClose")}</span>
              <kbd className="shortcut-kbd ws-tools-kbd-hide-mob">Esc</kbd>
            </Button>
          </div>
        </header>

        {pendingDiscard ? (
          <div className="ws-tools-discard-bar" role="alert">
            <span>{t("wsToolsDiscardPrompt")}</span>
            <div className="ws-tools-banner-actions">
              <Button type="button" size="sm" variant="outline" onClick={() => setPendingDiscard(null)}>
                {t("wsToolsDiscardKeep")}
              </Button>
              <Button type="button" size="sm" variant="danger" onClick={() => executeAction(pendingDiscard)}>
                {t("wsToolsDiscardConfirm")}
              </Button>
            </div>
          </div>
        ) : null}

        {writeAlert ? (
          <div
            className={`ws-tools-inline-banner ${writeAlert.kind === "unknown" ? "ws-tools-banner-warning" : "ws-tools-banner-danger"}`}
            role="alert"
          >
            <div className="ws-tools-banner-copy">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>
                {writeAlert.kind === "conflict"
                  ? t("wsToolsConflictBanner")
                  : writeAlert.kind === "missing"
                    ? t("wsToolsFileMissingBanner")
                    : writeAlert.kind === "unknown"
                      ? t("wsToolsUnknownOutcomeBanner")
                      : writeAlert.detail}
              </span>
            </div>
            <div className="ws-tools-banner-actions">
              <Button type="button" size="sm" variant="outline" onClick={handleCopyDraft}>
                {copiedDraft ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                <span>{copiedDraft ? t("wsToolsDraftCopied") : t("wsToolsCopyDraftButton")}</span>
              </Button>
              {writeAlert.kind === "unknown" ? (
                <Button type="button" size="sm" variant="default" disabled={saving} onClick={() => void handleVerifyUnknownWrite()}>
                  {t("wsToolsVerifyRemoteButton")}
                </Button>
              ) : selectedPath ? (
                <Button type="button" size="sm" variant="danger" disabled={saving} onClick={() => void loadFile(selectedPath)}>
                  {t("wsToolsReloadRemoteButton")}
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}

        <div className="ws-tools-main">
          {activeTab === "files" ? (
            <div className="ws-tools-files-layout">
              <WorkspaceFileTreePane
                nodesByDir={nodesByDir}
                expandedDirs={expandedDirs}
                loadingDirs={loadingDirs}
                rootLoading={rootLoading}
                rootError={rootError ? display(rootError, language) : null}
                selectedPath={selectedPath}
                filter={treeFilter}
                showIgnored={showIgnored}
                ignoredHiddenCount={ignoredHiddenCount}
                gitMarkers={gitMarkers}
                onFilterChange={setTreeFilter}
                onToggleShowIgnored={handleToggleShowIgnored}
                onToggleDir={handleToggleDir}
                onSelectFile={(path) => {
                  if (path === selectedPath) {
                    setMobileFilesView("code");
                    return;
                  }
                  guardDirty({ kind: "selectFile", path, highlight: null, source: undefined });
                }}
                onRetryRoot={() => void loadDirectory(".", showIgnored)}
              />

              <WorkspaceFileEditorPane
                selectedPath={selectedPath}
                fileData={fileData}
                fileLoading={fileLoading}
                fileError={fileError}
                editing={editing}
                draftDoc={draftDoc}
                isDirty={isDirty}
                saving={saving}
                mobileFilesView={mobileFilesView}
                highlightRange={highlightRange}
                highlightSource={highlightSource}
                locateTick={locateTick}
                onToggleMobileView={() => setMobileFilesView((v) => (v === "tree" ? "code" : "tree"))}
                onStartEdit={() => { setEditing(true); setWriteAlert(null); }}
                onExitEdit={() => guardDirty({ kind: "exitEdit" })}
                onSave={() => void handleSave()}
                onChangeDraft={setDraftDoc}
                onClearHighlight={() => { setHighlightRange(null); setHighlightSource(null); }}
                onRetry={() => { if (selectedPath) void loadFile(selectedPath); }}
              />
            </div>
          ) : activeTab === "diff" ? (
            <WorkspaceGitDiffPane
              status={status}
              diff={diffData}
              mode={diffMode}
              ignoreWhitespace={ignoreWhitespace}
              loading={diffLoading}
              error={diffError ? display(diffError, language) : null}
              onModeChange={(next) => {
                setDiffMode(next);
                void loadDiff(next, ignoreWhitespace);
              }}
              onToggleIgnoreWhitespace={() => {
                const next = !ignoreWhitespace;
                setIgnoreWhitespace(next);
                void loadDiff(diffMode, next);
              }}
              onOpenFileAtLine={handleOpenFromDiff}
              onRetry={() => void loadDiff(diffMode, ignoreWhitespace)}
            />
          ) : activeTab === "terminal" && canShowTerminal ? (
            <Suspense fallback={<div className="ws-tools-center-guard"><p className="ws-tools-guard-title">{t("wsTerminalLoading")}</p></div>}>
              <LazyWorkspaceTerminalPane taskId={taskId} stageRunId={stageRunId} workspaceUrl={workspaceUrl} refreshTick={terminalRefreshTick} />
            </Suspense>
          ) : (
            <ReviewOverlayExtensionPane tabId={activeTab} context={{ taskId, stageRunId, connectionName: status?.connectionName || connectionName, cwdDisplay: status?.cwdDisplay ?? null, branch: status?.branch ?? null, isWorktree: status?.isWorktree ?? false }} />
          )}
        </div>
      </div>
    </div>
  );
}
