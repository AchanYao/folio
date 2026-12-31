import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import type { Blockquote, ListItem, Root } from "mdast";
import { gfmTable } from "micromark-extension-gfm-table";
import { isValidElement, useMemo, type ComponentPropsWithoutRef, type ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import type {} from "remark-parse";
import type { Processor } from "unified";
import type { CommentMention } from "@shared/dto/collaboration";
import { useTranslator } from "@/lib/language";
import { extractCommentOutline } from "../../comment-outline";
import {
  prepareMentions,
  remarkCommentSections,
  remarkMentionMarkers,
} from "../../activity-markdown";
import { CodeBlock } from "./code-block";
import { extractContextSnippetForFile, FileLinkButton, parseInlineCodeFileRef, parseLocalFileHref, type FileLinkInfo } from "./file-link";
import { HtmlFrameBlock } from "./html-frame-block";
import { InlineImage, type InlineImageOpenTarget } from "./inline-image";
import { MathBlock, remarkSheetMath } from "./math-block";
import { MermaidBlock } from "./mermaid-block";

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

function remarkGfmTable(this: Processor) {
  const data = this.data();
  (data.micromarkExtensions ??= []).push(gfmTable());
  (data.fromMarkdownExtensions ??= []).push(gfmTableFromMarkdown());
}

function remarkLiteralHtmlBlocks() {
  function visit(parent: Root | Blockquote | ListItem) {
    parent.children.forEach((node, index) => {
      if (node.type === "html") {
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

function isSafeExternalUrl(url: string): boolean {
  if (!/^(https?:\/\/|mailto:)/i.test(url)) return false;
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

function sheetUrlTransform(url: string, key: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  // Strip control chars before scheme inspection.
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return "";
  }
  if (/^(https?:\/\/|mailto:)/i.test(trimmed)) {
    try {
      new URL(trimmed);
      return trimmed;
    } catch {
      return "";
    }
  }
  if (key === "src") {
    if (/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(trimmed)) {
      return trimmed;
    }
    if (/^\/api\/tasks\/[^/?#]+\/attachments\/[^/?#]+/.test(trimmed)) {
      return trimmed;
    }
    return "";
  }
  if (key === "href") {
    if (/^file:\/\//i.test(trimmed) || /^sandbox:\//i.test(trimmed)) {
      return trimmed;
    }
    // Allow relative file paths (including bare `filename.ext:10-20` whose dot+colon looks like a scheme).
    if (!trimmed.startsWith("//") && (!/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || parseLocalFileHref(trimmed) !== null)) {
      return trimmed;
    }
  }
  return "";
}

function extractNodeText(children: ReactNode): string {
  if (typeof children === "string") return children;
  if (typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.map(extractNodeText).join("");
  if (isValidElement<{ children?: ReactNode }>(children)) return extractNodeText(children.props.children);
  return "";
}

function extractFenceLang(className: string | undefined): string {
  if (!className) return "";
  const match = /language-([^\s]+)/.exec(className);
  return match?.[1] ?? "";
}

export type SheetMarkdownProps = {
  body: string;
  mentions?: CommentMention[];
  highlightedSection?: number | null;
  enableMediaAndFiles?: boolean;
  onOpenFileLink?: (info: FileLinkInfo) => void;
  onOpenInlineImage?: (target: InlineImageOpenTarget) => void;
};

type ExtraMarkdownComponents = Components & {
  "sheet-math-inline": (props: { "data-tex"?: string; children?: ReactNode }) => ReactNode;
  "sheet-math-block": (props: { "data-tex"?: string; children?: ReactNode }) => ReactNode;
};

export function SheetMarkdown({
  body,
  mentions,
  highlightedSection = null,
  enableMediaAndFiles = true,
  onOpenFileLink,
  onOpenInlineImage,
}: SheetMarkdownProps) {
  const plan = useMemo(() => prepareMentions(body, mentions), [body, mentions]);
  const outline = useMemo(() => extractCommentOutline(body), [body]);

  const components = useMemo<ExtraMarkdownComponents>(() => ({
    h1: (props) => <h4 {...sectionAttributes(props)}>{props.children}</h4>,
    h2: (props) => <h5 {...sectionAttributes(props)}>{props.children}</h5>,
    h3: (props) => <h6 {...sectionAttributes(props)}>{props.children}</h6>,
    h4: (props) => <h6 {...sectionAttributes(props)}>{props.children}</h6>,
    h5: (props) => <h6 {...sectionAttributes(props)}>{props.children}</h6>,
    h6: (props) => <h6 {...sectionAttributes(props)}>{props.children}</h6>,
    table: MarkdownTable,
    "sheet-math-inline": (props) => (
      <MathBlock tex={props["data-tex"] ?? extractNodeText(props.children)} displayMode={false} />
    ),
    "sheet-math-block": (props) => (
      <MathBlock tex={props["data-tex"] ?? extractNodeText(props.children)} displayMode />
    ),
    pre: ({ children }) => {
      if (isValidElement<{ className?: string; children?: ReactNode }>(children)) {
        const lang = extractFenceLang(children.props.className).toLowerCase();
        const rawCode = extractNodeText(children.props.children);
        if (lang === "math" || lang === "latex" || lang === "katex") {
          return <MathBlock tex={rawCode.replace(/\n$/, "")} displayMode />;
        }
        if (lang === "mermaid") {
          return <MermaidBlock code={rawCode.replace(/\n$/, "")} />;
        }
        if (lang === "html-frame" || lang === "html-preview") {
          return <HtmlFrameBlock html={rawCode} defaultMode="preview" languageLabel={lang} />;
        }
        if (lang === "html" || lang === "htm") {
          return <HtmlFrameBlock html={rawCode} defaultMode="source" languageLabel={lang} />;
        }
        return <CodeBlock code={rawCode} language={lang || "text"} />;
      }
      return <pre className="sheet-code-pre">{children}</pre>;
    },
    code: ({ className, children, ...props }) => {
      const text = extractNodeText(children);
      if (enableMediaAndFiles && !className && onOpenFileLink) {
        const info = parseInlineCodeFileRef(text);
        if (info) {
          const snippet = extractContextSnippetForFile(body, info);
          return (
            <FileLinkButton
              info={snippet ? { ...info, contextSnippet: snippet } : info}
              onOpen={onOpenFileLink}
            />
          );
        }
      }
      return <code className={className} {...props}>{children}</code>;
    },
    a: ({ href, children }) => {
      if (href && isSafeExternalUrl(href)) {
        return <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>;
      }
      if (enableMediaAndFiles && href && onOpenFileLink) {
        const label = extractNodeText(children);
        const info = parseLocalFileHref(href, label || undefined);
        if (info) {
          const snippet = extractContextSnippetForFile(body, info);
          return (
            <FileLinkButton
              info={snippet ? { ...info, contextSnippet: snippet } : info}
              onOpen={onOpenFileLink}
            >
              {label || undefined}
            </FileLinkButton>
          );
        }
      }
      return <>{children}</>;
    },
    img: ({ src, alt }) => {
      if (!enableMediaAndFiles) return <>{alt}</>;
      return <InlineImage src={typeof src === "string" ? src : undefined} alt={alt ?? ""} onOpen={onOpenInlineImage} />;
    },
  }), [body, enableMediaAndFiles, onOpenFileLink, onOpenInlineImage]);

  const remarkPlugins = useMemo(
    () => [
      remarkGfmTable,
      // Run math extraction BEFORE remarkBreaks so multiline `$$\n...\n$$` stays one text node.
      remarkSheetMath,
      remarkBreaks,
      [remarkMentionMarkers, plan],
      [remarkCommentSections, outline, highlightedSection],
      remarkLiteralHtmlBlocks,
    ] as NonNullable<Parameters<typeof Markdown>[0]["remarkPlugins"]>,
    [plan, outline, highlightedSection],
  );

  return (
    <div className="activity-markdown sheet-markdown">
      {/* Never enable rehype-raw; raw HTML stays literal text. */}
      <Markdown
        remarkPlugins={remarkPlugins}
        components={components as Components}
        urlTransform={sheetUrlTransform}
      >
        {plan.source}
      </Markdown>
    </div>
  );
}
