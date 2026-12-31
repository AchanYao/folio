import { useEffect, useState } from "react";
import { ArrowRightToLine, Check, Copy, GitFork, Quote, RotateCcw } from "lucide-react";
import { useTranslator } from "@/lib/language";
import { copyPlainText } from "./renderers/code-block";

export function formatMarkdownQuote(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) return "";
  return normalized
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

export function SheetTurnActions({
  markdown,
  onQuote,
  onSendToSideChat,
  onFork,
  onRewind,
  readOnly = false,
}: {
  markdown: string;
  onQuote?: (rawText: string) => void;
  onSendToSideChat?: (rawText: string) => void;
  onFork?: () => void;
  onRewind?: () => void;
  readOnly?: boolean;
}) {
  const t = useTranslator();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  if (!markdown.trim()) return null;

  return (
    <div className="sheet-turn-actions" role="group" aria-label={t("sheetTurnActionsLabel")}>
      {!readOnly && onQuote ? (
        <button
          type="button"
          className="sheet-turn-action-btn"
          onClick={() => onQuote(markdown)}
          aria-label={t("sheetTurnQuote")}
          title={t("sheetTurnQuote")}
        >
          <Quote size={12} aria-hidden="true" />
          <span>{t("sheetTurnQuote")}</span>
        </button>
      ) : null}
      <button
        type="button"
        className="sheet-turn-action-btn"
        onClick={() => {
          void copyPlainText(markdown).then((ok) => {
            if (ok) setCopied(true);
          });
        }}
        aria-label={copied ? t("sheetCodeCopied") : t("sheetTurnCopy")}
        title={copied ? t("sheetCodeCopied") : t("sheetTurnCopy")}
        aria-live="polite"
      >
        {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
        <span>{copied ? t("sheetCodeCopied") : t("sheetTurnCopy")}</span>
      </button>
      {onSendToSideChat ? (
        <button
          type="button"
          className="sheet-turn-action-btn"
          onClick={() => onSendToSideChat(markdown)}
          aria-label={t("sideChatSendToSideChat")}
          title={t("sideChatSendToSideChat")}
        >
          <ArrowRightToLine size={12} aria-hidden="true" />
          <span>{t("sideChatSendToSideChat")}</span>
        </button>
      ) : null}
      {onFork ? (
        <button
          type="button"
          className="sheet-turn-action-btn"
          onClick={onFork}
          aria-label={t("ctrlForkAction")}
          title={t("ctrlForkAction")}
        >
          <GitFork size={12} aria-hidden="true" />
          <span>{t("ctrlForkAction")}</span>
        </button>
      ) : null}
      {!readOnly && onRewind ? (
        <button
          type="button"
          className="sheet-turn-action-btn"
          onClick={onRewind}
          aria-label={t("ctrlRewindAction")}
          title={t("ctrlRewindAction")}
        >
          <RotateCcw size={12} aria-hidden="true" />
          <span>{t("ctrlRewindAction")}</span>
        </button>
      ) : null}
    </div>
  );
}
