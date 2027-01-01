import type { CommentMention } from "@shared/dto/collaboration";

export type TextSelectionRange = {
  start: number;
  end: number;
};

export type DictationInsertResult = {
  text: string;
  caret: number;
  mentions: CommentMention[];
};

function alignAtomicRange(
  start: number,
  end: number,
  mentions: readonly CommentMention[],
): TextSelectionRange {
  if (mentions.length === 0) return { start, end };
  if (start === end) {
    const inside = mentions.find((mention) => mention.start < start && start < mention.end);
    return inside ? { start: inside.end, end: inside.end } : { start, end };
  }
  let nextStart = start;
  let nextEnd = end;
  for (const mention of mentions) {
    if (mention.start < nextEnd && mention.end > nextStart) {
      nextStart = Math.min(nextStart, mention.start);
      nextEnd = Math.max(nextEnd, mention.end);
    }
  }
  return { start: nextStart, end: nextEnd };
}

/**
 * Lossless insertion of dictated text at the tracked caret or selection range.
 * Never overwrites surrounding draft text, and shifts CommentMention offsets consistently.
 */
export function insertDictationText(
  text: string,
  selection: TextSelectionRange | null,
  inserted: string,
  mentions: readonly CommentMention[] = [],
): DictationInsertResult {
  const len = text.length;
  const rawStart = selection ? Math.max(0, Math.min(len, selection.start)) : len;
  const rawEnd = selection ? Math.max(rawStart, Math.min(len, selection.end)) : len;
  const range = alignAtomicRange(rawStart, rawEnd, mentions);
  const nextText = text.slice(0, range.start) + inserted + text.slice(range.end);
  const caret = range.start + inserted.length;
  const delta = inserted.length - (range.end - range.start);
  const nextMentions = mentions.flatMap<CommentMention>((mention) => {
    if (mention.end <= range.start) return [mention];
    if (mention.start >= range.end) {
      return [{ ...mention, start: mention.start + delta, end: mention.end + delta }];
    }
    return [];
  });
  return { text: nextText, caret, mentions: nextMentions };
}
