import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import type { Blockquote, ListItem, Root } from "mdast";
import { gfmTable } from "micromark-extension-gfm-table";
import type { ComponentPropsWithoutRef } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import type {} from "remark-parse"; // Augments unified's Data with the parser extension slots.
import type { Processor } from "unified";
import { useTranslator } from "@/lib/language";

function MarkdownTable({ children }: ComponentPropsWithoutRef<"table">) {
  const t = useTranslator();
  return (
    <div className="table-wrap activity-markdown-table" tabIndex={0} role="group" aria-label={t("markdownTable")}>
      <table>{children}</table>
    </div>
  );
}

const components: Components = {
  h1: ({ children }) => <h4>{children}</h4>,
  h2: ({ children }) => <h5>{children}</h5>,
  h3: ({ children }) => <h6>{children}</h6>,
  h4: ({ children }) => <h6>{children}</h6>,
  h5: ({ children }) => <h6>{children}</h6>,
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

export function ActivityMarkdown({ body }: { body: string }) {
  return (
    <div className="activity-markdown">
      {/* Inline HTML uses the renderer's default literal handling; never enable rehype-raw. */}
      <Markdown remarkPlugins={[remarkGfmTable, remarkBreaks, remarkLiteralHtmlBlocks]} components={components} urlTransform={activityUrl}>{body}</Markdown>
    </div>
  );
}
