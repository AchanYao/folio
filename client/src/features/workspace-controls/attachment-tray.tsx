import { X } from "lucide-react";
import type { UploadedAttachmentReceiptDto } from "@shared/dto/workspace-controls";
import { useTranslator } from "@/lib/language";

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileTag(item: UploadedAttachmentReceiptDto): string {
  if (item.role === "image" || item.mimeType.startsWith("image/")) return "IMG";
  const ext = item.fileName.split(".").at(-1)?.toUpperCase();
  if (ext && ext.length <= 4 && ext !== item.fileName.toUpperCase()) return ext;
  return "FILE";
}

export function AttachmentTray({
  items,
  uploadingCount = 0,
  onRemove,
}: {
  items: UploadedAttachmentReceiptDto[];
  uploadingCount?: number;
  onRemove: (uploadId: string) => void;
}) {
  const t = useTranslator();
  if (items.length === 0 && uploadingCount === 0) return null;

  return (
    <div className="ws-attachment-tray" aria-live="polite">
      {items.map((item) => (
        <span key={item.uploadId} className="ws-att-chip">
          <span className="ws-att-tag">{fileTag(item)}</span>
          <span className="ws-att-name" title={item.fileName}>{item.fileName}</span>
          <span className="meta tabular-nums">{formatSize(item.size)}</span>
          <button
            type="button"
            className="ws-att-remove"
            aria-label={t("ctrlRemoveAttachment", item.fileName)}
            onClick={() => onRemove(item.uploadId)}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </span>
      ))}
      {uploadingCount > 0 ? (
        <span className="ws-att-chip ws-att-uploading">
          <span className="meta">{t("ctrlUploading")}</span>
        </span>
      ) : null}
    </div>
  );
}
