import { useEffect, useState } from "react";
import type { Blockquote, ListItem, Parents, Root, RootContent, Text } from "mdast";
import { useTranslator } from "@/lib/language";

type KatexModule = {
  renderToString: (tex: string, options?: Record<string, unknown>) => string;
};

let katexPromise: Promise<KatexModule> | null = null;

function loadKatex(): Promise<KatexModule> {
  if (!katexPromise) {
    katexPromise = Promise.all([
      import("katex"),
      import("katex/dist/katex.min.css"),
    ]).then(([mod]) => (mod.default ?? mod) as unknown as KatexModule);
  }
  return katexPromise;
}

export const KATEX_SAFE_OPTIONS = {
  trust: false,
  throwOnError: false,
  strict: "ignore",
  maxExpand: 1000,
  maxSize: 100,
} as const;

export async function renderMathToHtml(tex: string, displayMode: boolean): Promise<{ html: string; failed: boolean }> {
  try {
    const katex = await loadKatex();
    const html = katex.renderToString(tex, { ...KATEX_SAFE_OPTIONS, displayMode });
    // When throwOnError: false, KaTeX wraps invalid expressions in .katex-error.
    const failed = html.includes("katex-error");
    return { html, failed };
  } catch {
    return { html: "", failed: true };
  }
}

export function MathBlock({ tex, displayMode }: { tex: string; displayMode: boolean }) {
  const t = useTranslator();
  const [rendered, setRendered] = useState<{ html: string; failed: boolean } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void renderMathToHtml(tex, displayMode).then((result) => {
      if (!cancelled) setRendered(result);
    });
    return () => { cancelled = true; };
  }, [tex, displayMode]);

  if (!rendered || rendered.failed || !rendered.html) {
    const fallback = displayMode ? `$$\n${tex}\n$$` : `$${tex}$`;
    const cls = displayMode ? "sheet-math-fallback sheet-math-block" : "sheet-math-fallback sheet-math-inline";
    return (
      <span
        className={cls}
        data-math-fallback="true"
        data-math-error={rendered?.failed ? "true" : undefined}
        title={rendered?.failed ? t("sheetMathErrorHint") : undefined}
      >
        {fallback}
      </span>
    );
  }

  if (displayMode) {
    // Use <span> (styled display:block) so inline $$...$$ inside <p> never causes invalid <p><div> nesting.
    return (
      <span
        className="sheet-math-block"
        data-math-display="true"
        dangerouslySetInnerHTML={{ __html: rendered.html }}
      />
    );
  }

  return (
    <span
      className="sheet-math-inline"
      data-math-inline="true"
      dangerouslySetInnerHTML={{ __html: rendered.html }}
    />
  );
}

// Strict currency/boundary-safe inline math parser.
// Rejects: `$5`, `$10.50`, `$100 and $200`, leading/trailing spaces inside delimiters,
// escaped `\$`, and URLs containing `$`.
const URL_SPAN_RE = /(?:https?:\/\/|mailto:|file:\/\/|sandbox:\/)[^\s<>"'`]+/gi;
const MATH_HINT_RE = /[\\^_{}=+\-*/<>()[\]α-ωΑ-Ω∑∏∫√∞≤≥≠≈×÷]/;

export function parseInlineMathSegments(text: string): Array<{ kind: "text" | "inlineMath" | "blockMath"; value: string }> {
  if (!text.includes("$")) return [{ kind: "text", value: text }];

  const urlRanges: Array<[number, number]> = [];
  for (const match of text.matchAll(URL_SPAN_RE)) {
    if (match.index === undefined) continue;
    urlRanges.push([match.index, match.index + match[0].length]);
  }
  const insideUrl = (pos: number) => urlRanges.some(([start, end]) => pos >= start && pos < end);

  const segments: Array<{ kind: "text" | "inlineMath" | "blockMath"; value: string }> = [];
  let cursor = 0;
  let i = 0;

  while (i < text.length) {
    if (text[i] === "\\" && text[i + 1] === "$") {
      i += 2;
      continue;
    }
    if (text[i] !== "$" || insideUrl(i)) {
      i += 1;
      continue;
    }

    // Check block math $$...$$
    if (text[i + 1] === "$") {
      const closeIdx = findClosingDoubleDollar(text, i + 2);
      if (closeIdx > i + 2) {
        const inner = text.slice(i + 2, closeIdx).trim();
        if (inner.length > 0) {
          if (i > cursor) segments.push({ kind: "text", value: text.slice(cursor, i) });
          segments.push({ kind: "blockMath", value: inner });
          cursor = closeIdx + 2;
          i = cursor;
          continue;
        }
      }
      i += 2;
      continue;
    }

    // Inline $...$: char right before opening `$` must not be word char or digit.
    const prev = i > 0 ? text[i - 1]! : "";
    const next = i + 1 < text.length ? text[i + 1]! : "";
    if (!next || /\s/.test(next) || (prev && /[A-Za-z0-9\\]/.test(prev))) {
      i += 1;
      continue;
    }

    const closeIdx = findClosingSingleDollar(text, i + 1);
    if (closeIdx === -1) {
      i += 1;
      continue;
    }

    const inner = text.slice(i + 1, closeIdx);
    const charBeforeClose = inner[inner.length - 1] ?? "";
    const charAfterClose = closeIdx + 1 < text.length ? text[closeIdx + 1]! : "";

    // Reject trailing whitespace, digit immediately after closing `$`, or currency-like pairs (`$100 and $200`).
    const isValid = inner.length > 0
      && !/\s/.test(charBeforeClose)
      && !/[0-9]/.test(charAfterClose)
      && !isCurrencyLike(inner, next, charAfterClose);

    if (!isValid) {
      i += 1;
      continue;
    }

    if (i > cursor) segments.push({ kind: "text", value: text.slice(cursor, i) });
    segments.push({ kind: "inlineMath", value: inner });
    cursor = closeIdx + 1;
    i = cursor;
  }

  if (cursor < text.length) {
    segments.push({ kind: "text", value: text.slice(cursor) });
  }
  return segments.length ? segments : [{ kind: "text", value: text }];
}

function findClosingDoubleDollar(text: string, from: number): number {
  for (let i = from; i < text.length - 1; i++) {
    if (text[i] === "\\" && text[i + 1] === "$") {
      i += 1;
      continue;
    }
    if (text[i] === "$" && text[i + 1] === "$") return i;
  }
  return -1;
}

function findClosingSingleDollar(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\" && text[i + 1] === "$") {
      i += 1;
      continue;
    }
    if (ch === "\n") return -1;
    if (ch === "$") {
      if (text[i + 1] === "$") return -1;
      return i;
    }
  }
  return -1;
}

function isCurrencyLike(inner: string, firstChar: string, afterClose: string): boolean {
  // Single number like `$5`, `$100.25`, `$100,000`
  if (/^\d[\d,.\s]*$/.test(inner)) return true;
  // Phrase starting with digits and plain words like `$100 and $200` -> inner is `100 and `.
  if (/^\d/.test(firstChar) && !MATH_HINT_RE.test(inner)) return true;
  // Currency followed immediately by another letter like `$foo$bar` unless it contains math syntax.
  if (afterClose && /[A-Za-z]/.test(afterClose) && !MATH_HINT_RE.test(inner)) return true;
  return false;
}

function makeMathNode(value: string, displayMode: boolean): Text {
  return {
    type: "text",
    value,
    data: {
      hName: displayMode ? "sheet-math-block" : "sheet-math-inline",
      hProperties: { "data-tex": value },
      hChildren: [{ type: "text", value }],
    },
  };
}

function transformMathBlocks(parent: Root | Blockquote | ListItem) {
  const children = parent.children as RootContent[];
  for (let i = 0; i < children.length; i++) {
    const node = children[i]!;
    if (node.type === "paragraph") {
      // Single paragraph containing only `$$...$$` (single or multiline).
      if (node.children.length === 1 && node.children[0]!.type === "text") {
        const raw = node.children[0]!.value.trim();
        if (raw.startsWith("$$") && raw.endsWith("$$") && raw.length >= 4) {
          const inner = raw.slice(2, -2).trim();
          if (inner.length > 0 && !inner.includes("$$")) {
            children[i] = {
              type: "paragraph",
              children: [],
              data: {
                hName: "sheet-math-block",
                hProperties: { "data-tex": inner },
                hChildren: [{ type: "text", value: inner }],
              },
            };
            continue;
          }
        }
      }
      walkInlineMath(node as unknown as Parents);
    } else if (node.type === "blockquote") {
      transformMathBlocks(node);
    } else if (node.type === "list") {
      node.children.forEach(transformMathBlocks);
    } else if (node.type === "heading" || node.type === "table") {
      walkInlineMath(node as unknown as Parents);
    }
  }
}

function walkInlineMath(parent: Parents) {
  const children = parent.children as unknown as RootContent[];
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    // Never parse math inside code, inlineCode, html, links, or already-created math nodes.
    if (
      child.type === "code"
      || child.type === "inlineCode"
      || child.type === "html"
      || child.type === "link"
      || child.type === "linkReference"
      || child.data?.hName === "sheet-math-inline"
      || child.data?.hName === "sheet-math-block"
    ) {
      continue;
    }
    if (child.type === "text") {
      const segments = parseInlineMathSegments(child.value);
      if (segments.length === 1 && segments[0]!.kind === "text") continue;
      const replacements: Text[] = segments.map((seg) => (
        seg.kind === "text"
          ? { type: "text", value: seg.value }
          : makeMathNode(seg.value, seg.kind === "blockMath")
      ));
      children.splice(i, 1, ...replacements);
      i += replacements.length - 1;
      continue;
    }
    if ("children" in child && Array.isArray((child as unknown as Parents).children)) {
      walkInlineMath(child as unknown as Parents);
    }
  }
}

export function remarkSheetMath() {
  return (tree: Root) => {
    transformMathBlocks(tree);
  };
}
