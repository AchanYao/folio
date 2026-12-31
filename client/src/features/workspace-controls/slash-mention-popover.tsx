import { X } from "lucide-react";
import type { AgentCommandDto, DirectorySuggestionEntryDto } from "@shared/dto/workspace-controls";
import { Badge } from "@/components/ui/badge";
import { useTranslator } from "@/lib/language";

export type CompletionTrigger =
  | { kind: "slash"; query: string; start: number; end: number }
  | { kind: "mention"; query: string; start: number; end: number };

export function detectCompletionTrigger(text: string, caret: number): CompletionTrigger | null {
  const before = text.slice(0, caret);
  const slashMatch = /(?:^|\s)\/([^\s]*)$/.exec(before);
  if (slashMatch) {
    const tokenStart = before.length - slashMatch[1]!.length - 1;
    return { kind: "slash", query: slashMatch[1] ?? "", start: tokenStart, end: caret };
  }
  const mentionMatch = /(?:^|\s)@([^\s]*)$/.exec(before);
  if (mentionMatch) {
    const tokenStart = before.length - mentionMatch[1]!.length - 1;
    return { kind: "mention", query: mentionMatch[1] ?? "", start: tokenStart, end: caret };
  }
  return null;
}

export type CompletionItem = {
  id: string;
  label: string;
  description?: string;
  badge: string;
  insertText: string;
};

export function buildSlashItems(commands: readonly AgentCommandDto[], query: string): CompletionItem[] {
  const needle = query.trim().toLowerCase();
  return commands
    .filter((cmd) => !needle || cmd.name.toLowerCase().includes(needle) || cmd.description.toLowerCase().includes(needle))
    .slice(0, 12)
    .map((cmd) => ({
      id: `${cmd.kind}:${cmd.name}`,
      label: `/${cmd.name}${cmd.argumentHint ? ` ${cmd.argumentHint}` : ""}`,
      description: cmd.description,
      badge: cmd.kind,
      insertText: `/${cmd.name} `,
    }));
}

export function buildMentionItems(entries: readonly DirectorySuggestionEntryDto[]): CompletionItem[] {
  return entries.slice(0, 12).map((entry) => ({
    id: `${entry.kind}:${entry.path}`,
    label: entry.path,
    badge: entry.kind,
    insertText: `@${entry.path} `,
  }));
}

export function SlashMentionPopover({
  trigger,
  items,
  selectedIndex,
  loading = false,
  onSelect,
  onClose,
}: {
  trigger: CompletionTrigger;
  items: CompletionItem[];
  selectedIndex: number;
  loading?: boolean;
  onSelect: (item: CompletionItem) => void;
  onClose: () => void;
}) {
  const t = useTranslator();
  const title = trigger.kind === "slash" ? t("ctrlSlashTitle") : t("ctrlMentionTitle");

  return (
    <div className="ws-completion-popover" role="listbox" aria-label={title}>
      <div className="ws-pop-head">
        <strong>{title}</strong>
        <button type="button" className="ws-icon-close" aria-label={t("cancel")} onClick={onClose}>
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      {loading ? (
        <p className="meta ws-completion-empty">{t("ctrlCompletionLoading")}</p>
      ) : items.length === 0 ? (
        <p className="meta ws-completion-empty">{t("ctrlCompletionEmpty")}</p>
      ) : (
        <div className="ws-completion-list">
          {items.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              role="option"
              aria-selected={idx === selectedIndex}
              className="ws-completion-row"
              onMouseDown={(event) => {
                event.preventDefault();
                onSelect(item);
              }}
            >
              <span className="ws-completion-main">
                <strong className="mono">{item.label}</strong>
                {item.description ? <span className="meta">{item.description}</span> : null}
              </span>
              <Badge tone={item.badge === "skill" ? "success" : "neutral"}>{item.badge}</Badge>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
