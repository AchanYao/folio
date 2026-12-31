import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import type { Blockquote, ListItem, Nodes, Parents, Root, RootContent, Text } from "mdast";
import { gfmTable } from "micromark-extension-gfm-table";
import type { ComponentPropsWithoutRef } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import type {} from "remark-parse"; // Augments unified's Data with the parser extension slots.
import type { Processor } from "unified";
import type { CommentMention } from "@shared/dto/collaboration";
import { useTranslator } from "@/lib/language";
import { extractCommentOutline, type CommentOutlineHeading } from "./comment-outline";

function MarkdownTable({ children }: ComponentPropsWithoutRef<"table">) {
  const t = useTranslator();
  return (
    <div className="table-wrap activity-markdown-table" tabIndex={0} role="group" aria-label={t("markdownTable")}>
      <table>{children}</table>
    </div>
  );
}

type SectionHeadingProps = ComponentPropsWithoutRef<"h4"> & {
  node?: unknown;
  "data-comment-section"?: string;
  "data-comment-signal"?: string;
  "data-highlight"?: string;
};

function sectionAttributes(props: SectionHeadingProps) {
  return {
    "data-comment-section": props["data-comment-section"],
    "data-comment-signal": props["data-comment-signal"],
    "data-highlight": props["data-highlight"],
  };
}

const components: Components = {
  h1: (props) => <h4 {...sectionAttributes(props)}>{props.children}</h4>,
  h2: (props) => <h5 {...sectionAttributes(props)}>{props.children}</h5>,
  h3: (props) => <h6 {...sectionAttributes(props)}>{props.children}</h6>,
  h4: (props) => <h6 {...sectionAttributes(props)}>{props.children}</h6>,
  h5: (props) => <h6 {...sectionAttributes(props)}>{props.children}</h6>,
  h6: (props) => <h6 {...sectionAttributes(props)}>{props.children}</h6>,
  a: ({ href, children }) => href
    ? <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>
    : <>{children}</>,
  img: ({ alt }) => <>{alt}</>,
  table: MarkdownTable,
};

function activityUrl(url: string): string | undefined {
  // No base URL: neither relative nor protocol-relative destinations are allowed.
  if (!/^(https?:\/\/|mailto:)/i.test(url)) return undefined;
  try {
    new URL(url); // URL.canParse is newer than the browser build targets.
    return url;
  } catch {
    return undefined;
  }
}

function remarkGfmTable(this: Processor) {
  const data = this.data();
  // Only enable tables, not GFM autolinks, task lists, or other syntax.
  (data.micromarkExtensions ??= []).push(gfmTable());
  (data.fromMarkdownExtensions ??= []).push(gfmTableFromMarkdown());
}

function remarkLiteralHtmlBlocks() {
  function visit(parent: Root | Blockquote | ListItem) {
    parent.children.forEach((node, index) => {
      if (node.type === "html") {
        // Render literal blocks with their own boundaries and bypass prose whitespace trimming.
        parent.children[index] = {
          type: "paragraph",
          children: [],
          data: {
            hName: "div",
            hProperties: { className: ["activity-markdown-html"] },
            hChildren: [{ type: "text", value: node.value }],
          },
        };
      } else if (node.type === "blockquote") visit(node);
      else if (node.type === "list") node.children.forEach(visit);
    });
  }
  return (tree: Root) => visit(tree);
}

type PlacedMention = { marker: string; label: string; stageId: string; start: number; end: number };
type MentionPlan = { source: string; placed: PlacedMention[]; pattern: RegExp | null };

const MENTION_OPEN = "\uE000";
const MENTION_CLOSE = "\uE001";
const PROTECTED_FIELDS = ["value", "url", "title", "alt", "identifier", "label", "lang", "meta"] as const;
const VOID_HTML_TAGS: Record<string, true> = {
  area: true, base: true, br: true, col: true, embed: true, hr: true, img: true,
  input: true, link: true, meta: true, param: true, source: true, track: true, wbr: true,
};
const PHRASING_PARENTS: Record<string, true> = {
  paragraph: true, heading: true, tableCell: true, emphasis: true, strong: true,
  delete: true, link: true, linkReference: true,
};
// Autolinks and plain email addresses stay plain text: a persisted range there must not become a mention.
const PROTECTED_TOKEN = /(?<![\w.+-])(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s<>"'`]+|(?<![\w.!#$%&'*+/=?^`{|}~-])[\w.!#$%&'*+/=?^`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,}/gi;

function protectedTokenRanges(body: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  for (const match of body.matchAll(PROTECTED_TOKEN)) {
    if (match.index === undefined) continue;
    ranges.push({ start: match.index, end: match.index + match[0].length });
  }
  return ranges;
}

export function prepareMentions(body: string, mentions: CommentMention[] | undefined): MentionPlan {
  if (!mentions?.length) return { source: body, placed: [], pattern: null };
  const candidates = mentions
    .filter((mention) => Number.isInteger(mention.start) && Number.isInteger(mention.end)
      && mention.start >= 0 && mention.start < mention.end && mention.end <= body.length
      && body.slice(mention.start, mention.end) === mention.label)
    .sort((left, right) => left.start - right.start);
  const protectedRanges = protectedTokenRanges(body);
  const accepted: CommentMention[] = [];
  let lastEnd = 0;
  for (const mention of candidates) {
    // The stored offsets must still describe this exact text; stale or overlapping metadata is ignored.
    if (mention.start < lastEnd) continue;
    if (protectedRanges.some((range) => mention.start >= range.start && mention.end <= range.end)) continue;
    accepted.push(mention);
    lastEnd = mention.end;
  }
  if (!accepted.length) return { source: body, placed: [], pattern: null };
  // Markdown decodes references in text. Exclude marker prefixes present literally or via references.
  const referenceText = body.replace(/&#(x[0-9a-f]{1,6}|[0-9]{1,7});|&colon;/gi, (original, entity?: string) => {
    if (!entity) return ":";
    const code = entity[0]?.toLowerCase() === "x" ? Number.parseInt(entity.slice(1), 16) : Number(entity);
    return code === 0xe000 || (code >= 48 && code <= 58) ? String.fromCharCode(code) : original;
  });
  let nonce = 0;
  while (body.includes(`${MENTION_OPEN}${nonce}:`) || referenceText.includes(`${MENTION_OPEN}${nonce}:`)) nonce += 1;
  const prefix = `${MENTION_OPEN}${nonce}:`;
  const placed: PlacedMention[] = [];
  let source = "";
  let cursor = 0;
  accepted.forEach((mention, index) => {
    const marker = `${prefix}${index}${MENTION_CLOSE}`;
    placed.push({ marker, label: mention.label, stageId: mention.stageId, start: mention.start, end: mention.end });
    source += body.slice(cursor, mention.start) + marker;
    cursor = mention.end;
  });
  source += body.slice(cursor);
  return {
    source,
    placed,
    pattern: new RegExp(placed.map((mention) => mention.marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g"),
  };
}

function mentionNode(mention: PlacedMention): Text {
  return {
    type: "text",
    value: mention.label,
    data: {
      hName: "span",
      hProperties: {
        className: ["comment-mention"],
        "data-stage-id": mention.stageId,
        "data-start": mention.start,
        "data-end": mention.end,
      },
      // Keep the label out of Markdown/HTML parsing: it is restored as literal text.
      hChildren: [{ type: "text", value: mention.label }],
    },
  };
}

function replaceMarkers(value: string, labels: Map<string, string>, pattern: RegExp): string {
  return value.replace(pattern, (marker) => labels.get(marker) ?? marker);
}

function restoreFields(node: Nodes, labels: Map<string, string>, pattern: RegExp) {
  const record = node as unknown as Record<string, unknown>;
  for (const field of PROTECTED_FIELDS) {
    const value = record[field];
    if (typeof value === "string") record[field] = replaceMarkers(value, labels, pattern);
  }
}

function restoreSubtree(node: Nodes, labels: Map<string, string>, pattern: RegExp) {
  if (node.type === "text") {
    node.value = replaceMarkers(node.value, labels, pattern);
    return;
  }
  restoreFields(node, labels, pattern);
  if ("children" in node && Array.isArray((node as unknown as Parents).children)) {
    for (const child of (node as unknown as Parents).children) restoreSubtree(child as Nodes, labels, pattern);
  }
}

function splitText(node: Text, placed: Map<string, PlacedMention>, pattern: RegExp): Text[] {
  const parts: Text[] = [];
  let last = 0;
  for (const match of node.value.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > last) parts.push({ type: "text", value: node.value.slice(last, index) });
    const mention = placed.get(match[0]);
    parts.push(mention ? mentionNode(mention) : { type: "text", value: match[0] });
    last = index + match[0].length;
  }
  if (!parts.length) return [node];
  if (last < node.value.length) parts.push({ type: "text", value: node.value.slice(last) });
  return parts;
}

function htmlTag(value: string): "open" | "close" | null {
  const match = /^<\s*(\/)?\s*([a-zA-Z][\w:-]*)(?:\s[^>]*)?\s*(\/)?>$/.exec(value.trim());
  if (!match) return null;
  if (match[1]) return "close";
  if (match[3] || VOID_HTML_TAGS[match[2]!.toLowerCase()] === true) return null;
  return "open";
}

function walk(parent: Parents, labels: Map<string, string>, placed: Map<string, PlacedMention>, pattern: RegExp) {
  const children = parent.children as unknown as RootContent[];
  // Track inline HTML only inside phrasing content so a block-level `<div>` line does not leak into later blocks.
  const trackHtml = PHRASING_PARENTS[parent.type] === true;
  let htmlDepth = 0;
  for (let index = 0; index < children.length; index++) {
    const child = children[index]!;
    if (child.type === "html") {
      restoreFields(child, labels, pattern);
      if (trackHtml) {
        const tag = htmlTag(child.value);
        if (tag === "open") htmlDepth += 1;
        else if (tag === "close" && htmlDepth > 0) htmlDepth -= 1;
      }
      continue;
    }
    if (htmlDepth > 0) {
      restoreSubtree(child as Nodes, labels, pattern);
      continue;
    }
    if (child.type === "text") {
      const parts = splitText(child, placed, pattern);
      if (parts.length === 1 && parts[0] === child) continue;
      children.splice(index, 1, ...parts);
      index += parts.length - 1;
      continue;
    }
    restoreFields(child, labels, pattern);
    if (child.type === "link" || child.type === "linkReference") restoreSubtree(child as Nodes, labels, pattern);
    else if ("children" in child && Array.isArray((child as unknown as Parents).children)) {
      walk(child as unknown as Parents, labels, placed, pattern);
    }
  }
}

export function remarkMentionMarkers(plan: MentionPlan) {
  return (tree: Root) => {
    if (!plan.pattern) return;
    walk(
      tree,
      new Map(plan.placed.map((mention) => [mention.marker, mention.label])),
      new Map(plan.placed.map((mention) => [mention.marker, mention])),
      plan.pattern,
    );
  };
}

function headingText(node: Nodes): string {
  if (node.type === "text" || node.type === "inlineCode") return node.value;
  if ("children" in node) return (node.children as Nodes[]).map(headingText).join("");
  return "";
}

export function remarkCommentSections(outline: CommentOutlineHeading[], highlightedSection: number | null) {
  return (tree: Root) => {
    if (outline.length === 0) return;
    const byLine = new Map(outline.map((section) => [section.line, section]));
    let fallbackIndex = 0;
    for (const child of tree.children) {
      if (child.type !== "heading") continue;
      const startLine = child.position?.start.line;
      let section = startLine != null ? byLine.get(startLine) : undefined;
      if (!section && startLine == null) {
        const text = headingText(child).trim();
        while (fallbackIndex < outline.length && outline[fallbackIndex]!.text !== text) fallbackIndex++;
        section = outline[fallbackIndex];
        if (section) fallbackIndex += 1;
      }
      if (!section) continue;
      child.data ??= {};
      const properties = (child.data.hProperties ??= {}) as Record<string, unknown>;
      properties["data-comment-section"] = String(section.index);
      if (section.highSignal) properties["data-comment-signal"] = "true";
      if (highlightedSection === section.index) properties["data-highlight"] = "true";
    }
  };
}

export function ActivityMarkdown({ body, mentions, highlightedSection = null }: {
  body: string;
  mentions?: CommentMention[];
  highlightedSection?: number | null;
}) {
  const plan = prepareMentions(body, mentions);
  const outline = extractCommentOutline(body);
  return (
    <div className="activity-markdown">
      {/* Inline HTML uses the renderer's default literal handling; never enable rehype-raw. */}
      <Markdown remarkPlugins={[remarkGfmTable, remarkBreaks, [remarkMentionMarkers, plan], [remarkCommentSections, outline, highlightedSection], remarkLiteralHtmlBlocks]} components={components} urlTransform={activityUrl}>{plan.source}</Markdown>
    </div>
  );
}
