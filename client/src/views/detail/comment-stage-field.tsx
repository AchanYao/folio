import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import type { ClipboardEvent, ReactNode, Ref } from "react";
import type { CommentMention } from "@shared/dto/collaboration";
import type { TaskStageDto } from "@shared/dto/workflow";
import { commentMentionLabel } from "@shared/comment-mentions";
import { Field } from "@/components/ui/field";
import { useTranslator } from "@/lib/language";

type Stage = Pick<TaskStageDto, "id" | "name" | "position">;
type Token = { start: number; end: number; query: string };

function nativeEdit(previousBody: string, nextBody: string, caret: number) {
  let prefix = 0;
  while (prefix < previousBody.length && prefix < nextBody.length && previousBody[prefix] === nextBody[prefix]) prefix++;
  let suffix = 0;
  while (suffix < previousBody.length - prefix && suffix < nextBody.length - prefix
    && previousBody[previousBody.length - 1 - suffix] === nextBody[nextBody.length - 1 - suffix]) suffix++;
  const delta = nextBody.length - previousBody.length;
  const removed = previousBody.length - prefix - suffix;
  // The caret disambiguates equivalent splices, e.g. typing @ immediately before an @ label.
  const caretStart = caret - (removed + delta);
  const oldStart = caretStart >= 0 && caretStart <= prefix
    && previousBody.slice(caretStart + removed) === nextBody.slice(caret) ? caretStart : prefix;
  return { start: oldStart, end: oldStart + removed, text: nextBody.slice(oldStart, oldStart + removed + delta) };
}

function MentionOverlay({ body, mentions, viewportRef }: { body: string; mentions: CommentMention[]; viewportRef: Ref<HTMLDivElement> }) {
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const mention of mentions) {
    if (mention.start < cursor || mention.end > body.length) continue;
    parts.push(body.slice(cursor, mention.start));
    parts.push(<span key={`${mention.stageId}:${mention.start}`} className="comment-mention"
      data-stage-id={mention.stageId} data-start={mention.start} data-end={mention.end} data-label={mention.label}>
      {body.slice(mention.start, mention.end)}
    </span>);
    cursor = mention.end;
  }
  parts.push(body.slice(cursor), body.endsWith("\n") ? "\u200b" : null);
  return <div ref={viewportRef} className="comment-mention-overlay" aria-hidden="true">{parts}</div>;
}

export function CommentStageField({ body, mentions, options, onChange, focusTick, label, placeholder, onPaste }: {
  body: string;
  mentions: CommentMention[];
  options: Stage[];
  onChange: (body: string, mentions: CommentMention[]) => void;
  focusTick?: number;
  label?: string;
  placeholder?: string;
  onPaste?: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
}) {
  const t = useTranslator();
  const menuId = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const restoreCaret = useRef<number | null>(null);
  const replacementRange = useRef<{ start: number; end: number } | null>(null);
  const [token, setToken] = useState<Token | null>(null);
  const [index, setIndex] = useState(0);
  const mentionedIds = new Set(mentions.map((mention) => mention.stageId));
  const available = options.filter((stage) => !mentionedIds.has(stage.id));
  const matches = token ? available.filter((stage) => stage.name.toLowerCase().includes(token.query.toLowerCase())) : [];
  const canAddAll = token?.query === "" && available.length > 0;
  const entries = [...matches.map((stage) => ({ kind: "stage" as const, stage })), ...(canAddAll ? [{ kind: "all" as const }] : [])];
  const active = entries[index] ?? entries[0];
  const activeId = active && (active.kind === "stage" ? `${menuId}-${active.stage.id}` : `${menuId}-all`);

  function syncOverlay() {
    const textarea = input.current;
    const painted = overlay.current;
    if (!textarea || !painted) return;
    painted.scrollTop = textarea.scrollTop;
    painted.scrollLeft = textarea.scrollLeft;
  }

  useLayoutEffect(() => {
    if (restoreCaret.current === null) return;
    input.current?.setSelectionRange(restoreCaret.current, restoreCaret.current);
    restoreCaret.current = null;
  }, [body]);

  useLayoutEffect(() => {
    const textarea = input.current;
    const painted = overlay.current;
    if (!textarea || !painted) return;
    painted.scrollTop = textarea.scrollTop;
    painted.scrollLeft = textarea.scrollLeft;
  }, [body, mentions]);

  const focusEnd = useEffectEvent(() => {
    const textarea = input.current;
    if (!textarea) return;
    textarea.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  });
  useLayoutEffect(() => {
    if (!focusTick) return;
    focusEnd();
  }, [focusTick]);

  useLayoutEffect(() => {
    const box = menu.current;
    const row = activeId ? document.getElementById(activeId) : null;
    if (!box || !row) return;
    const bounds = box.getBoundingClientRect();
    const selected = row.getBoundingClientRect();
    if (selected.top < bounds.top) box.scrollTop += selected.top - bounds.top;
    if (selected.bottom > bounds.bottom) box.scrollTop += selected.bottom - bounds.bottom;
  }, [activeId]);

  function updateToken(text: string, start: number, end: number) {
    // A typed @ is only a menu trigger; it never becomes a target without an explicit choice.
    const match = options.length && start === end ? /(?:^|[^\p{L}\p{N}_@])@([^\s@]*)$/u.exec(text.slice(0, start)) : null;
    setToken(match ? { start: start - match[1]!.length - 1, end: start, query: match[1]! } : null);
    setIndex(0);
  }

  function removeMention(mention: CommentMention) {
    let start = mention.start;
    let end = mention.end;
    // Drop one separator with the label so atomic removal does not leave a double space.
    if (body[end] === " ") end++;
    else if (start > 0 && body[start - 1] === " ") start--;
    replaceRange(start, end, "", true);
    setToken(null);
  }

  function atomicRange(start: number, end: number) {
    if (start === end) {
      const containing = mentions.find((mention) => mention.start < start && start < mention.end);
      return containing ? { start: containing.end, end: containing.end } : { start, end };
    }
    for (const mention of mentions) {
      if (mention.start < end && mention.end > start) {
        start = Math.min(start, mention.start);
        end = Math.max(end, mention.end);
      }
    }
    return { start, end };
  }

  function replaceRange(start: number, end: number, text: string, restore = false) {
    const range = atomicRange(start, end);
    const nextBody = body.slice(0, range.start) + text + body.slice(range.end);
    const caret = range.start + text.length;
    const delta = text.length - (range.end - range.start);
    if (restore || start !== range.start || end !== range.end) restoreCaret.current = caret;
    onChange(nextBody, mentions.flatMap((mention) => {
      if (mention.end <= range.start) return [mention];
      if (mention.start >= range.end) return [{ ...mention, start: mention.start + delta, end: mention.end + delta }];
      return [];
    }));
    return { nextBody, caret };
  }

  function deleteIfMention(textarea: HTMLTextAreaElement, backward: boolean): boolean {
    const { selectionStart: start, selectionEnd: end } = textarea;
    if (start !== end) {
      if (!mentions.some((mention) => mention.start < end && mention.end > start)) return false;
      replaceRange(start, end, "", true);
      setToken(null);
      return true;
    }
    const mention = mentions.find((item) => backward ? start > item.start && start <= item.end : start >= item.start && start < item.end);
    if (!mention) return false;
    removeMention(mention);
    return true;
  }

  // Soft keyboards need not emit a keydown for deletion. React's beforeinput handler does not cover that native event.
  const beforeInput = useEffectEvent((event: InputEvent) => {
    const textarea = input.current;
    if (!textarea || event.isComposing || !event.cancelable) return;
    replacementRange.current = null;
    if (event.inputType === "deleteContentBackward" || event.inputType === "deleteContentForward") {
      if (deleteIfMention(textarea, event.inputType === "deleteContentBackward")) event.preventDefault();
    } else if (event.inputType.startsWith("insert")) alignSelection();
  });
  useEffect(() => {
    const textarea = input.current;
    if (!textarea) return;
    const receive = (event: InputEvent) => beforeInput(event);
    textarea.addEventListener("beforeinput", receive);
    return () => textarea.removeEventListener("beforeinput", receive);
  }, []);

  function insertMentions(stages: Stage[]) {
    if (!token) return;
    const labels = stages.map((stage) => ({ stage, label: commentMentionLabel(stage) }));
    const text = labels.map(({ label }) => label).join(" ");
    const { start, end } = token;
    const delta = text.length - (end - start);
    const next = mentions.flatMap((mention) => {
      if (mention.end <= start) return [mention];
      if (mention.start >= end) return [{ ...mention, start: mention.start + delta, end: mention.end + delta }];
      return [];
    });
    let offset = start;
    for (const { stage, label } of labels) {
      next.push({ stageId: stage.id, label, start: offset, end: offset + label.length });
      offset += label.length + 1;
    }
    restoreCaret.current = start + text.length;
    setToken(null);
    onChange(body.slice(0, start) + text + body.slice(end), next.sort((left, right) => left.start - right.start));
    input.current?.focus({ preventScroll: true });
  }

  function alignSelection() {
    const textarea = input.current;
    if (!textarea) return;
    const { selectionStart, selectionEnd, selectionDirection } = textarea;
    const { start, end } = atomicRange(selectionStart, selectionEnd);
    // Retain the actual replacement range: input text can share a prefix with the old label.
    replacementRange.current = start < end ? { start, end } : null;
    if (start !== selectionStart || end !== selectionEnd) textarea.setSelectionRange(start, end, selectionDirection);
  }

  return (
    <div className="comment-stage-field" onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) {
        setToken(null);
        replacementRange.current = null;
      }
    }}>
      <Field label={label ?? t("comment")} hint={options.length ? t("commentStageHint") : t("commentShortcutHint")}>
        <div className="comment-editor">
          <MentionOverlay body={body} mentions={mentions} viewportRef={overlay} />
          <textarea ref={input} value={body} placeholder={placeholder ?? t("writeToPeopleInLater")}
            aria-controls={active ? menuId : undefined} aria-activedescendant={activeId} aria-autocomplete={options.length ? "list" : undefined}
            onScroll={syncOverlay}
            onPaste={onPaste}
            onCompositionStart={alignSelection}
            onCut={(event) => {
              const { selectionStart, selectionEnd } = event.currentTarget;
              if (selectionStart === selectionEnd) return;
              const { start, end } = atomicRange(selectionStart, selectionEnd);
              if (start === selectionStart && end === selectionEnd) return;
              event.clipboardData.setData("text/plain", body.slice(start, end));
              event.preventDefault();
              replaceRange(start, end, "", true);
              setToken(null);
            }}
            onChange={(event) => {
              const { value, selectionStart, selectionEnd } = event.currentTarget;
              const range = replacementRange.current;
              replacementRange.current = null;
              if (value === body) return;
              const insertedEnd = range ? value.length - (body.length - range.end) : 0;
              const { start, end, text } = range && insertedEnd >= range.start
                && value.startsWith(body.slice(0, range.start)) && value.slice(insertedEnd) === body.slice(range.end)
                ? { ...range, text: value.slice(range.start, insertedEnd) }
                : nativeEdit(body, value, selectionStart);
              const { nextBody, caret } = replaceRange(start, end, text);
              if (!(event.nativeEvent as InputEvent).isComposing) {
                if (nextBody === value) updateToken(value, selectionStart, selectionEnd);
                else updateToken(nextBody, caret, caret);
              }
            }}
            onCompositionEnd={(event) => {
              const { value, selectionStart, selectionEnd } = event.currentTarget;
              updateToken(value, selectionStart, selectionEnd);
            }}
            onClick={() => setToken(null)}
            onKeyDown={(event) => {
              // Safari can report a composing Enter as keyCode 229 without isComposing.
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              const textarea = event.currentTarget;
              const { selectionStart, selectionEnd } = textarea;
              const isSubmitShortcut = event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey;
              if (active) {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setToken(null);
                } else if (!event.shiftKey && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
                  event.preventDefault();
                  const next = entries.indexOf(active) + (event.key === "ArrowDown" ? 1 : -1);
                  setIndex((next + entries.length) % entries.length);
                } else if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
                  event.preventDefault();
                  if (active.kind === "stage") insertMentions([active.stage]);
                  else insertMentions(available);
                } else if (isSubmitShortcut) {
                  event.preventDefault();
                  setToken(null);
                  if (!event.repeat) textarea.form?.requestSubmit();
                } else if (event.key === "ArrowLeft" || event.key === "ArrowRight" || event.key === "Home" || event.key === "End") {
                  setToken(null);
                }
                return;
              }
              if (!event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
                if (event.key === "Backspace" || event.key === "Delete") {
                  if (deleteIfMention(textarea, event.key === "Backspace")) {
                    event.preventDefault();
                    return;
                  }
                } else if (event.key === "ArrowLeft" && selectionStart === selectionEnd) {
                  const mention = mentions.find((item) => selectionStart > item.start && selectionStart <= item.end);
                  if (mention) {
                    event.preventDefault();
                    textarea.setSelectionRange(mention.start, mention.start);
                    return;
                  }
                } else if (event.key === "ArrowRight" && selectionStart === selectionEnd) {
                  const mention = mentions.find((item) => selectionStart >= item.start && selectionStart < item.end);
                  if (mention) {
                    event.preventDefault();
                    textarea.setSelectionRange(mention.end, mention.end);
                    return;
                  }
                }
              }
              if (isSubmitShortcut) {
                event.preventDefault();
                if (!event.repeat) textarea.form?.requestSubmit();
              }
            }} />
        </div>
      </Field>
      {active ? <div id={menuId} ref={menu} className="comment-stage-options" role="listbox" aria-label={t("commentStageList")}>
        {matches.map((stage) => <button key={stage.id} id={`${menuId}-${stage.id}`} type="button" role="option" data-stage-id={stage.id}
          aria-selected={active.kind === "stage" && stage.id === active.stage.id} tabIndex={-1}
          onMouseDown={(event) => event.preventDefault()} onClick={() => insertMentions([stage])}>
          <span className="tiny">#{stage.position + 1}</span><span>{stage.name}</span>
        </button>)}
        {canAddAll ? <button id={`${menuId}-all`} type="button" role="option" data-action="all"
          aria-selected={active.kind === "all"} tabIndex={-1} onMouseDown={(event) => event.preventDefault()} onClick={() => insertMentions(available)}>
          <span className="tiny" aria-hidden="true">…</span><span>{t("commentStageAllNamed")}</span>
        </button> : null}
      </div> : null}
    </div>
  );
}