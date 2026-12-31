import { useCallback, useEffect, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { AgentCommandDto, DirectorySuggestionEntryDto } from "@shared/dto/workspace-controls";
import { fetchDirectorySuggestionsApi } from "./api";
import {
  buildMentionItems,
  buildSlashItems,
  detectCompletionTrigger,
  type CompletionItem,
  type CompletionTrigger,
} from "./slash-mention-popover";

export function useSlashMention({
  enabled,
  connectionId,
  workspaceId,
  commands,
  text,
  onReplaceText,
}: {
  enabled: boolean;
  connectionId: string | null;
  workspaceId: string | null;
  commands: readonly AgentCommandDto[];
  text: string;
  onReplaceText: (nextText: string, nextCaret: number) => void;
}) {
  const [trigger, setTrigger] = useState<CompletionTrigger | null>(null);
  const [mentionEntries, setMentionEntries] = useState<DirectorySuggestionEntryDto[]>([]);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);

  useEffect(() => {
    if (!enabled) setTrigger(null);
  }, [enabled]);

  useEffect(() => {
    if (!enabled || !trigger || trigger.kind !== "mention" || !connectionId || !workspaceId) {
      setMentionEntries([]);
      setMentionLoading(false);
      return;
    }
    let cancelled = false;
    setMentionLoading(true);
    const timer = window.setTimeout(() => {
      void fetchDirectorySuggestionsApi(connectionId, {
        query: trigger.query,
        workspaceId,
        includeFiles: true,
        includeDirectories: true,
        limit: 12,
      })
        .then((res) => { if (!cancelled) setMentionEntries(res.entries); })
        .catch(() => { if (!cancelled) setMentionEntries([]); })
        .finally(() => { if (!cancelled) setMentionLoading(false); });
    }, 120);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [enabled, connectionId, workspaceId, trigger]);

  const items: CompletionItem[] = useMemo(() => {
    if (!enabled || !trigger) return [];
    return trigger.kind === "slash"
      ? buildSlashItems(commands, trigger.query)
      : buildMentionItems(mentionEntries);
  }, [enabled, trigger, commands, mentionEntries]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [trigger?.kind, trigger?.query]);

  const onTextCaretChange = useCallback((value: string, caret: number) => {
    if (!enabled) {
      setTrigger(null);
      return;
    }
    setTrigger(detectCompletionTrigger(value, caret));
  }, [enabled]);

  const closeTrigger = useCallback(() => setTrigger(null), []);

  const applyItem = useCallback((item: CompletionItem) => {
    if (!trigger) return;
    const next = `${text.slice(0, trigger.start)}${item.insertText}${text.slice(trigger.end)}`;
    const nextCaret = trigger.start + item.insertText.length;
    setTrigger(null);
    onReplaceText(next, nextCaret);
  }, [trigger, text, onReplaceText]);

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLTextAreaElement>): boolean => {
    // INV-8: strict IME composition guard
    if (event.nativeEvent.isComposing || event.keyCode === 229) return false;
    if (!enabled || !trigger) return false;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setSelectedIndex((i) => (items.length > 0 ? (i + 1) % items.length : 0));
      return true;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setSelectedIndex((i) => (items.length > 0 ? (i - 1 + items.length) % items.length : 0));
      return true;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      if (items[selectedIndex]) {
        event.preventDefault();
        applyItem(items[selectedIndex]!);
        return true;
      }
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setTrigger(null);
      return true;
    }
    return false;
  }, [enabled, trigger, items, selectedIndex, applyItem]);

  return {
    trigger: enabled ? trigger : null,
    items,
    selectedIndex,
    mentionLoading,
    onTextCaretChange,
    closeTrigger,
    applyItem,
    handleKeyDown,
  };
}
