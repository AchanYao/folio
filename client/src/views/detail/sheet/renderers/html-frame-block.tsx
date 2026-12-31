import { useMemo, useState } from "react";
import { Code2, Eye, Maximize2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useTranslator } from "@/lib/language";
import {
  buildSandboxedHtml,
  HTML_PREVIEW_ALLOW,
  HTML_PREVIEW_SANDBOX,
  MAX_HTML_PREVIEW_BYTES,
} from "../../html-preview-sandbox";
import { useDocumentAppearance } from "../sheet-appearance";
import { CodeBlock } from "./code-block";

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).byteLength;
  }
  return text.length * 3;
}

export function HtmlFrameBlock({
  html,
  defaultMode = "preview",
  languageLabel = "html",
}: {
  html: string;
  defaultMode?: "preview" | "source";
  languageLabel?: string;
}) {
  const t = useTranslator();
  const appearance = useDocumentAppearance();
  const [mode, setMode] = useState<"preview" | "source">(defaultMode);
  const [expanded, setExpanded] = useState(false);

  const byteSize = useMemo(() => utf8ByteLength(html), [html]);
  const tooLarge = byteSize > MAX_HTML_PREVIEW_BYTES;

  const srcDoc = useMemo(() => {
    if (tooLarge || !html.trim()) return null;
    if (mode !== "preview" && !expanded) return null;
    if (typeof DOMParser === "undefined") return null;
    return buildSandboxedHtml(html, appearance.theme, appearance.style);
  }, [html, tooLarge, mode, expanded, appearance.theme, appearance.style]);

  if (mode === "source" || tooLarge) {
    return (
      <div className="sheet-html-frame-fallback" data-html-too-large={tooLarge ? "true" : undefined}>
        {tooLarge ? (
          <p className="tiny sheet-mermaid-error-note" role="status">{t("sheetHtmlTooLarge")}</p>
        ) : null}
        <CodeBlock
          code={html}
          language={languageLabel}
          headerExtra={tooLarge ? undefined : (
            <button
              type="button"
              className="sheet-code-action-btn"
              onClick={() => setMode("preview")}
              aria-label={t("sheetHtmlPreviewAction")}
            >
              <Eye size={13} aria-hidden="true" />
              <span>{t("sheetHtmlPreviewAction")}</span>
            </button>
          )}
        />
      </div>
    );
  }

  return (
    <div className="sheet-html-frame-card" data-sandbox="isolated">
      <div className="sheet-code-head">
        <span className="sheet-html-frame-meta">
          <span className="sheet-code-lang">{languageLabel}</span>
          <Badge tone="neutral">{t("htmlPreviewSandboxed")}</Badge>
        </span>
        <div className="sheet-code-actions">
          <button
            type="button"
            className="sheet-code-action-btn"
            onClick={() => setMode("source")}
            aria-pressed={false}
          >
            <Code2 size={13} aria-hidden="true" />
            <span>{t("sheetHtmlViewSource")}</span>
          </button>
          {srcDoc ? (
            <button
              type="button"
              className="sheet-code-action-btn"
              onClick={() => setExpanded(true)}
              aria-label={t("sheetHtmlExpandPreview")}
            >
              <Maximize2 size={13} aria-hidden="true" />
              <span>{t("sheetHtmlExpandPreview")}</span>
            </button>
          ) : null}
        </div>
      </div>

      {srcDoc ? (
        <iframe
          className="sheet-html-frame"
          title={t("sheetHtmlFrameTitle")}
          sandbox={HTML_PREVIEW_SANDBOX}
          referrerPolicy="no-referrer"
          allow={HTML_PREVIEW_ALLOW}
          srcDoc={srcDoc}
        />
      ) : (
        <div className="sheet-html-frame-state tiny">{t("htmlPreviewEmpty")}</div>
      )}

      {expanded && srcDoc ? (
        <Dialog
          open
          onOpenChange={(open) => { if (!open) setExpanded(false); }}
          title={t("sheetHtmlFrameTitle")}
          className="html-preview-dialog"
          titleExtra={(
            <div className="html-preview-header-extra">
              <Badge tone="neutral">{t("htmlPreviewSandboxed")}</Badge>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label={t("lightboxClose")}
                onClick={() => setExpanded(false)}
              >
                <X size={16} aria-hidden="true" />
              </Button>
            </div>
          )}
        >
          <div className="html-preview-stage" data-state="ready">
            <iframe
              className="html-preview-frame"
              title={t("sheetHtmlFrameTitle")}
              sandbox={HTML_PREVIEW_SANDBOX}
              referrerPolicy="no-referrer"
              allow={HTML_PREVIEW_ALLOW}
              srcDoc={srcDoc}
              style={{ width: "100%" }}
            />
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}
