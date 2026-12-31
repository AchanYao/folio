import type { CommentDto, CommentMention, CommentNotification } from "@shared/dto/collaboration";
import type { CommentKind } from "@shared/vocab";

export const GROUP_WINDOW_MS = 5 * 60 * 1000;

export type CommentRow = {
  rowKey: string;
  commentId: string;
  at: string;
  actorType: "human" | "agent" | "system";
  actorName: string;
  body: string;
  mentions: CommentMention[];
  notifications: CommentNotification[];
  comment: CommentDto;
};

export type CommentGroup = {
  key: string;
  actorType: CommentRow["actorType"];
  actorName: string;
  rows: CommentRow[];
};

export type OpenCommentEntry = {
  key: string;
  commentId: string;
  itemId: string | null;
  ref: string;
  kind: CommentKind;
  summary: string;
};

export function commentTimeline(comments: CommentDto[]): CommentRow[] {
  return comments.map((item) => ({
    rowKey: `c:${item.id}`,
    commentId: item.id,
    at: item.createdAt,
    actorType: item.actorType,
    actorName: item.actorName,
    body: item.body,
    mentions: item.mentions ?? [],
    notifications: item.notifications ?? [],
    comment: item,
  })).sort((left, right) => left.at.localeCompare(right.at));
}

export function groupRows(rows: CommentRow[]): CommentGroup[] {
  const groups: CommentGroup[] = [];
  for (const row of rows) {
    const previous = groups.at(-1);
    if (previous && previous.actorType === row.actorType && previous.actorName === row.actorName) {
      const last = previous.rows.at(-1)!;
      if (Date.parse(row.at) - Date.parse(last.at) <= GROUP_WINDOW_MS) {
        previous.rows.push(row);
        continue;
      }
    }
    groups.push({ key: `g:${row.rowKey}`, actorType: row.actorType, actorName: row.actorName, rows: [row] });
  }
  return groups;
}

export function buildOpenEntries(comments: CommentDto[]): OpenCommentEntry[] {
  const entries: OpenCommentEntry[] = [];
  for (const comment of comments) {
    const commentReference = comment.ref || `#C${comment.seq}`;
    if (comment.status === "open") {
      entries.push({
        key: `${comment.id}:comment`, commentId: comment.id, itemId: null, ref: commentReference,
        kind: comment.kind, summary: comment.summary || comment.body.slice(0, 200),
      });
    }
    for (const item of comment.items ?? []) {
      if (item.status !== "open") continue;
      entries.push({
        key: `${comment.id}:${item.id}`, commentId: comment.id, itemId: item.id,
        ref: `${commentReference}.${item.id}`, kind: item.kind, summary: item.text,
      });
    }
  }
  return entries;
}

export function trimmedDraft(body: string, mentions: CommentMention[]) {
  const text = body.trim();
  const lead = body.length - body.trimStart().length;
  const tail = body.trimEnd().length;
  return {
    body: text,
    mentions: mentions.flatMap((mention) => {
      if (mention.end <= lead || mention.start >= tail) return [];
      const start = Math.max(0, mention.start - lead);
      const end = Math.min(text.length, mention.end - lead);
      return end > start ? [{ ...mention, start, end }] : [];
    }),
  };
}

export function sameMentions(left: readonly CommentMention[], right: readonly CommentMention[]) {
  return left.length === right.length && left.every((mention, index) => {
    const other = right[index]!;
    return mention.stageId === other.stageId && mention.label === other.label
      && mention.start === other.start && mention.end === other.end;
  });
}
