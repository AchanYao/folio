import { useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import type { ChatEntry } from "@shared/dto/stage-chat";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatWhen } from "@/lib/format";
import { useLanguage, useTranslator } from "@/lib/language";
import type { MessageKey } from "@/lib/messages";
import { SheetMarkdown } from "./renderers/sheet-markdown";
import type { FileLinkInfo } from "./renderers/file-link";
import type { InlineImageOpenTarget } from "./renderers/inline-image";
import { SheetTurnActions } from "./sheet-turn-actions";
import { ThreadInlineCardSlot } from "@/features/plugins/slot-hosts";
import type { ExtensionSurface } from "@/features/plugins/types";
import { parseFolioChatClientId } from "./stage-chat-attribution";
import { parseProcessStepText } from "./sheet-format";
import type { SheetChatItem, SheetLocalItem } from "./sheet-types";

export type RunDisplay = { stageLabel: string; agentTitle: string; model: string | null };

export type SheetResolveRun = (runId: string | null) => RunDisplay | null;

export type SheetEntryActions = {
  readOnly?: boolean;
  onQuote?: (rawText: string) => void;
  onSendToSideChat?: (rawText: string) => void;
  onFork?: (entry: ChatEntry) => void;
  onRewind?: (entry: ChatEntry) => void;
  onOpenFileLink?: (info: FileLinkInfo) => void;
  onOpenInlineImage?: (target: InlineImageOpenTarget) => void;
};

const RECONCILE_KEYS: Record<NonNullable<SheetLocalItem["reconcile"]>, MessageKey> = {
  confirmed_queued: "sheetReconcileQueued",
  confirmed_timeline: "sheetReconcileTimeline",
  not_sent: "sheetReconcileNotSent",
  absent_in_window: "sheetReconcileAbsent",
  conflict: "sheetReconcileConflict",
  unknown: "sheetReconcileUnknown",
  offline: "sheetReconcileOffline",
  endpoint_changed: "sheetReconcileEndpoint",
  target_changed: "sheetReconcileTargetChanged",
  unavailable: "sheetReconcileUnavailable",
};

const UNPROVEN_KEYS = {
  "unknown-origin": "sheetUnprovenUnknownOrigin",
  "anchor-missing": "sheetUnprovenAnchorMissing",
  "external-session": "sheetUnprovenExternal",
  "no-window": "sheetUnprovenNoWindow",
} as const;

function entryTimestamp(entry: ChatEntry): string {
  return entry.timestamp;
}

function ProcessStepRow({ item }: { item: SheetChatItem }) {
  const t = useTranslator();
  const [expanded, setExpanded] = useState(false);
  const { entry } = item;
  const parsed = entry.kind === "tool" ? parseProcessStepText(entry.text) : null;
  const summaryText = parsed ? parsed.summary : entry.text.replace(/\s+/g, " ").trim();
  const prefix = entry.kind === "tool"
    ? parsed?.tool ?? t("sheetChatKindTool")
    : entry.kind === "reasoning"
      ? t("sheetProcessTagReasoning")
      : t("sheetProcessTagNote");
  const hasDetail = entry.text.includes("\n") || entry.text.length > 120 || Boolean(parsed?.summary && parsed.summary.length > 80);

  return (
    <li className="sheet-process-step" data-kind={entry.kind}>
      <button
        type="button"
        className="sheet-process-step-btn"
        aria-expanded={expanded}
        onClick={() => setExpanded((current) => !current)}
        title={hasDetail ? undefined : entry.text}
      >
        <span className="sheet-process-step-tag" data-kind={entry.kind}>{prefix}</span>
        {summaryText ? <span className="sheet-process-step-summary">{summaryText}</span> : null}
      </button>
      {expanded ? <pre className="sheet-process-step-detail">{entry.text}</pre> : null}
    </li>
  );
}

export function SheetProcessGroupRow({
  items,
  role,
  targetRunId,
  unprovenReason,
  resolveRun,
}: {
  items: readonly SheetChatItem[];
  role: SheetChatItem["role"];
  targetRunId: string | null;
  unprovenReason: string | null;
  resolveRun: SheetResolveRun;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const [open, setOpen] = useState(false);
  const toolCount = items.filter((item) => item.entry.kind === "tool").length;
  const reasoningCount = items.filter((item) => item.entry.kind === "reasoning").length;
  const last = items.at(-1)!;
  const time = formatWhen(entryTimestamp(last.entry), language);
  const parts: string[] = [t("sheetProcessGroup")];
  if (toolCount > 0) parts.push(t("sheetProcessTools", toolCount));
  if (reasoningCount > 0) parts.push(t("sheetProcessReasoning", reasoningCount));
  const summaryLabel = parts.join(" · ");
  const routeBadge = role === "late" ? (
    <Badge tone="warning">{t("sheetLateTarget", resolveRun(targetRunId)?.stageLabel ?? "?")}</Badge>
  ) : role === "unproven" ? (
    <Badge tone="warning">{t("sheetUnprovenTitle")}</Badge>
  ) : null;
  const unprovenNote = role === "unproven" && unprovenReason
    ? <p className="tiny sheet-chat-note">{t(UNPROVEN_KEYS[unprovenReason as keyof typeof UNPROVEN_KEYS] ?? "sheetUnprovenNoWindow")}</p>
    : null;

  return (
    <div className="sheet-chat-entry sheet-process-group" data-role={role} data-open={open ? "true" : "false"}>
      <div className="sheet-process-head">
        <button
          type="button"
          className="sheet-process-toggle"
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
        >
          <ChevronRight className="sheet-process-chevron" size={14} aria-hidden="true" />
          <span className="sheet-process-summary">{summaryLabel}</span>
          <span className="sheet-process-time">{time}</span>
        </button>
        {routeBadge}
      </div>
      {unprovenNote}
      {open ? (
        <ul className="sheet-process-list">
          {items.map((item) => <ProcessStepRow key={item.key} item={item} />)}
        </ul>
      ) : null}
    </div>
  );
}

export function SheetChatEntryRow({
  item,
  resolveRun,
  hideHeader = false,
  actions,
  surface,
}: {
  item: SheetChatItem;
  resolveRun: SheetResolveRun;
  hideHeader?: boolean;
  actions?: SheetEntryActions;
  surface?: ExtensionSurface;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const { entry, role } = item;
  const withInlineSlot = (node: ReactNode) => (surface ? <>{node}<ThreadInlineCardSlot surface={surface} entry={entry} role={role} /></> : node);
  const time = formatWhen(entryTimestamp(entry), language);
  const routeBadge = role === "late" ? (
    <Badge tone="warning">{t("sheetLateTarget", resolveRun(item.targetRunId)?.stageLabel ?? "?")}</Badge>
  ) : role === "unproven" ? (
    <Badge tone="warning">{t("sheetUnprovenTitle")}</Badge>
  ) : null;
  const unprovenNote = role === "unproven" && item.unprovenReason
    ? <p className="tiny sheet-chat-note">{t(UNPROVEN_KEYS[item.unprovenReason as keyof typeof UNPROVEN_KEYS] ?? "sheetUnprovenNoWindow")}</p>
    : null;

  if (entry.kind === "tool" || entry.kind === "reasoning") {
    return withInlineSlot(
      <SheetProcessGroupRow
        items={[item]}
        role={role}
        targetRunId={item.targetRunId}
        unprovenReason={item.unprovenReason}
        resolveRun={resolveRun}
      />,
    );
  }
  if (entry.kind === "status") {
    return withInlineSlot(
      <article className="sheet-chat-entry sheet-chat-status" data-kind="status" data-role={role}>
        <span className="tiny sheet-chat-status-text">{entry.text}</span>
        <span className="tiny">{time}</span>
        {routeBadge}
      </article>,
    );
  }
  if (entry.kind === "user") {
    const parsed = parseFolioChatClientId(entry.clientMessageId);
    const routeLabel = parsed?.kind === "comment" ? t("sheetRouteChatAndComment")
      : parsed ? t("sheetRouteChatOnly") : t("sheetChatKindUser");
    const tone = parsed?.kind === "comment" ? "primary" : parsed ? "success" : "neutral";
    return withInlineSlot(
      <article className="sheet-chat-entry sheet-chat-human" data-kind="user" data-role={role} data-route={parsed?.kind ?? "native"}>
        <header className="tl-head">
          <span className="tl-author">{t("sheetChatActorHuman")}</span>
          <span className="sheet-chat-chips">
            <SheetTurnActions
              markdown={entry.text}
              onQuote={actions?.onQuote}
              onSendToSideChat={actions?.onSendToSideChat}
              onFork={actions?.onFork && entry.messageId ? () => actions.onFork!(entry) : undefined}
              onRewind={actions?.onRewind && entry.messageId ? () => actions.onRewind!(entry) : undefined}
              readOnly={actions?.readOnly}
            />
            {routeBadge}
            <Badge tone={tone}>{routeLabel}</Badge>
            <span className="tiny">{time}</span>
          </span>
        </header>
        <p className="tl-prose break">{entry.text}</p>
        {unprovenNote}
      </article>,
    );
  }
  const run = resolveRun(item.targetRunId);
  const author = run?.agentTitle || run?.stageLabel || t("sheetChatActorAgent");
  return withInlineSlot(
    <article
      className="sheet-chat-entry sheet-chat-agent"
      data-kind="assistant"
      data-role={role}
      data-continued={hideHeader ? "true" : undefined}
    >
      {hideHeader ? null : (
        <header className="tl-head">
          <span className="tl-author">
            {author}
            {run?.model ? <span className="tiny"> · {run.model}</span> : null}
          </span>
          <span className="sheet-chat-chips">
            <SheetTurnActions
              markdown={entry.text}
              onQuote={actions?.onQuote}
              onSendToSideChat={actions?.onSendToSideChat}
              onFork={actions?.onFork && entry.messageId ? () => actions.onFork!(entry) : undefined}
              readOnly={actions?.readOnly}
            />
            {routeBadge}
            <span className="tiny">{time}</span>
          </span>
        </header>
      )}
      <SheetMarkdown
        body={entry.text}
        enableMediaAndFiles
        onOpenFileLink={actions?.onOpenFileLink}
        onOpenInlineImage={actions?.onOpenInlineImage}
      />
      {hideHeader ? (
        <div className="sheet-turn-actions-row">
          <SheetTurnActions
            markdown={entry.text}
            onQuote={actions?.onQuote}
            onSendToSideChat={actions?.onSendToSideChat}
            readOnly={actions?.readOnly}
          />
        </div>
      ) : null}
      {unprovenNote}
    </article>,
  );
}

export function SheetLocalRow({
  item,
  fieldsetDisabled,
  reconciling,
  onReconcile,
}: {
  item: SheetLocalItem;
  fieldsetDisabled?: boolean;
  reconciling: boolean;
  onReconcile: (item: SheetLocalItem) => void;
}) {
  const t = useTranslator();
  const stateLabel = item.state === "pending" ? t("sheetLocalPending")
    : item.state === "queued" ? t("sheetLocalQueued")
      : item.state === "confirmed_queued" ? t("sheetLocalConfirmedQueued")
        : item.state === "confirmed_timeline" ? t("sheetLocalConfirmedTimeline")
          : t("sheetLocalUnknown");
  const tone = item.state === "unknown" ? "warning"
    : item.state === "pending" || item.state === "queued" ? "primary" : "success";
  return (
    <article className="sheet-chat-entry sheet-chat-human sheet-chat-local" data-kind="user" data-local-state={item.state}>
      <header className="tl-head">
        <span className="tl-author">{t("sheetChatActorHuman")}</span>
        <span className="sheet-chat-chips">
          <Badge tone="success">{t("sheetRouteChatOnly")}</Badge>
          <Badge tone={tone}>{stateLabel}</Badge>
        </span>
      </header>
      <p className="tl-prose break">{item.text}</p>
      {item.reconcile ? <p className="tiny sheet-chat-note">{t(RECONCILE_KEYS[item.reconcile])}</p> : null}
      {item.state === "unknown" ? (
        <div className="sheet-chat-local-actions">
          <Button type="button" size="sm" variant="outline" disabled={fieldsetDisabled || reconciling} onClick={() => onReconcile(item)}>
            {reconciling ? t("sheetReconciling") : t("sheetReconcileNow")}
          </Button>
        </div>
      ) : null}
    </article>
  );
}
