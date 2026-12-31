import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import type { ClipboardEvent, CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode, Ref, RefObject } from "react";
import { createPortal } from "react-dom";
import type { CommentMention } from "@shared/dto/collaboration";
import type { TaskStageDto } from "@shared/dto/workflow";
import { commentMentionLabel } from "@shared/comment-mentions";
import { Field } from "@/components/ui/field";
import { useTranslator } from "@/lib/language";
import { getOverlayPortalTarget, getReadingBounds, getVisualViewportBox } from "./comment-dock-geometry";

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

export function CommentStageField({ body, mentions, options, onChange, focusTick, label, placeholder, onPaste, docked = false, preventScroll = false, onMentionMenuOpen, externalTextareaRef, onCaretChange, onExtraKeyDown }: {
  body: string;
  mentions: CommentMention[];
  options: Stage[];
  onChange: (body: string, mentions: CommentMention[]) => void;
  focusTick?: number;
  label?: string;
  placeholder?: string;
  onPaste?: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  docked?: boolean;
  preventScroll?: boolean;
  onMentionMenuOpen?: () => void;
  externalTextareaRef?: RefObject<HTMLTextAreaElement | null>;
  onCaretChange?: (value: string, caret: number) => void;
  onExtraKeyDown?: (event: ReactKeyboardEvent<HTMLTextAreaElement>) => boolean;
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
  const [floatingMenu, setFloatingMenu] = useState<{ style: CSSProperties; host: HTMLElement } | null>(null);
  const [inlineMaxHeight, setInlineMaxHeight] = useState<number | null>(null);
  const prevHasMenuRef = useRef(false);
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
    if (!preventScroll) textarea.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  });
  useLayoutEffect(() => {
    if (!focusTick) return;
    focusEnd();
  }, [focusTick]);

  const hasMenu = Boolean(active);
  const notifyMentionMenuOpen = useEffectEvent(() => {
    onMentionMenuOpen?.();
  });
  useLayoutEffect(() => {
    if (hasMenu && !prevHasMenuRef.current) notifyMentionMenuOpen();
    prevHasMenuRef.current = hasMenu;
  }, [hasMenu]);

  const updateMenuPlacement = useEffectEvent(() => {
    const textarea = input.current;
    if (!hasMenu || !docked || !textarea) {
      setFloatingMenu((prev) => (prev === null ? prev : null));
      setInlineMaxHeight((prev) => (prev === null ? prev : null));
      return;
    }
    const dock = textarea.closest<HTMLElement>('.comment-composer[data-docked="true"]');
    if (!dock) {
      setFloatingMenu((prev) => (prev === null ? prev : null));
      setInlineMaxHeight((prev) => (prev === null ? prev : null));
      return;
    }
    const dockRect = dock.getBoundingClientRect();
    const taRect = textarea.getBoundingClientRect();
    const vv = getVisualViewportBox();
    const reading = getReadingBounds(dock, { includeDock: false });
    const safeTop = Math.max(vv.top + 6, reading.top + 6);
    const spaceAboveDock = Math.max(0, Math.floor(dockRect.top - safeTop - 6));

    // When comfortable space exists above the docked bar, keep the menu anchored right above the bar.
    if (spaceAboveDock >= 96 || dockRect.height === 0) {
      const nextMax = spaceAboveDock > 0 ? Math.min(160, spaceAboveDock) : null;
      setFloatingMenu((prev) => (prev === null ? prev : null));
      setInlineMaxHeight((prev) => (prev === nextMax ? prev : nextMax));
      return;
    }

    // Short / keyboard-constrained viewport: portal fixed into the roomiest unobstructed band, never covering sticky chrome or dialogs.
    const { host, zIndex } = getOverlayPortalTarget(dock, "menu");
    const layoutHeight = document.documentElement.clientHeight || window.innerHeight || vv.bottom;
    const spaceBelowTa = Math.max(0, Math.floor(vv.bottom - taRect.bottom - 8));
    const spaceAboveTa = Math.max(0, Math.floor(taRect.top - safeTop - 4));
    const left = Math.max(vv.left + 8, Math.min(dockRect.left + 12, vv.right - 200));
    const width = Math.max(180, Math.min(dockRect.width - 24, vv.right - left - 8));
    let style: CSSProperties;
    if (spaceAboveDock >= 44 && spaceAboveDock >= spaceBelowTa && spaceAboveDock >= spaceAboveTa) {
      const maxHeight = Math.max(44, Math.min(160, spaceAboveDock));
      style = {
        bottom: `${Math.round(layoutHeight - dockRect.top + 6)}px`,
        left: `${Math.round(left)}px`,
        width: `${Math.round(width)}px`,
        maxHeight: `${maxHeight}px`,
        zIndex,
      };
    } else if (spaceBelowTa >= spaceAboveTa && spaceBelowTa >= 44) {
      const maxHeight = Math.max(44, Math.min(160, spaceBelowTa));
      style = {
        top: `${Math.round(Math.max(safeTop, taRect.bottom + 4))}px`,
        left: `${Math.round(left)}px`,
        width: `${Math.round(width)}px`,
        maxHeight: `${maxHeight}px`,
        zIndex,
      };
    } else {
      const maxHeight = Math.max(44, Math.min(160, Math.floor(vv.bottom - safeTop - 6)));
      const clampedBottom = Math.max(6, Math.round(layoutHeight - Math.max(safeTop + maxHeight, dockRect.top - 6)));
      style = {
        bottom: `${clampedBottom}px`,
        left: `${Math.round(left)}px`,
        width: `${Math.round(width)}px`,
        maxHeight: `${maxHeight}px`,
        zIndex,
      };
    }
    setFloatingMenu((prev) => (
      prev && prev.host === host
        && prev.style.top === style.top && prev.style.bottom === style.bottom
        && prev.style.left === style.left && prev.style.width === style.width
        && prev.style.maxHeight === style.maxHeight && prev.style.zIndex === style.zIndex
        ? prev
        : { style, host }
    ));
    setInlineMaxHeight((prev) => (prev === null ? prev : null));
  });

  useLayoutEffect(() => {
    if (!hasMenu || !docked) {
      setFloatingMenu((prev) => (prev === null ? prev : null));
      setInlineMaxHeight((prev) => (prev === null ? prev : null));
      return;
    }
    updateMenuPlacement();
    const vv = window.visualViewport;
    const onMove = () => updateMenuPlacement();
    window.addEventListener("resize", onMove);
    window.addEventListener("scroll", onMove, true);
    vv?.addEventListener("resize", onMove);
    vv?.addEventListener("scroll", onMove);
    return () => {
      window.removeEventListener("resize", onMove);
      window.removeEventListener("scroll", onMove, true);
      vv?.removeEventListener("resize", onMove);
      vv?.removeEventListener("scroll", onMove);
    };
  }, [hasMenu, docked, entries.length, body]);

  const isFloatingMenu = Boolean(floatingMenu);
  const floatingMenuMaxHeight = floatingMenu?.style.maxHeight;
  useLayoutEffect(() => {
    const box = menu.current;
    const row = activeId ? document.getElementById(activeId) : null;
    if (!box || !row) return;
    const bounds = box.getBoundingClientRect();
    const selected = row.getBoundingClientRect();
    if (selected.top < bounds.top) box.scrollTop += selected.top - bounds.top;
    if (selected.bottom > bounds.bottom) box.scrollTop += selected.bottom - bounds.bottom;
  }, [activeId, isFloatingMenu, inlineMaxHeight, floatingMenuMaxHeight]);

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
      <Field label={label ?? t("comment")} hint={docked ? undefined : (options.length ? t("commentStageHint") : t("commentShortcutHint"))}>
        <div className="comment-editor">
          <MentionOverlay body={body} mentions={mentions} viewportRef={overlay} />
          <textarea ref={(el) => { input.current = el; if (externalTextareaRef) externalTextareaRef.current = el; }} value={body} placeholder={placeholder ?? t("writeToPeopleInLater")}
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
                if (nextBody === value) {
                  updateToken(value, selectionStart, selectionEnd);
                  onCaretChange?.(value, selectionStart);
                } else {
                  updateToken(nextBody, caret, caret);
                  onCaretChange?.(nextBody, caret);
                }
              }
            }}
            onCompositionEnd={(event) => {
              const { value, selectionStart, selectionEnd } = event.currentTarget;
              updateToken(value, selectionStart, selectionEnd);
              onCaretChange?.(value, selectionStart);
            }}
            onClick={() => setToken(null)}
            onKeyDown={(event) => {
              // Safari can report a composing Enter as keyCode 229 without isComposing.
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              if (onExtraKeyDown?.(event)) return;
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
      {active ? (() => {
        const menuStyle: CSSProperties | undefined = floatingMenu?.style
          ?? (inlineMaxHeight !== null ? { maxHeight: `${inlineMaxHeight}px` } : undefined);
        const menuNode = (
          <div id={menuId} ref={menu} className="comment-stage-options" role="listbox" aria-label={t("commentStageList")}
            data-floating={floatingMenu ? "true" : undefined} style={menuStyle}>
            {matches.map((stage) => <button key={stage.id} id={`${menuId}-${stage.id}`} type="button" role="option" data-stage-id={stage.id}
              aria-selected={active.kind === "stage" && stage.id === active.stage.id} tabIndex={-1}
              onMouseDown={(event) => event.preventDefault()} onClick={() => insertMentions([stage])}>
              <span className="tiny">#{stage.position + 1}</span><span>{stage.name}</span>
            </button>)}
            {canAddAll ? <button id={`${menuId}-all`} type="button" role="option" data-action="all"
              aria-selected={active.kind === "all"} tabIndex={-1} onMouseDown={(event) => event.preventDefault()} onClick={() => insertMentions(available)}>
              <span className="tiny" aria-hidden="true">…</span><span>{t("commentStageAllNamed")}</span>
            </button> : null}
          </div>
        );
        return floatingMenu ? createPortal(menuNode, floatingMenu.host) : menuNode;
      })() : null}
    </div>
  );
}