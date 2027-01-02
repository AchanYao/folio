import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ArrowLeftToLine, MessageSquare, X } from "lucide-react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { TaskDto } from "@shared/dto/task";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, type DisplayText } from "@/lib/messages";
import { SheetChatEntryRow, SheetLocalRow, type SheetResolveRun } from "@/views/detail/sheet/sheet-chat-entry";
import { formatMarkdownQuote } from "@/views/detail/sheet/sheet-turn-actions";
import { buildSideChatTargetGroups, type SideChatMainContext } from "./side-chat-targets";
import { useSideChatTarget, type TaskEventNotice } from "./use-side-chat-target";

const MAX_QUOTE_CHARS = 1200;

export function clipSideChatQuote(rawText: string): string {
  const normalized = rawText.replace(/\r\n/g, "\n").trim();
  if (!normalized) return "";
  const clipped = normalized.length > MAX_QUOTE_CHARS ? `${normalized.slice(0, MAX_QUOTE_CHARS - 1)}…` : normalized;
  return formatMarkdownQuote(clipped);
}

export function appendQuoteDraft(prev: string, quoted: string): string {
  if (!quoted) return prev;
  return prev.trim() ? `${prev.replace(/\s+$/, "")}\n\n${quoted}\n` : `${quoted}\n`;
}

export function SideChatPane({
  open,
  mainScopeKey,
  mainContext,
  mainReadOnly = false,
  connections,
  activeTasks,
  visible,
  taskEventNotice = null,
  pendingInsert = null,
  onPendingInsertConsumed,
  onClose,
  onBringToMain,
  onOpenTask,
  onExpired,
}: {
  open: boolean;
  mainScopeKey: string;
  mainContext: SideChatMainContext;
  mainReadOnly?: boolean;
  connections: readonly ConnectionDto[];
  activeTasks: readonly TaskDto[];
  visible: boolean;
  taskEventNotice?: TaskEventNotice | null;
  pendingInsert?: { text: string; tick: number; scopeKey: string } | null;
  onPendingInsertConsumed?: (tick: number) => void;
  onClose: () => void;
  onBringToMain: (quotedText: string) => void;
  onOpenTask: (taskId: string) => void;
  onExpired?: () => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const [selectedKey, setSelectedKey] = useState("");
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<DisplayText | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const consumedTickRef = useRef(0);

  const groups = useMemo(
    () => buildSideChatTargetGroups({ connections, activeTasks, mainContext }),
    [connections, activeTasks, mainContext],
  );

  // INV-SC-ISOLATION: Reset ephemeral state when mainScopeKey changes.
  const prevScopeRef = useRef(mainScopeKey);
  useEffect(() => {
    if (prevScopeRef.current === mainScopeKey) return;
    prevScopeRef.current = mainScopeKey;
    setDraft("");
    setSendError(null);
    setSending(false);
    setSelectedKey("");
  }, [mainScopeKey]);

  // Auto-clear selectedKey if it disappears or conflicts with current main session.
  const selectedTarget = useMemo(() => {
    if (!selectedKey) return null;
    return groups.all.find((item) => item.key === selectedKey) ?? null;
  }, [groups.all, selectedKey]);

  useEffect(() => {
    if (!open) return;
    if (selectedTarget) return;
    if (groups.all.length > 0) {
      setSelectedKey(groups.all[0]!.key);
    } else if (selectedKey) {
      setSelectedKey("");
    }
  }, [open, selectedTarget, groups.all, selectedKey]);

  // A8: Consume pending "Send to side chat" draft at most once and only for the matching mainScopeKey.
  useEffect(() => {
    if (!open || !pendingInsert) return;
    if (pendingInsert.scopeKey !== mainScopeKey) {
      onPendingInsertConsumed?.(pendingInsert.tick);
      return;
    }
    if (pendingInsert.tick === consumedTickRef.current) return;
    consumedTickRef.current = pendingInsert.tick;
    const quoted = clipSideChatQuote(pendingInsert.text);
    if (quoted) {
      setDraft((prev) => appendQuoteDraft(prev, quoted));
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    }
    onPendingInsertConsumed?.(pendingInsert.tick);
  }, [open, pendingInsert, mainScopeKey, onPendingInsertConsumed]);

  // Close on Escape when open (do not hijack Escape from open dialogs, IME, or higher SessionDrawer).
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (document.querySelector('[role="dialog"], [aria-modal="true"], .session-drawer')) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const targetChat = useSideChatTarget({
    target: selectedTarget,
    open,
    visible,
    taskEventNotice,
    onExpired,
  });

  const resolveRun = useCallback<SheetResolveRun>(() => {
    if (!selectedTarget) return null;
    if (selectedTarget.kind === "free_agent") {
      return {
        stageLabel: selectedTarget.hostName,
        agentTitle: selectedTarget.label,
        model: selectedTarget.model,
      };
    }
    return {
      stageLabel: selectedTarget.stageName ?? selectedTarget.projectName,
      agentTitle: selectedTarget.title,
      model: null,
    };
  }, [selectedTarget]);

  async function handleSubmit(event?: FormEvent) {
    event?.preventDefault();
    if (sending || !targetChat.canSend) return;
    const trimmed = draft.trim();
    if (!trimmed) return;
    setSending(true);
    setSendError(null);
    try {
      const outcome = await targetChat.sendMessage(trimmed);
      if (outcome.ok) {
        setDraft("");
      } else {
        setSendError(outcome.error);
      }
    } finally {
      setSending(false);
    }
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void handleSubmit();
    }
  }

  if (!open) return null;

  const lastAssistantText = [...targetChat.entries].reverse().find((e) => e.kind === "assistant")?.text ?? null;

  return (
    <>
      <div className="sc-backdrop" onClick={onClose} aria-hidden="true" />
      <aside className="sc-pane" aria-label={t("sideChatTitle")} data-sidechat-pane>
        <header className="sc-head">
          <div className="sc-head-title-row">
            <div className="sc-head-title">
              <MessageSquare size={14} aria-hidden="true" />
              <strong>{t("sideChatTitle")}</strong>
              <span className="tiny">{t("sideChatSubtitle")}</span>
            </div>
            <Button type="button" variant="ghost" size="sm" onClick={onClose} aria-label={t("sideChatClose")}>
              <X size={14} aria-hidden="true" />
              <span>{t("sideChatClose")}</span>
            </Button>
          </div>

          <div className="sc-target-row">
            <Select
              size="sm"
              aria-label={t("sideChatTargetLabel")}
              value={selectedTarget?.key ?? ""}
              onChange={(event) => {
                setSelectedKey(event.target.value);
                setSendError(null);
              }}
              disabled={groups.all.length === 0}
            >
              {groups.all.length === 0 ? (
                <option value="">{t("sideChatEmptyTargets")}</option>
              ) : (
                <>
                  {groups.sameWorkspaceFree.length > 0 ? (
                    <optgroup label={t("sideChatGroupSameWorkspace")}>
                      {groups.sameWorkspaceFree.map((item) => (
                        <option key={item.key} value={item.key}>{item.label}</option>
                      ))}
                    </optgroup>
                  ) : null}
                  {groups.sameProjectTasks.length > 0 ? (
                    <optgroup label={t("sideChatGroupSameProject")}>
                      {groups.sameProjectTasks.map((item) => (
                        <option key={item.key} value={item.key}>{item.label}</option>
                      ))}
                    </optgroup>
                  ) : null}
                  {groups.otherLiveFree.length > 0 ? (
                    <optgroup label={t("sideChatGroupOtherFree")}>
                      {groups.otherLiveFree.map((item) => (
                        <option key={item.key} value={item.key}>{item.label}</option>
                      ))}
                    </optgroup>
                  ) : null}
                </>
              )}
            </Select>
          </div>

          <div className="sc-meta-row">
            {selectedTarget ? (
              <Badge tone={selectedTarget.kind === "managed_task" ? "primary" : "neutral"}>
                {t(selectedTarget.kind === "managed_task" ? "sideChatRouteTask" : "sideChatRouteFree")}
              </Badge>
            ) : null}
            <span className="tiny">{t("sideChatNoApprovalHint")}</span>
          </div>
        </header>

        <div className="sc-body">
          {targetChat.error ? <p className="note bad">{display(targetChat.error, language)}</p> : null}

          {targetChat.ownedByTaskFence ? (
            <div className="sc-fence-banner" role="status" data-sidechat-fence="owned_by_task">
              <span>{t("sideChatOwnedByTaskNotice", targetChat.ownedByTaskFence.taskTitle || targetChat.ownedByTaskFence.taskId)}</span>
              {targetChat.ownedByTaskFence.taskId ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => onOpenTask(targetChat.ownedByTaskFence!.taskId)}
                >
                  {t("sideChatGoToOwnerTask")}
                </Button>
              ) : null}
            </div>
          ) : null}

          {!selectedTarget ? (
            <p className="tiny sc-empty">{groups.all.length === 0 ? t("sideChatEmptyTargets") : t("sideChatPickTargetHint")}</p>
          ) : (
            <>
              {targetChat.streamStatus === "unavailable" ? (
                <div className="sc-status-note">
                  <span className="tiny">{t("sideChatTargetOffline")}</span>
                  <Button type="button" size="sm" variant="ghost" onClick={targetChat.retry}>{t("retry")}</Button>
                </div>
              ) : null}
              {targetChat.hasOlder ? (
                <button
                  type="button"
                  className="linkish inbox-earlier"
                  disabled={targetChat.loadingEarlier}
                  onClick={targetChat.loadEarlier}
                >
                  {t("sideChatLoadEarlier")}
                </button>
              ) : null}
              {targetChat.loading && targetChat.entries.length === 0 ? (
                <p className="tiny sc-empty">{t("sideChatLoading")}</p>
              ) : targetChat.entries.length === 0 && targetChat.localItems.length === 0 ? (
                <p className="tiny sc-empty">{t("sideChatNoEntries")}</p>
              ) : (
                <div className="sc-timeline" role="log" aria-live="polite">
                  {targetChat.entries.map((entry) => (
                    <div key={`${entry.seq}:${entry.kind}`} className="sc-entry-wrap">
                      <SheetChatEntryRow
                        item={{
                          key: `${entry.seq}`,
                          entry,
                          role: "active",
                          targetRunId: null,
                          windowRunId: null,
                          unprovenReason: null,
                        }}
                        resolveRun={resolveRun}
                        actions={{ readOnly: true }}
                      />
                      {(entry.kind === "assistant" || entry.kind === "user") && entry.text.trim() ? (
                        <div className="sc-entry-bring-row">
                          <span className="tiny">{t("sideChatBringHint")}</span>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={mainReadOnly}
                            title={mainReadOnly ? t("sideChatBringToMainDisabled") : t("sideChatBringToMain")}
                            onClick={() => {
                              const q = clipSideChatQuote(entry.text);
                              if (q) onBringToMain(q);
                            }}
                          >
                            <ArrowLeftToLine size={12} aria-hidden="true" />
                            <span>{t("sideChatBringToMain")}</span>
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  ))}
                  {targetChat.localItems.map((item) => (
                    <SheetLocalRow
                      key={item.key}
                      item={item}
                      reconciling={targetChat.reconciling}
                      onReconcile={targetChat.reconcile}
                    />
                  ))}
                </div>
              )}
            </>
          )}
        </div>

        <footer className="sc-composer">
          {targetChat.unknownItems.length > 0 ? (
            <p className="tiny sc-unknown-note">{t("sideChatUnknownNotice")}</p>
          ) : null}
          {sendError ? <p className="note bad">{display(sendError, language)}</p> : null}
          {selectedTarget && targetChat.readOnly && !targetChat.ownedByTaskFence ? (
            <p className="tiny sc-readonly-note">{t("sideChatReadOnlyNotice")}</p>
          ) : null}
          <form className="sc-composer-form" onSubmit={(event) => void handleSubmit(event)}>
            <textarea
              ref={textareaRef}
              className="sc-composer-input"
              rows={3}
              value={draft}
              disabled={!selectedTarget || !targetChat.canSend || sending}
              placeholder={t("sideChatPlaceholder")}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={handleKeyDown}
            />
            <div className="sc-composer-actions">
              {lastAssistantText ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={mainReadOnly}
                  title={mainReadOnly ? t("sideChatBringToMainDisabled") : t("sideChatBringToMain")}
                  onClick={() => {
                    const q = clipSideChatQuote(lastAssistantText);
                    if (q) onBringToMain(q);
                  }}
                >
                  <ArrowLeftToLine size={12} aria-hidden="true" />
                  <span>{t("sideChatBringToMain")}</span>
                </Button>
              ) : <span />}
              <Button
                type="submit"
                size="sm"
                disabled={!selectedTarget || !targetChat.canSend || sending || draft.trim().length === 0}
              >
                {sending ? t("sideChatSending") : t("sideChatSend")}
              </Button>
            </div>
          </form>
        </footer>
      </aside>
    </>
  );
}
