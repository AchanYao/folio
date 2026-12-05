import { useId, useLayoutEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import type { TaskStageDto } from "@shared/types";
import { Field } from "@/components/ui/field";
import { useTranslator } from "@/lib/language";

type Stage = Pick<TaskStageDto, "id" | "name" | "position">;
type Mention = { start: number; end: number; query: string };

export function CommentStageField({ body, onBodyChange, options, target, onTargetChange }: {
  body: string;
  onBodyChange: (body: string) => void;
  options: Stage[];
  target: Stage | undefined;
  onTargetChange: (id: string | null) => void;
}) {
  const t = useTranslator();
  const menuId = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const restoreCaret = useRef<number | null>(null);
  const [mention, setMention] = useState<Mention | null>(null);
  const [index, setIndex] = useState(0);
  const matches = mention ? options.filter((stage) => stage.name.toLowerCase().includes(mention.query.toLowerCase())) : [];
  const active = matches[index] ?? matches[0];
  const activeId = active && `${menuId}-${active.id}`;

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
    onTargetChange(stage.id);
    setMention(null);
    input.current?.focus({ preventScroll: true });
  }

  return (
    <div className="comment-stage-field" onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setMention(null);
    }}>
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
            if (event.nativeEvent.isComposing || !mention) return;
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setMention(null);
            } else if (active && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
              event.preventDefault();
              const next = matches.indexOf(active) + (event.key === "ArrowDown" ? 1 : -1);
              setIndex((next + matches.length) % matches.length);
            } else if (active && event.key === "Enter") {
              event.preventDefault();
              choose(active);
            } else if (event.key !== "Shift" && event.key !== "Enter" && event.key.length !== 1 && event.key !== "Backspace" && event.key !== "Delete") {
              setMention(null);
            }
          }} />
      </Field>
      {active ? <div id={menuId} ref={menu} className="comment-stage-options" role="listbox" aria-label={t("commentStageList")}>
        {matches.map((stage) => <button key={stage.id} id={`${menuId}-${stage.id}`} type="button" role="option"
          aria-selected={stage.id === active.id} tabIndex={-1} onMouseDown={(event) => event.preventDefault()} onClick={() => choose(stage)}>
          <span className="tiny">#{stage.position + 1}</span><span>{stage.name}</span>
        </button>)}
      </div> : null}
      {target ? <div className="comment-stage-target">
        <span>{t("commentStageTarget", target.position + 1, target.name)}</span>
        <button type="button" aria-label={t("commentStageClear")} onClick={() => {
          onTargetChange(null);
          input.current?.focus();
        }}><X size={14} aria-hidden="true" /></button>
      </div> : null}
    </div>
  );
}
