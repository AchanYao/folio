import type { CommentDto, CommentMention } from "@shared/dto/collaboration";
import type { StageRunDto, TaskStageDto } from "@shared/dto/workflow";
import { commentMentionLabel } from "@shared/comment-mentions";
import { truncateText } from "@shared/comment-semantics";

export type CommentOutlineHeading = {
  index: number;
  level: number;
  text: string;
  highSignal: boolean;
  line: number;
};

export type FollowStage = Pick<TaskStageDto, "id" | "name" | "position"> & { status?: TaskStageDto["status"] };
export type FollowRun = Pick<StageRunDto, "id" | "taskStageId">;
export type FollowComment = Pick<CommentDto, "stageRunId" | "scopeStageId">;

const HIGH_SIGNAL_TERMS = [
  "不做", "拆出", "风险", "限制", "待确认", "待决", "未测", "跳过", "阻塞", "取舍", "冲突", "红线", "遗留", "注意", "警告", "暂不",
  "non-goal", "out of scope", "risk", "limit", "limitation", "tbd", "pending", "untested", "skipped", "blocker", "blocked",
  "trade-off", "tradeoff", "caveat", "warning", "conflict", "deferred",
];
const COMMENT_QUOTE_MAX = 800;

export function isLongComment(body: string): boolean {
  if (body.length > 260) return true;
  if (body.split(/\r?\n/).length > 6) return true;
  return /```/.test(body) || /^\s*\|.*\|\s*$/m.test(body);
}

export function extractCommentOutline(body: string): CommentOutlineHeading[] {
  const headings: CommentOutlineHeading[] = [];
  let fence: { char: string; length: number } | null = null;
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  for (const [lineIndex, line] of lines.entries()) {
    const fenceLine = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (fenceLine && fenceLine[1]![0] === fence.char && fenceLine[1]!.length >= fence.length && fenceLine[2]!.trim() === "") {
        fence = null;
      }
      continue;
    }
    if (fenceLine) {
      fence = { char: fenceLine[1]![0]!, length: fenceLine[1]!.length };
      continue;
    }
    if (/^(?: {4}|\t)/.test(line)) continue;
    if (/^ {0,3}>/.test(line)) continue;
    const match = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/.exec(line);
    if (!match) continue;
    const raw = (match[2] ?? "").trim().replace(/[ \t]+#+[ \t]*$/, "");
    const text = stripInlineMarkdown(raw);
    headings.push({
      index: headings.length,
      level: match[1]!.length,
      text,
      highSignal: isHighSignalHeading(text),
      line: lineIndex + 1,
    });
  }
  return headings;
}

export function shouldShowCommentOutline(body: string, headings: readonly CommentOutlineHeading[] = extractCommentOutline(body)): boolean {
  if (!isLongComment(body) || headings.length === 0) return false;
  return headings.length >= 2 || headings[0]!.highSignal;
}

export function formatCommentQuote(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trim());
  while (lines.length > 0 && lines[0] === "") lines.shift();
  while (lines.length > 0 && lines.at(-1) === "") lines.pop();
  if (lines.length === 0) return "";
  let joined = lines.join("\n");
  if (joined.length > COMMENT_QUOTE_MAX) joined = truncateText(joined, COMMENT_QUOTE_MAX + 1);
  return joined.split("\n").map((line) => `> ${line}`).join("\n");
}

export function resolveFollowStage(
  comment: FollowComment,
  runs: readonly FollowRun[],
  currentStageId: string | null,
  eligible: readonly FollowStage[],
): FollowStage | null {
  const byId = new Map(eligible.map((stage) => [stage.id, stage]));
  const runStageId = comment.stageRunId ? runs.find((run) => run.id === comment.stageRunId)?.taskStageId : null;
  if (runStageId && byId.has(runStageId)) return byId.get(runStageId)!;
  if (comment.scopeStageId && byId.has(comment.scopeStageId)) return byId.get(comment.scopeStageId)!;
  if (currentStageId && byId.has(currentStageId)) return byId.get(currentStageId)!;
  return eligible.find((stage) => stage.status === "active") ?? null;
}

export function buildFollowDraft({
  body,
  mentions,
  quote,
  stage,
  quoteTrailingBreak = false,
}: {
  body: string;
  mentions: readonly CommentMention[];
  quote: string | null;
  stage: FollowStage | null;
  quoteTrailingBreak?: boolean;
}): { body: string; mentions: CommentMention[] } {
  const label = stage ? commentMentionLabel(stage) : "";
  if (body.trim().length === 0) {
    if (quote && label) {
      const start = quote.length + 2;
      return {
        body: `${quote}\n\n${label} `,
        mentions: [{ stageId: stage!.id, label, start, end: start + label.length }],
      };
    }
    if (label) return { body: `${label} `, mentions: [{ stageId: stage!.id, label, start: 0, end: label.length }] };
    if (quote) return { body: `${quote}\n\n`, mentions: [] };
    return { body: "", mentions: [] };
  }
  const parts: string[] = [];
  if (quote) parts.push(quote);
  if (mentions.length === 0 && label) parts.push(`${label} `);
  if (parts.length === 0) return { body, mentions: [...mentions] };
  const separator = body.endsWith("\n\n") ? "" : body.endsWith("\n") ? "\n" : "\n\n";
  const trailing = quote && quoteTrailingBreak && !(mentions.length === 0 && label) ? "\n\n" : "";
  const tail = `${parts.join("\n\n")}${trailing}`;
  const nextBody = `${body}${separator}${tail}`;
  const nextMentions = [...mentions];
  if (mentions.length === 0 && stage) {
    const start = nextBody.length - label.length - 1;
    nextMentions.push({ stageId: stage.id, label, start, end: start + label.length });
  }
  return { body: nextBody, mentions: nextMentions };
}

function isHighSignalHeading(text: string): boolean {
  const lower = text.toLowerCase();
  return HIGH_SIGNAL_TERMS.some((term) => lower.includes(term));
}

function stripInlineMarkdown(raw: string): string {
  const held: string[] = [];
  const hold = (value: string) => {
    held.push(value);
    return `\uE100${held.length - 1}\uE101`;
  };
  let text = raw
    .replace(/\\([\\`*_{}[\]()#+\-.!~])/g, (_match, escaped: string) => hold(escaped))
    .replace(/(`+)([\s\S]*?)\1/g, (_match, _ticks: string, content: string) => hold(content.replace(/\r?\n/g, " ").trim()))
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<((?:https?:\/\/|mailto:)[^>\s]+)>/gi, "$1")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "")
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "$1")
    .replace(/(?<![\p{L}\p{N}_])__(?=\S)([\s\S]*?\S)__(?![\p{L}\p{N}_])/gu, "$1")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1")
    .replace(/\*(?=\S)([^*\n]*?\S)\*/g, "$1")
    .replace(/(?<![\p{L}\p{N}_])_(?=\S)([^_\n]*?\S)_(?![\p{L}\p{N}_])/gu, "$1");
  for (let index = held.length - 1; index >= 0; index -= 1) {
    text = text.replaceAll(`\uE100${index}\uE101`, held[index]!);
  }
  return text.trim();
}