import { useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Code2, GitBranch, Loader2 } from "lucide-react";
import type {
  WorkspaceDiffFileDto,
  WorkspaceDiffHunkDto,
  WorkspaceGitDiffResponseDto,
  WorkspaceToolsDiffMode,
  WorkspaceToolsStatusDto,
} from "@shared/dto/workspace-tools";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useTranslator } from "@/lib/language";

type NumberedDiffRow = {
  key: string;
  type: "add" | "remove" | "context" | "header";
  oldLine: number | null;
  newLine: number | null;
  jumpLine: number | null;
  content: string;
};

function fileStatusMarker(file: WorkspaceDiffFileDto): "A" | "D" | "M" {
  if (file.isNew) return "A";
  if (file.isDeleted) return "D";
  return "M";
}

function splitFileDisplay(filePath: string): { name: string; dir: string } {
  const idx = filePath.lastIndexOf("/");
  if (idx < 0) return { name: filePath, dir: "" };
  return { name: filePath.slice(idx + 1), dir: `${filePath.slice(0, idx + 1)}` };
}

function numberHunkRows(hunk: WorkspaceDiffHunkDto, hunkIndex: number): NumberedDiffRow[] {
  const rows: NumberedDiffRow[] = [];
  let oldNum = hunk.oldStart;
  let newNum = hunk.newStart;
  for (let i = 0; i < hunk.lines.length; i += 1) {
    const line = hunk.lines[i]!;
    if (line.type === "header") {
      rows.push({
        key: `${hunkIndex}:h:${i}`,
        type: "header",
        oldLine: null,
        newLine: null,
        jumpLine: Math.max(1, hunk.newStart),
        content: line.content,
      });
    } else if (line.type === "add") {
      rows.push({
        key: `${hunkIndex}:a:${i}`,
        type: "add",
        oldLine: null,
        newLine: newNum,
        jumpLine: newNum,
        content: line.content,
      });
      newNum += 1;
    } else if (line.type === "remove") {
      rows.push({
        key: `${hunkIndex}:r:${i}`,
        type: "remove",
        oldLine: oldNum,
        newLine: null,
        jumpLine: Math.max(1, newNum),
        content: line.content,
      });
      oldNum += 1;
    } else {
      rows.push({
        key: `${hunkIndex}:c:${i}`,
        type: "context",
        oldLine: oldNum,
        newLine: newNum,
        jumpLine: newNum,
        content: line.content,
      });
      oldNum += 1;
      newNum += 1;
    }
  }
  return rows;
}

export function WorkspaceGitDiffPane({
  status,
  diff,
  mode,
  ignoreWhitespace,
  loading,
  error,
  onModeChange,
  onToggleIgnoreWhitespace,
  onOpenFileAtLine,
  onRetry,
}: {
  status: WorkspaceToolsStatusDto | null;
  diff: WorkspaceGitDiffResponseDto | null;
  mode: WorkspaceToolsDiffMode;
  ignoreWhitespace: boolean;
  loading: boolean;
  error: string | null;
  onModeChange: (next: WorkspaceToolsDiffMode) => void;
  onToggleIgnoreWhitespace: () => void;
  onOpenFileAtLine: (workspaceRelativePath: string, line: number | null) => void;
  onRetry: () => void;
}) {
  const t = useTranslator();
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [collapsedFiles, setCollapsedFiles] = useState<ReadonlySet<string>>(() => new Set());
  const [mobileView, setMobileView] = useState<"list" | "diff">("list");
  const cardRefs = useRef<Map<string, HTMLElement>>(new Map());

  const effectiveStatus = diff?.status ?? status;
  const files = useMemo(() => diff?.files ?? [], [diff?.files]);
  const totals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const file of files) {
      additions += file.additions;
      deletions += file.deletions;
    }
    return { additions, deletions };
  }, [files]);

  const baseLabel = effectiveStatus?.baseRef
    ? t("wsToolsDiffModeBase", effectiveStatus.baseRef)
    : t("wsToolsDiffModeBaseDefault");

  const toggleCollapse = (filePath: string) => {
    setCollapsedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(filePath)) next.delete(filePath);
      else next.add(filePath);
      return next;
    });
  };

  const scrollToFile = (filePath: string) => {
    setSelectedFilePath(filePath);
    setCollapsedFiles((prev) => {
      if (!prev.has(filePath)) return prev;
      const next = new Set(prev);
      next.delete(filePath);
      return next;
    });
    setMobileView("diff");
    window.requestAnimationFrame(() => {
      cardRefs.current.get(filePath)?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  };

  if (effectiveStatus && !effectiveStatus.isGit) {
    return (
      <div className="ws-tools-center-guard">
        <GitBranch size={22} aria-hidden="true" className="ws-tools-guard-icon" />
        <p className="ws-tools-guard-title">{t("wsToolsNotGitEmpty")}</p>
      </div>
    );
  }

  return (
    <div className="ws-tools-diff-shell" data-mobile-diff-view={mobileView}>
      <div className="ws-tools-diff-topbar">
        <div className="ws-tools-diff-branch-meta">
          {effectiveStatus?.branch ? (
            <span className="ws-tools-branch-name">{effectiveStatus.branch}</span>
          ) : null}
          {effectiveStatus?.isWorktree ? (
            <Badge tone="neutral">{t("wsToolsWorktreeBadge")}</Badge>
          ) : null}
          {effectiveStatus?.aheadBehind ? (
            <span className="ws-tools-ahead-behind">
              ↑{effectiveStatus.aheadBehind.ahead} ↓{effectiveStatus.aheadBehind.behind}
            </span>
          ) : null}
          <span className="ws-tools-diff-totals">
            {t("wsToolsDiffFileCount", files.length)}
            {" · "}
            <span className="ws-tools-stat-add">+{totals.additions}</span>
            {" "}
            <span className="ws-tools-stat-del">-{totals.deletions}</span>
          </span>
        </div>

        <div className="ws-tools-diff-controls">
          <div className="ws-tools-seg" role="group" aria-label={t("wsToolsTabDiff")}>
            {(
              [
                { id: "uncommitted", label: t("wsToolsDiffModeUncommitted") },
                { id: "base", label: baseLabel },
                { id: "all", label: t("wsToolsDiffModeAll") },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                className="ws-tools-seg-btn"
                aria-pressed={mode === opt.id}
                onClick={() => onModeChange(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <Button
            type="button"
            size="sm"
            variant={ignoreWhitespace ? "default" : "outline"}
            aria-pressed={ignoreWhitespace}
            onClick={onToggleIgnoreWhitespace}
          >
            {t("wsToolsDiffIgnoreWhitespace")}
          </Button>

          <div className="ws-tools-seg ws-tools-mobile-only" role="group" aria-label={t("wsToolsTabDiff")}>
            <button
              type="button"
              className="ws-tools-seg-btn"
              aria-pressed={mobileView === "list"}
              onClick={() => setMobileView("list")}
            >
              {t("wsToolsMobileListBtn")}
            </button>
            <button
              type="button"
              className="ws-tools-seg-btn"
              aria-pressed={mobileView === "diff"}
              onClick={() => setMobileView("diff")}
            >
              {t("wsToolsMobileDiffBtn")}
            </button>
          </div>
        </div>
      </div>

      {diff?.diffTooLarge ? (
        <div className="ws-tools-inline-banner ws-tools-banner-warning" role="status">
          <span>{t("wsToolsDiffTooLargeBanner")}</span>
        </div>
      ) : null}

      {error || diff?.errorMessage ? (
        <div className="ws-tools-inline-banner ws-tools-banner-danger" role="alert">
          <span>{error ?? diff?.errorMessage}</span>
          {error ? (
            <Button type="button" size="sm" variant="outline" onClick={onRetry}>
              {t("wsToolsRetry")}
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="ws-tools-diff-body">
        {/* D1=o2 / D2=o2: Read-only changed files list fills full height (no commit form/UI). */}
        <aside className="ws-tools-sidebar ws-tools-diff-list" aria-label={t("wsToolsMobileListBtn")}>
          <div className="ws-tools-diff-list-scroll">
            {loading && files.length === 0 ? (
              <div className="ws-tools-empty-inline">
                <Loader2 size={15} aria-hidden="true" className="ws-tools-spin" />
                <span>{t("wsToolsLoading")}</span>
              </div>
            ) : files.length === 0 ? (
              error || diff?.errorMessage ? null : (
                <div className="ws-tools-empty-inline">
                  <span>{t("wsToolsDiffCleanEmpty")}</span>
                </div>
              )
            ) : (
              files.map((file) => {
                const marker = fileStatusMarker(file);
                const { name, dir } = splitFileDisplay(file.path);
                const selected = selectedFilePath === file.path;
                return (
                  <button
                    key={file.path}
                    type="button"
                    className="ws-tools-diff-file-row"
                    data-selected={selected ? "true" : undefined}
                    onClick={() => scrollToFile(file.path)}
                  >
                    <span className={`ws-tools-git-mark ws-tools-git-mark-${marker.toLowerCase()}`}>
                      {marker}
                    </span>
                    <span className="ws-tools-diff-file-text">
                      <span className="ws-tools-diff-file-name">{name}</span>
                      {dir ? <span className="ws-tools-diff-file-dir">{dir}</span> : null}
                    </span>
                    <span className="ws-tools-diff-file-stats">
                      <span className="ws-tools-stat-add">+{file.additions}</span>
                      <span className="ws-tools-stat-del">-{file.deletions}</span>
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </aside>

        <section className="ws-tools-diff-content" aria-label={t("wsToolsMobileDiffBtn")}>
          {loading && files.length === 0 ? (
            <div className="ws-tools-center-guard">
              <Loader2 size={18} aria-hidden="true" className="ws-tools-spin" />
              <span>{t("wsToolsLoading")}</span>
            </div>
          ) : files.length === 0 ? (
            error || diff?.errorMessage ? null : (
              <div className="ws-tools-center-guard">
                <p className="ws-tools-guard-title">{t("wsToolsDiffCleanEmpty")}</p>
              </div>
            )
          ) : (
            <div className="ws-tools-diff-cards">
              {files.map((file) => {
                const marker = fileStatusMarker(file);
                const collapsed = collapsedFiles.has(file.path);
                return (
                  <article
                    key={file.path}
                    ref={(el) => {
                      if (el) cardRefs.current.set(file.path, el);
                      else cardRefs.current.delete(file.path);
                    }}
                    className="ws-tools-diff-card"
                  >
                    <header className="ws-tools-diff-card-head">
                      <button
                        type="button"
                        className="ws-tools-diff-card-toggle"
                        aria-expanded={!collapsed}
                        onClick={() => toggleCollapse(file.path)}
                      >
                        {collapsed ? <ChevronRight size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
                        <span className={`ws-tools-git-mark ws-tools-git-mark-${marker.toLowerCase()}`}>
                          {marker}
                        </span>
                        <span className="ws-tools-diff-card-path">{file.path}</span>
                      </button>
                      <div className="ws-tools-diff-card-right">
                        <span className="ws-tools-diff-file-stats">
                          <span className="ws-tools-stat-add">+{file.additions}</span>
                          <span className="ws-tools-stat-del">-{file.deletions}</span>
                        </span>
                        {file.openable && file.workspaceRelativePath ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => onOpenFileAtLine(file.workspaceRelativePath!, file.hunks[0]?.newStart ?? 1)}
                          >
                            <Code2 size={13} aria-hidden="true" />
                            <span>{t("wsToolsDiffOpenInCode")}</span>
                          </Button>
                        ) : (
                          <span className="tiny ws-tools-diff-unopenable">
                            {file.isDeleted ? t("wsToolsDiffDeletedFile") : t("wsToolsDiffOutsideCwd")}
                          </span>
                        )}
                      </div>
                    </header>

                    {!collapsed ? (
                      file.status === "binary" ? (
                        <div className="ws-tools-diff-card-note">{t("wsToolsDiffBinaryFile")}</div>
                      ) : file.status === "too_large" ? (
                        <div className="ws-tools-diff-card-note">{t("wsToolsDiffFileTooLarge")}</div>
                      ) : (
                        <div className="ws-tools-diff-table-wrap">
                          <table className="ws-tools-diff-table">
                            <tbody>
                              {file.hunks.flatMap((hunk, hunkIdx) =>
                                numberHunkRows(hunk, hunkIdx).map((row) => {
                                  const canJump = file.openable && file.workspaceRelativePath && row.jumpLine !== null;
                                  return (
                                    <tr key={row.key} className={`ws-tools-diff-line ws-tools-diff-line-${row.type}`}>
                                      <td className="ws-tools-diff-num">{row.oldLine ?? ""}</td>
                                      <td className="ws-tools-diff-num">
                                        {canJump && row.type !== "header" ? (
                                          <button
                                            type="button"
                                            className="ws-tools-diff-line-btn"
                                            onClick={() => onOpenFileAtLine(file.workspaceRelativePath!, row.jumpLine)}
                                          >
                                            {row.newLine ?? "·"}
                                          </button>
                                        ) : (
                                          row.newLine ?? ""
                                        )}
                                      </td>
                                      <td className="ws-tools-diff-sign" aria-hidden="true">
                                        {row.type === "add" ? "+" : row.type === "remove" ? "-" : ""}
                                      </td>
                                      <td className="ws-tools-diff-code">
                                        <pre>{row.content}</pre>
                                      </td>
                                    </tr>
                                  );
                                }),
                              )}
                            </tbody>
                          </table>
                        </div>
                      )
                    ) : null}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
