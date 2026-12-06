import { useId, useLayoutEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import type { TaskStageDto } from "@shared/types";
import { Field } from "@/components/ui/field";
import { useTranslator } from "@/lib/language";

type Stage = Pick<TaskStageDto, "id" | "name" | "position">;
type Mention = { start: number; end: number; query: string };

export function CommentStageField({ body, onBodyChange, options, selected, onSelect, onRemove, onAddAll }: {
  body: string;
  onBodyChange: (body: string) => void;
  options: Stage[];
  selected: Stage[];
  onSelect: (id: string) => void;
  onRemove: (id: string) => void;
  onAddAll: () => void;
}) {
  const t = useTranslator();
  const menuId = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const restoreCaret = useRef<number | null>(null);
  const [mention, setMention] = useState<Mention | null>(null);
  const [index, setIndex] = useState(0);
  const matches = mention ? options.filter((stage) => stage.name.toLowerCase().includes(mention.query.toLowerCase())) : [];
  const selectedIds = new Set(selected.map((stage) => stage.id));
  const unselected = options.filter((stage) => !selectedIds.has(stage.id));
  const canAddAll = mention?.query === "" && unselected.length > 0;
  const entries = [...matches.map((stage) => ({ kind: "stage" as const, stage })), ...(canAddAll ? [{ kind: "all" as const }] : [])];
  const active = entries[index] ?? entries[0];
  const activeId = active && (active.kind === "stage" ? `${menuId}-${active.stage.id}` : `${menuId}-all`);

  useLayoutEffect(() => {
    if (restoreCaret.current === null) return;
    input.current?.setSelectionRange(restoreCaret.current, restoreCaret.current);
    restoreCaret.current = null;
  }, [body]);

  useLayoutEffect(() => {
    const box = menu.current;
    const row = activeId ? document.getElementById(activeId) : null;
    if (!box || !row) return;
    const bounds = box.getBoundingClientRect();
    const selected = row.getBoundingClientRect();
    if (selected.top < bounds.top) box.scrollTop += selected.top - bounds.top;
    if (selected.bottom > bounds.bottom) box.scrollTop += selected.bottom - bounds.bottom;
  }, [activeId]);

  function updateMention(text: string, start: number, end: number) {
    // This is editor UI only. A typed @ never becomes a target without selection.
    const token = options.length && start === end ? /(?:^|[^A-Za-z0-9_@])@([^\s@]*)$/.exec(text.slice(0, end)) : null;
    setMention(token ? { start: end - token[1]!.length - 1, end, query: token[1]! } : null);
    setIndex(0);
  }

  function choose(stage: Stage) {
    if (!mention) return;
    restoreCaret.current = mention.start;
    onBodyChange(body.slice(0, mention.start) + body.slice(mention.end));
    onSelect(stage.id);
    setMention(null);
    input.current?.focus({ preventScroll: true });
  }

  function chooseAll() {
    if (!mention) return;
    restoreCaret.current = mention.start;
    onBodyChange(body.slice(0, mention.start) + body.slice(mention.end));
    onAddAll();
    setMention(null);
    input.current?.focus({ preventScroll: true });
  }

  return (
    <div className="comment-stage-field" onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setMention(null);
    }}>
      {selected.length > 0 ? <div className="comment-targets" role="group" aria-label={t("commentStageTargets")}>
        {selected.map((stage) => <button key={stage.id} type="button" className="comment-target comment-target-remove"
          data-stage-id={stage.id} aria-label={t("commentStageClearNamed", stage.position + 1, stage.name)}
          onClick={() => onRemove(stage.id)}>
          <span>#{stage.position + 1} {stage.name}</span>
          <X size={13} aria-hidden="true" />
        </button>)}
      </div> : null}
      <Field label={t("comment")} hint={options.length ? t("commentStageHint") : undefined}>
        <textarea ref={input} value={body} placeholder={t("writeToPeopleInLater")}
          aria-controls={active ? menuId : undefined} aria-activedescendant={activeId} aria-autocomplete={options.length ? "list" : undefined}
          onChange={(event) => {
            const { value, selectionStart, selectionEnd } = event.currentTarget;
            onBodyChange(value);
            if (!(event.nativeEvent as InputEvent).isComposing) updateMention(value, selectionStart, selectionEnd);
          }}
          onCompositionEnd={(event) => {
            const { value, selectionStart, selectionEnd } = event.currentTarget;
            updateMention(value, selectionStart, selectionEnd);
          }}
          onClick={() => setMention(null)}
          onKeyDown={(event) => {
            // Safari can report a composing Enter as keyCode 229 without isComposing.
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (!active) {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
              return;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setMention(null);
            } else if (active && !event.shiftKey && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
              event.preventDefault();
              const next = entries.indexOf(active) + (event.key === "ArrowDown" ? 1 : -1);
              setIndex((next + entries.length) % entries.length);
            } else if (active && !event.shiftKey && event.key === "Enter") {
              event.preventDefault();
              if (active.kind === "stage") choose(active.stage);
              else chooseAll();
            } else if (event.key !== "Shift" && event.key !== "Enter" && event.key.length !== 1 && event.key !== "Backspace" && event.key !== "Delete") {
              setMention(null);
            }
          }} />
      </Field>
      {active ? <div id={menuId} ref={menu} className="comment-stage-options" role="listbox" aria-label={t("commentStageList")}>
        {matches.map((stage) => <button key={stage.id} id={`${menuId}-${stage.id}`} type="button" role="option" data-stage-id={stage.id}
          aria-selected={active.kind === "stage" && stage.id === active.stage.id} tabIndex={-1}
          onMouseDown={(event) => event.preventDefault()} onClick={() => choose(stage)}>
          <span className="tiny">#{stage.position + 1}</span><span>{stage.name}</span>
        </button>)}
        {canAddAll ? <button id={`${menuId}-all`} type="button" role="option" data-action="all"
          aria-selected={active.kind === "all"} tabIndex={-1} onMouseDown={(event) => event.preventDefault()} onClick={chooseAll}>
          <span className="tiny" aria-hidden="true">…</span><span>{t("commentStageAllNamed")}</span>
        </button> : null}
      </div> : null}
    </div>
  );
}
