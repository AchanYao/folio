import { useEffect, useState } from "react";
import { Check, Copy, ExternalLink, FileCode2, X } from "lucide-react";
import type { ArtifactDto, AttachmentDto } from "@shared/dto/collaboration";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import type { FileLinkFallbackReason } from "@/features/workspace-tools/use-workspace-tools-controller";
import { useTranslator } from "@/lib/language";
import { copyPlainText, CodeBlock } from "./renderers/code-block";
import { formatFileLineRange, formatFilePathWithLine, type FileLinkInfo } from "./renderers/file-link";

type CopySlot = "path" | "pathLine" | "filename" | null;

function matchAttachment(info: FileLinkInfo, attachments: readonly AttachmentDto[]): AttachmentDto | null {
  const nameLower = info.filename.toLowerCase();
  return attachments.find((item) => item.filename.toLowerCase() === nameLower) ?? null;
}

function matchArtifact(info: FileLinkInfo, artifacts: readonly ArtifactDto[]): ArtifactDto | null {
  const pathLower = info.path.replace(/\\/g, "/").toLowerCase();
  const nameLower = info.filename.toLowerCase();
  return artifacts.find((item) => {
    const loc = (item.href || "").replace(/\\/g, "/").toLowerCase();
    const label = (item.label || "").toLowerCase();
    return (loc && (loc.endsWith(pathLower) || loc.endsWith(`/${nameLower}`))) || label === nameLower;
  }) ?? null;
}

export function SheetFilePreviewDialog({
  info,
  fallbackReason = null,
  attachments = [],
  artifacts = [],
  onClose,
  onOpenAttachment,
  onLocateArtifact,
}: {
  info: FileLinkInfo | null;
  fallbackReason?: FileLinkFallbackReason | null;
  attachments?: readonly AttachmentDto[];
  artifacts?: readonly ArtifactDto[];
  onClose: () => void;
  onOpenAttachment?: (attachment: AttachmentDto) => void;
  onLocateArtifact?: (artifact: ArtifactDto) => void;
}) {
  const t = useTranslator();
  const [copied, setCopied] = useState<CopySlot>(null);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(null), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  if (!info) return null;

  const lineRange = formatFileLineRange(info);
  const pathWithLine = formatFilePathWithLine(info);
  const matchedAttachment = matchAttachment(info, attachments);
  const matchedArtifact = matchArtifact(info, artifacts);
  const extLabel = info.extension ? info.extension.toUpperCase() : "FILE";

  const handleCopy = (slot: Exclude<CopySlot, null>, value: string) => {
    void copyPlainText(value).then((ok) => {
      if (ok) setCopied(slot);
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      title={info.filename}
      className="sheet-file-preview-dialog"
      titleExtra={(
        <div className="sheet-file-preview-head-extra">
          <Badge tone="neutral">{extLabel}</Badge>
          <Button type="button" size="sm" variant="ghost" aria-label={t("lightboxClose")} onClick={onClose}>
            <X size={15} aria-hidden="true" />
          </Button>
        </div>
      )}
    >
      <div className="sheet-file-preview-body">
        <div className="sheet-file-preview-meta">
          <div className="sheet-file-preview-path-row">
            <FileCode2 size={14} aria-hidden="true" className="sheet-file-link-icon" />
            <code className="sheet-file-preview-path">{pathWithLine}</code>
          </div>
          {lineRange ? (
            <p className="tiny sheet-file-preview-line">{t("sheetFileLineRange", lineRange)}</p>
          ) : null}
        </div>

        <div className="sheet-file-preview-actions">
          <Button type="button" size="sm" variant="outline" onClick={() => handleCopy("path", info.path)}>
            {copied === "path" ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
            <span>{copied === "path" ? t("sheetCodeCopied") : t("sheetFileCopyPath")}</span>
          </Button>
          {lineRange ? (
            <Button type="button" size="sm" variant="outline" onClick={() => handleCopy("pathLine", pathWithLine)}>
              {copied === "pathLine" ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
              <span>{copied === "pathLine" ? t("sheetCodeCopied") : t("sheetFileCopyPathLine")}</span>
            </Button>
          ) : null}
          <Button type="button" size="sm" variant="outline" onClick={() => handleCopy("filename", info.filename)}>
            {copied === "filename" ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
            <span>{copied === "filename" ? t("sheetCodeCopied") : t("sheetFileCopyName")}</span>
          </Button>
        </div>

        {matchedAttachment && onOpenAttachment ? (
          <div className="sheet-file-preview-match">
            <span className="tiny">{t("sheetFileMatchedAttachment", matchedAttachment.filename)}</span>
            <Button type="button" size="sm" variant="outline" onClick={() => { onClose(); onOpenAttachment(matchedAttachment); }}>
              <ExternalLink size={13} aria-hidden="true" />
              <span>{t("sheetFileOpenMatch")}</span>
            </Button>
          </div>
        ) : matchedArtifact && onLocateArtifact ? (
          <div className="sheet-file-preview-match">
            <span className="tiny">{t("sheetFileMatchedArtifact", matchedArtifact.label)}</span>
            <Button type="button" size="sm" variant="outline" onClick={() => { onClose(); onLocateArtifact(matchedArtifact); }}>
              <ExternalLink size={13} aria-hidden="true" />
              <span>{t("sheetFileLocateMatch")}</span>
            </Button>
          </div>
        ) : null}

        {fallbackReason ? (
          <p className="tiny sheet-file-preview-note" role="status">
            {fallbackReason === "outside_workspace"
              ? t("wsToolsFallbackOutsideWorkspace")
              : fallbackReason === "git_dir"
                ? t("wsToolsFallbackGitDir")
                : fallbackReason === "unsupported"
                  ? t("wsToolsFallbackUnsupported")
                  : t("wsToolsFallbackUnavailable")}
          </p>
        ) : null}

        {info.contextSnippet ? (
          <div className="sheet-file-preview-snippet">
            <p className="tiny sheet-file-preview-snippet-title">{t("sheetFileContextSnippet")}</p>
            <CodeBlock code={info.contextSnippet} language={info.extension || "text"} />
          </div>
        ) : (
          <p className="tiny sheet-file-preview-note">{t("sheetFileLocalOnlyNote")}</p>
        )}
      </div>
    </Dialog>
  );
}
