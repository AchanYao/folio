import { useMemo } from "react";
import { FileCode2, FolderTree, ImageIcon, Loader2, Pencil, Save, ShieldAlert } from "lucide-react";
import type { WorkspaceFileReadResponseDto } from "@shared/dto/workspace-tools";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, type DisplayText } from "@/lib/messages";
import { WorkspaceCodeMirrorEditor, type LineHighlightRange } from "./codemirror-editor";
import { languageLabelForPath } from "./codemirror-languages";

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatLocatorRange(range: LineHighlightRange): string {
  return range.end > range.start ? `L${range.start}–L${range.end}` : `L${range.start}`;
}

export function WorkspaceFileEditorPane({
  selectedPath,
  fileData,
  fileLoading,
  fileError,
  editing,
  draftDoc,
  isDirty,
  saving,
  mobileFilesView,
  highlightRange,
  highlightSource,
  locateTick,
  onToggleMobileView,
  onStartEdit,
  onExitEdit,
  onSave,
  onChangeDraft,
  onClearHighlight,
  onRetry,
}: {
  selectedPath: string | null;
  fileData: WorkspaceFileReadResponseDto | null;
  fileLoading: boolean;
  fileError: DisplayText | null;
  editing: boolean;
  draftDoc: string;
  isDirty: boolean;
  saving: boolean;
  mobileFilesView: "tree" | "code";
  highlightRange: LineHighlightRange | null;
  highlightSource: "assistant" | "diff" | null;
  locateTick: number;
  onToggleMobileView: () => void;
  onStartEdit: () => void;
  onExitEdit: () => void;
  onSave: () => void;
  onChangeDraft: (next: string) => void;
  onClearHighlight: () => void;
  onRetry: () => void;
}) {
  const t = useTranslator();
  const language = useLanguage();

  const lineCount = useMemo(() => {
    if (!fileData || fileData.kind !== "text") return 0;
    const text = editing ? draftDoc : (fileData.content ?? "");
    return text === "" ? 0 : text.split(/\r\n|\n/).length;
  }, [fileData, editing, draftDoc]);

  const nonEditableNote = fileData?.nonEditableReason === "mixed_line_endings"
    ? t("wsToolsMixedLineEndingNote")
    : fileData?.nonEditableReason === "missing_revision"
      ? t("wsToolsMissingRevisionNote")
      : fileData?.nonEditableReason === "demo_readonly"
        ? t("wsToolsDemoReadonlyNote")
        : null;

  return (
    <section className="ws-tools-editor-pane">
      <div className="ws-tools-editor-head">
        <div className="ws-tools-editor-head-left">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="ws-tools-mobile-only"
            onClick={onToggleMobileView}
          >
            <FolderTree size={14} aria-hidden="true" />
            <span>{mobileFilesView === "tree" ? t("wsToolsMobileCodeBtn") : t("wsToolsMobileTreeBtn")}</span>
          </Button>
          {selectedPath ? (
            <div className="ws-tools-file-meta">
              <code className="ws-tools-file-path">{selectedPath}</code>
              {fileData ? (
                <span className="ws-tools-file-stats">
                  {languageLabelForPath(fileData.path)}
                  {fileData.kind === "text" ? ` · UTF-8${fileData.lineEnding === "crlf" ? " (CRLF)" : ""}` : ""}
                  {fileData.kind === "text" ? ` · ${t("wsToolsLinesMeta", lineCount)}` : ""}
                  {` · ${formatByteSize(fileData.size)}`}
                </span>
              ) : null}
            </div>
          ) : (
            <span className="ws-tools-file-placeholder">{t("wsToolsSelectFilePrompt")}</span>
          )}
        </div>

        {fileData?.kind === "text" ? (
          <div className="ws-tools-editor-actions">
            {!editing ? (
              <>
                <span className="ws-tools-readonly-label">{t("wsToolsReadOnlyBadge")}</span>
                {fileData.editable ? (
                  <Button type="button" size="sm" variant="outline" onClick={onStartEdit}>
                    <Pencil size={13} aria-hidden="true" />
                    <span>{t("wsToolsEditButton")}</span>
                  </Button>
                ) : null}
              </>
            ) : (
              <>
                {isDirty ? <Badge tone="warning">{t("wsToolsUnsavedBadge")}</Badge> : null}
                <Button type="button" size="sm" variant="outline" disabled={saving} onClick={onExitEdit}>
                  {t("wsToolsCancelEdit")}
                </Button>
                <Button type="button" size="sm" variant="default" disabled={saving || !isDirty} onClick={onSave}>
                  <Save size={13} aria-hidden="true" />
                  <span>{saving ? t("wsToolsSavingButton") : t("wsToolsSaveButton")}</span>
                </Button>
              </>
            )}
          </div>
        ) : null}
      </div>

      {nonEditableNote ? (
        <div className="ws-tools-inline-banner ws-tools-banner-neutral">
          <span>{nonEditableNote}</span>
        </div>
      ) : null}

      {highlightRange && selectedPath && fileData?.kind === "text" ? (
        <div className="ws-tools-locator-bar">
          <span className="ws-tools-locator-dot" aria-hidden="true" />
          <span className="ws-tools-locator-text">
            {highlightSource === "diff"
              ? t("wsToolsLineLocatorDiffBanner", formatLocatorRange(highlightRange))
              : t("wsToolsLineLocatorBanner", formatLocatorRange(highlightRange))}
          </span>
          <Button type="button" size="sm" variant="ghost" onClick={onClearHighlight}>
            {t("wsToolsLineLocatorClear")}
          </Button>
        </div>
      ) : null}

      <div className="ws-tools-editor-body">
        {fileLoading ? (
          <div className="ws-tools-center-guard">
            <Loader2 size={18} aria-hidden="true" className="ws-tools-spin" />
            <span>{t("wsToolsLoading")}</span>
          </div>
        ) : fileError ? (
          <div className="ws-tools-center-guard" role="alert">
            <ShieldAlert size={20} aria-hidden="true" className="ws-tools-guard-icon" />
            <p className="ws-tools-guard-title">{display(fileError, language)}</p>
            {selectedPath ? (
              <Button type="button" size="sm" variant="outline" onClick={onRetry}>
                {t("wsToolsRetry")}
              </Button>
            ) : null}
          </div>
        ) : !fileData ? (
          <div className="ws-tools-center-guard">
            <FileCode2 size={22} aria-hidden="true" className="ws-tools-guard-icon" />
            <p className="ws-tools-guard-title">{t("wsToolsSelectFilePrompt")}</p>
          </div>
        ) : fileData.kind !== "text" ? (
          <div className="ws-tools-center-guard">
            {fileData.kind === "image" ? (
              <ImageIcon size={22} aria-hidden="true" className="ws-tools-guard-icon" />
            ) : (
              <ShieldAlert size={22} aria-hidden="true" className="ws-tools-guard-icon" />
            )}
            <p className="ws-tools-guard-title">
              {fileData.kind === "too_large"
                ? t("wsToolsTooLargeGuardTitle")
                : fileData.kind === "image"
                  ? t("wsToolsImageGuardTitle")
                  : t("wsToolsBinaryGuardTitle")}
            </p>
            <p className="tiny ws-tools-guard-meta">
              {t("wsToolsGuardDetail", fileData.path, formatByteSize(fileData.size))}
            </p>
          </div>
        ) : (
          <WorkspaceCodeMirrorEditor
            filePath={fileData.path}
            value={editing ? draftDoc : (fileData.content ?? "")}
            readOnly={!editing}
            highlightRange={highlightRange}
            locateTick={locateTick}
            onChange={onChangeDraft}
            onSaveShortcut={onSave}
          />
        )}
      </div>
    </section>
  );
}
