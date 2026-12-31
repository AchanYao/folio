import { useMemo } from "react";
import { ChevronDown, ChevronRight, Eye, EyeOff, FileCode2, Folder, FolderOpen, Loader2, Search, X } from "lucide-react";
import type { WorkspaceTreeEntryDto } from "@shared/dto/workspace-tools";
import { Button } from "@/components/ui/button";
import { useTranslator } from "@/lib/language";

export type FileGitMarker = "A" | "M" | "D";

type FlatTreeNode = {
  entry: WorkspaceTreeEntryDto;
  depth: number;
  expanded: boolean;
  loading: boolean;
  gitMarker: FileGitMarker | null;
};

function flattenTree(
  dirPath: string,
  depth: number,
  nodesByDir: ReadonlyMap<string, WorkspaceTreeEntryDto[]>,
  expandedDirs: ReadonlySet<string>,
  loadingDirs: ReadonlySet<string>,
  gitMarkers: ReadonlyMap<string, FileGitMarker>,
  filterLower: string,
): { items: FlatTreeNode[]; matched: boolean } {
  const entries = nodesByDir.get(dirPath) ?? [];
  const items: FlatTreeNode[] = [];
  let anyMatched = false;

  for (const entry of entries) {
    const isDir = entry.kind === "directory";
    const expanded = isDir && expandedDirs.has(entry.path);
    const loading = isDir && loadingDirs.has(entry.path);
    const selfMatch = !filterLower
      || entry.name.toLowerCase().includes(filterLower)
      || entry.path.toLowerCase().includes(filterLower);

    if (isDir) {
      const childResult = expanded
        ? flattenTree(entry.path, depth + 1, nodesByDir, expandedDirs, loadingDirs, gitMarkers, filterLower)
        : { items: [], matched: false };
      if (!filterLower || selfMatch || childResult.matched) {
        anyMatched = true;
        items.push({ entry, depth, expanded, loading, gitMarker: null });
        items.push(...childResult.items);
      }
    } else if (selfMatch) {
      anyMatched = true;
      items.push({
        entry,
        depth,
        expanded: false,
        loading: false,
        gitMarker: gitMarkers.get(entry.path) ?? null,
      });
    }
  }
  return { items, matched: anyMatched };
}

export function WorkspaceFileTreePane({
  nodesByDir,
  expandedDirs,
  loadingDirs,
  rootLoading,
  rootError,
  selectedPath,
  filter,
  showIgnored,
  ignoredHiddenCount,
  gitMarkers,
  onFilterChange,
  onToggleShowIgnored,
  onToggleDir,
  onSelectFile,
  onRetryRoot,
}: {
  nodesByDir: ReadonlyMap<string, WorkspaceTreeEntryDto[]>;
  expandedDirs: ReadonlySet<string>;
  loadingDirs: ReadonlySet<string>;
  rootLoading: boolean;
  rootError: string | null;
  selectedPath: string | null;
  filter: string;
  showIgnored: boolean;
  ignoredHiddenCount: number;
  gitMarkers: ReadonlyMap<string, FileGitMarker>;
  onFilterChange: (next: string) => void;
  onToggleShowIgnored: () => void;
  onToggleDir: (dirPath: string) => void;
  onSelectFile: (filePath: string) => void;
  onRetryRoot: () => void;
}) {
  const t = useTranslator();
  const filterLower = filter.trim().toLowerCase();

  const flatNodes = useMemo(
    () => flattenTree(".", 0, nodesByDir, expandedDirs, loadingDirs, gitMarkers, filterLower).items,
    [nodesByDir, expandedDirs, loadingDirs, gitMarkers, filterLower],
  );

  const totalLoadedCount = useMemo(() => {
    let count = 0;
    for (const list of nodesByDir.values()) count += list.length;
    return count;
  }, [nodesByDir]);

  return (
    <aside className="ws-tools-sidebar ws-tools-tree-pane" aria-label={t("wsToolsTabFiles")}>
      <div className="ws-tools-tree-toolbar">
        <div className="ws-tools-search-wrap">
          <Search size={13} aria-hidden="true" className="ws-tools-search-icon" />
          <input
            type="text"
            className="ws-tools-search-input"
            value={filter}
            placeholder={t("wsToolsTreeFilterPlaceholder")}
            aria-label={t("wsToolsTreeFilterPlaceholder")}
            onChange={(event) => onFilterChange(event.target.value)}
          />
          {filter ? (
            <button
              type="button"
              className="ws-tools-search-clear"
              aria-label={t("wsToolsLineLocatorClear")}
              onClick={() => onFilterChange("")}
            >
              <X size={12} aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <Button
          type="button"
          size="sm"
          variant={showIgnored ? "default" : "outline"}
          className="ws-tools-icon-btn"
          title={showIgnored ? t("wsToolsHideIgnored") : t("wsToolsShowIgnored")}
          aria-label={showIgnored ? t("wsToolsHideIgnored") : t("wsToolsShowIgnored")}
          aria-pressed={showIgnored}
          onClick={onToggleShowIgnored}
        >
          {showIgnored ? <Eye size={14} aria-hidden="true" /> : <EyeOff size={14} aria-hidden="true" />}
        </Button>
      </div>

      <div className="ws-tools-tree-scroll" role="tree">
        {rootLoading && flatNodes.length === 0 ? (
          <div className="ws-tools-empty-inline">
            <Loader2 size={15} aria-hidden="true" className="ws-tools-spin" />
            <span>{t("wsToolsLoading")}</span>
          </div>
        ) : rootError ? (
          <div className="ws-tools-empty-inline ws-tools-error-inline" role="alert">
            <span>{rootError}</span>
            <Button type="button" size="sm" variant="outline" onClick={onRetryRoot}>
              {t("wsToolsRetry")}
            </Button>
          </div>
        ) : flatNodes.length === 0 ? (
          <div className="ws-tools-empty-inline">
            <span>{filterLower ? t("wsToolsTreeFilterEmpty") : t("wsToolsTreeEmpty")}</span>
          </div>
        ) : (
          flatNodes.map(({ entry, depth, expanded, loading, gitMarker }) => {
            const isDir = entry.kind === "directory";
            const isSelected = !isDir && selectedPath === entry.path;
            return (
              <button
                key={entry.path}
                type="button"
                role="treeitem"
                aria-expanded={isDir ? expanded : undefined}
                aria-selected={isSelected}
                data-selected={isSelected ? "true" : undefined}
                data-ignored={entry.ignored ? "true" : undefined}
                className="ws-tools-tree-row"
                style={{ paddingInlineStart: `${10 + depth * 14}px` }}
                title={entry.path}
                onClick={() => {
                  if (isDir) onToggleDir(entry.path);
                  else onSelectFile(entry.path);
                }}
              >
                <span className="ws-tools-tree-chevron" aria-hidden="true">
                  {isDir ? (
                    loading ? <Loader2 size={12} className="ws-tools-spin" /> : expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />
                  ) : null}
                </span>
                <span className="ws-tools-tree-icon" aria-hidden="true">
                  {isDir ? (expanded ? <FolderOpen size={14} /> : <Folder size={14} />) : <FileCode2 size={14} />}
                </span>
                <span className="ws-tools-tree-name">{entry.name}</span>
                {gitMarker ? (
                  <span className={`ws-tools-git-mark ws-tools-git-mark-${gitMarker.toLowerCase()}`}>
                    {gitMarker}
                  </span>
                ) : null}
              </button>
            );
          })
        )}
      </div>

      <div className="ws-tools-tree-footer">
        <span className="ws-tools-tree-footer-note">
          {showIgnored ? t("wsToolsIgnoredShownFooter") : t("wsToolsIgnoredFooter")}
          {!showIgnored && ignoredHiddenCount > 0 ? ` (${ignoredHiddenCount})` : ""}
        </span>
        <span className="ws-tools-tree-footer-count">{t("wsToolsItemCount", totalLoadedCount)}</span>
      </div>
    </aside>
  );
}
