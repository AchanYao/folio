// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { APPEARANCE_STYLES } from "@shared/appearance";
import { HTML_PREVIEW_CSP, HTML_PREVIEW_SANDBOX, MAX_HTML_PREVIEW_BYTES } from "../client/src/views/detail/html-preview-sandbox.js";
import { CodeBlock, stripTrailingBlankLines } from "../client/src/views/detail/sheet/renderers/code-block.js";
import {
  extractContextSnippetForFile,
  parseInlineCodeFileRef,
  parseLocalFileHref,
} from "../client/src/views/detail/sheet/renderers/file-link.js";
import { HtmlFrameBlock } from "../client/src/views/detail/sheet/renderers/html-frame-block.js";
import { InlineImage, validateInlineImageSrc } from "../client/src/views/detail/sheet/renderers/inline-image.js";
import {
  KATEX_SAFE_OPTIONS,
  parseInlineMathSegments,
  renderMathToHtml,
} from "../client/src/views/detail/sheet/renderers/math-block.js";
import { buildMermaidThemeVariables } from "../client/src/views/detail/sheet/renderers/mermaid-block.js";
import { readDocumentAppearance } from "../client/src/views/detail/sheet/sheet-appearance.js";
import { sanitizeSvg } from "../client/src/views/detail/sheet/renderers/sanitize-svg.js";
import { SheetMarkdown } from "../client/src/views/detail/sheet/renderers/sheet-markdown.js";
import { SheetChatEntryRow } from "../client/src/views/detail/sheet/sheet-chat-entry.js";
import { SheetFilePreviewDialog } from "../client/src/views/detail/sheet/sheet-file-preview-dialog.js";
import { SheetImageLightbox } from "../client/src/views/detail/sheet/sheet-image-lightbox.js";

let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  document.documentElement.removeAttribute("data-style");
  document.documentElement.removeAttribute("data-theme");
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function mount(node: React.ReactNode): Promise<HTMLElement> {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root?.render(node));
  return host;
}

describe("CodeBlock (AC-1)", () => {
  it("strips trailing blank lines and shows language label + outer copy button", async () => {
    expect(stripTrailingBlankLines("const a = 1;\n  \n\n")).toBe("const a = 1;");
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    vi.useFakeTimers();

    const host = await mount(<CodeBlock code={"const x = 42;\n\n  \n"} language="ts" />);
    expect(host.querySelector(".sheet-code-lang")?.textContent).toBe("ts");
    const pre = host.querySelector("pre")!;
    const btn = host.querySelector<HTMLButtonElement>(".sheet-code-action-btn")!;
    expect(pre.contains(btn)).toBe(false);
    expect(pre.textContent).not.toContain("复制");

    await act(async () => {
      btn.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith("const x = 42;");
    expect(btn.textContent).toContain("已复制");

    await act(async () => {
      vi.advanceTimersByTime(2100);
    });
    expect(btn.textContent).toContain("复制");
  });
});

describe("KaTeX math parsing & safety (AC-2)", () => {
  it("enforces safe KaTeX options", () => {
    expect(KATEX_SAFE_OPTIONS.trust).toBe(false);
    expect(KATEX_SAFE_OPTIONS.throwOnError).toBe(false);
    expect(KATEX_SAFE_OPTIONS.strict).toBe("ignore");
    expect(KATEX_SAFE_OPTIONS.maxExpand).toBeLessThanOrEqual(1000);
    expect(KATEX_SAFE_OPTIONS.maxSize).toBeLessThanOrEqual(100);
  });

  it("parses valid inline/block math and ignores currency amounts and URLs", () => {
    expect(parseInlineMathSegments("Cost is $5 today")).toEqual([{ kind: "text", value: "Cost is $5 today" }]);
    expect(parseInlineMathSegments("Range $100 and $200 total")).toEqual([{ kind: "text", value: "Range $100 and $200 total" }]);
    expect(parseInlineMathSegments("Price $10.50 only")).toEqual([{ kind: "text", value: "Price $10.50 only" }]);
    expect(parseInlineMathSegments("Escaped \\$x$ literal")).toEqual([{ kind: "text", value: "Escaped \\$x$ literal" }]);
    expect(parseInlineMathSegments("Link https://example.test/$a$b here")).toEqual([{ kind: "text", value: "Link https://example.test/$a$b here" }]);

    expect(parseInlineMathSegments("Formula $E=mc^2$ works")).toEqual([
      { kind: "text", value: "Formula " },
      { kind: "inlineMath", value: "E=mc^2" },
      { kind: "text", value: " works" },
    ]);
    expect(parseInlineMathSegments("Block $$a^2 + b^2 = c^2$$ end")).toEqual([
      { kind: "text", value: "Block " },
      { kind: "blockMath", value: "a^2 + b^2 = c^2" },
      { kind: "text", value: " end" },
    ]);
  });

  it("renders valid LaTeX and flags malformed formulas without throwing", async () => {
    const ok = await renderMathToHtml("E = mc^2", false);
    expect(ok.failed).toBe(false);
    expect(ok.html).toContain("katex");

    const bad = await renderMathToHtml("\\frac{1}{", true);
    expect(bad.failed).toBe(true);
  });

  it("renders multiline $$ block math even with remark-breaks enabled", async () => {
    const md = "$$\n\\int_{0}^{\\infty} e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}\n$$";
    const host = await mount(<SheetMarkdown body={md} enableMediaAndFiles />);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
    expect(host.querySelector(".sheet-math-block[data-math-display='true'] .katex")).not.toBeNull();
    expect(host.querySelector(".sheet-math-block")?.textContent).not.toContain("$$");
  });

  it("never renders div inside p for inline-paragraph $$...$$ (B3)", async () => {
    const md = "Before $$a^2 + b^2 = c^2$$ after";
    const host = await mount(<SheetMarkdown body={md} enableMediaAndFiles />);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
    expect(host.querySelectorAll("p div.sheet-math-block")).toHaveLength(0);
    expect(host.querySelector("p span.sheet-math-block[data-math-display='true'] .katex")).not.toBeNull();
  });
});

describe("Mermaid theme & SVG sanitization (AC-3)", () => {
  it("falls back to classic appearance when document data-style is missing or invalid", () => {
    document.documentElement.removeAttribute("data-style");
    document.documentElement.removeAttribute("data-theme");
    expect(readDocumentAppearance()).toEqual({ style: "classic", theme: "light" });

    document.documentElement.setAttribute("data-style", "unknown-style");
    document.documentElement.setAttribute("data-theme", "dark");
    expect(readDocumentAppearance()).toEqual({ style: "classic", theme: "dark" });
  });

  it("builds distinct theme variables across all 5 styles and both polarities", () => {
    const seen = new Set<string>();
    for (const style of APPEARANCE_STYLES) {
      for (const theme of ["light", "dark"] as const) {
        const vars = buildMermaidThemeVariables(style, theme);
        expect(vars.darkMode).toBe(theme === "dark");
        expect(typeof vars.background).toBe("string");
        expect(typeof vars.primaryColor).toBe("string");
        seen.add(`${vars.background}|${vars.primaryColor}`);
      }
    }
    expect(seen.size).toBe(10);
  });

  it("strips scripts, foreignObject, event handlers, and unsafe URLs from SVG", () => {
    const malicious = [
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">',
      "<script>alert(1)</script>",
      '<foreignObject><div onclick="alert(1)">hi</div></foreignObject>',
      '<a href="javascript:alert(1)"><text>click</text></a>',
      '<image xlink:href="data:image/svg+xml;base64,PHN2Zz4=" />',
      '<rect width="10" height="10" onclick="alert(2)" style="fill:url(javascript:alert(3))" />',
      '<text x="5" y="5">safe</text>',
      "</svg>",
    ].join("");
    const cleaned = sanitizeSvg(malicious);
    expect(cleaned).not.toBeNull();
    expect(cleaned).not.toContain("<script");
    expect(cleaned).not.toContain("foreignObject");
    expect(cleaned).not.toContain("onload");
    expect(cleaned).not.toContain("onclick");
    expect(cleaned).not.toContain("javascript:");
    expect(cleaned).not.toContain("data:image/svg+xml");
    expect(cleaned).toContain("safe");
  });

  it("blocks namespace-prefixed tags/attrs and external <use>/<image> URLs (B1)", () => {
    const prefixedScript = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg"><svg:script>alert(1)</svg:script><text>ok</text></svg>';
    const s1 = sanitizeSvg(prefixedScript)!;
    expect(s1).not.toMatch(/script/i);
    expect(s1).toContain("ok");

    const prefixedForeign = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg"><svg:foreignObject><div>hi</div></svg:foreignObject></svg>';
    expect(sanitizeSvg(prefixedForeign)).not.toMatch(/foreignObject/i);

    const prefixedHref = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/1999/xlink"><a x:href="javascript:alert(1)"><text>click</text></a></svg>';
    const s3 = sanitizeSvg(prefixedHref)!;
    expect(s3).not.toMatch(/javascript:/i);
    expect(s3).not.toMatch(/x:href/i);

    const externalRefs = '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.test/track.png"/><use href="https://evil.test/x.svg#p"/><use href="#local-ok"/><image href="relative.png"/></svg>';
    const s4 = sanitizeSvg(externalRefs)!;
    expect(s4).not.toContain("evil.test");
    expect(s4).not.toContain("relative.png");
    expect(s4).toContain("#local-ok");

    const foreignNs = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:h="http://www.w3.org/1999/xhtml"><h:div onclick="alert(1)">x</h:div></svg>';
    expect(sanitizeSvg(foreignNs)).not.toContain("h:div");

    const cssExternal = '<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:url(https://evil.test/a.svg#x);stroke:url(#ok-grad)"/></svg>';
    const s6 = sanitizeSvg(cssExternal)!;
    expect(s6).not.toContain("evil.test");
    expect(s6).toContain("#ok-grad");
  });
});

describe("Inline image allowlist (AC-4)", () => {
  it("allows safe raster/http/attachment URLs and blocks svg+xml and script schemes", () => {
    expect(validateInlineImageSrc("https://example.test/a.png")?.kind).toBe("external");
    expect(validateInlineImageSrc("http://example.test/a.jpg")?.kind).toBe("external");
    expect(validateInlineImageSrc("/api/tasks/tsk_1/attachments/att_2?inline=1")?.kind).toBe("attachment");
    expect(validateInlineImageSrc("data:image/png;base64,iVBORw0KGgo=")?.kind).toBe("data");
    expect(validateInlineImageSrc("data:image/webp;base64,AAAA")?.kind).toBe("data");

    expect(validateInlineImageSrc("data:image/svg+xml;base64,PHN2Zz4=")).toBeNull();
    expect(validateInlineImageSrc("javascript:alert(1)")).toBeNull();
    expect(validateInlineImageSrc("vbscript:msgbox(1)")).toBeNull();
    expect(validateInlineImageSrc("//evil.example/a.png")).toBeNull();
    expect(validateInlineImageSrc("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(validateInlineImageSrc("java\nscript:alert(1)")).toBeNull();
    // Reject traversal path segments raw or percent-encoded (B4).
    expect(validateInlineImageSrc("/api/tasks/../attachments/att_1")).toBeNull();
    expect(validateInlineImageSrc("/api/tasks/tsk_1/attachments/..")).toBeNull();
    expect(validateInlineImageSrc("/api/tasks/./attachments/att_1")).toBeNull();
    expect(validateInlineImageSrc("/api/tasks/%2e%2e/attachments/att_1")).toBeNull();
    expect(validateInlineImageSrc("/api/tasks/tsk_1/attachments/a%2fb")).toBeNull();
  });

  it("resets broken image state when streaming src updates (B4)", async () => {
    const host = await mount(<InlineImage src="https://example.test/partial" alt="shot" />);
    const img1 = host.querySelector("img")!;
    await act(async () => {
      img1.dispatchEvent(new Event("error"));
    });
    expect(host.querySelector('[data-image-error="true"]')).not.toBeNull();

    await act(async () => {
      root?.render(<InlineImage src="https://example.test/complete.png" alt="shot" />);
    });
    expect(host.querySelector('[data-image-error="true"]')).toBeNull();
    expect(host.querySelector("img")?.getAttribute("src")).toBe("https://example.test/complete.png");
  });
});

describe("HTML Frame sandbox isolation (AC-5)", () => {
  it("uses strict sandbox without allow-same-origin and CSP blocking network", async () => {
    expect(HTML_PREVIEW_SANDBOX).toBe("allow-scripts");
    expect(HTML_PREVIEW_SANDBOX).not.toContain("allow-same-origin");
    expect(HTML_PREVIEW_SANDBOX).not.toContain("allow-top-navigation");
    expect(HTML_PREVIEW_SANDBOX).not.toContain("allow-popups");
    expect(HTML_PREVIEW_SANDBOX).not.toContain("allow-forms");
    expect(HTML_PREVIEW_CSP).toContain("default-src 'none'");
    expect(HTML_PREVIEW_CSP).toContain("connect-src 'none'");

    const host = await mount(<HtmlFrameBlock html="<h1>Hello</h1><script>document.cookie</script>" defaultMode="preview" languageLabel="html-frame" />);
    const iframe = host.querySelector("iframe")!;
    expect(iframe).not.toBeNull();
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(iframe.getAttribute("srcdoc")).toContain("Content-Security-Policy");
    expect(iframe.getAttribute("srcdoc")).toContain("default-src 'none'");
  });

  it("defaults ordinary html code blocks to source mode with an explicit preview toggle", async () => {
    const host = await mount(<HtmlFrameBlock html="<p>sample</p>" defaultMode="source" languageLabel="html" />);
    expect(host.querySelector("iframe")).toBeNull();
    const previewBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("沙箱预览"))!;
    expect(previewBtn).toBeTruthy();

    await act(async () => previewBtn.click());
    expect(host.querySelector("iframe")?.getAttribute("sandbox")).toBe("allow-scripts");
  });
});

describe("Local file links & preview dialog (AC-6)", () => {
  it("parses file:///, sandbox:/, relative#L links and inline code file refs without false positives", () => {
    const abs = parseLocalFileHref("file:///Users/dev/app/src/index.ts#L10-L24", "index.ts");
    expect(abs?.path).toBe("/Users/dev/app/src/index.ts");
    expect(abs?.lineStart).toBe(10);
    expect(abs?.lineEnd).toBe(24);

    const sbx = parseLocalFileHref("sandbox:/workspace/README.md");
    expect(sbx?.path).toBe("/workspace/README.md");
    expect(sbx?.extension).toBe("md");

    const rel = parseLocalFileHref("client/src/app.tsx#L42");
    expect(rel?.filename).toBe("app.tsx");
    expect(rel?.lineStart).toBe(42);

    expect(parseLocalFileHref("javascript:alert(1)")).toBeNull();
    expect(parseLocalFileHref("https://example.test/file.ts")).toBeNull();

    const inline = parseInlineCodeFileRef("client/src/views/detail.tsx:100-120");
    expect(inline?.path).toBe("client/src/views/detail.tsx");
    expect(inline?.lineStart).toBe(100);
    expect(inline?.lineEnd).toBe(120);

    expect(parseInlineCodeFileRef("12:30")).toBeNull();
    expect(parseInlineCodeFileRef("12:30:45")).toBeNull();
    expect(parseInlineCodeFileRef("https://example.test/a.ts:10")).toBeNull();

    const body = "Updated `src/helper.ts:2`:\n```ts\nexport const ok = true;\n```";
    expect(extractContextSnippetForFile(body, parseInlineCodeFileRef("src/helper.ts:2")!)).toContain("export const ok = true;");
  });

  it("renders lightweight preview dialog with copy buttons and honest frontend-only note", async () => {
    const info = parseInlineCodeFileRef("src/utils/math.ts:12-18")!;
    await mount(<SheetFilePreviewDialog info={info} onClose={() => undefined} />);
    expect(document.body.textContent).toContain("src/utils/math.ts:12-18");
    expect(document.body.textContent).toContain("不会读取宿主机远程文件");
  });
});

describe("SheetMarkdown end-to-end security boundaries", () => {
  it("neutralizes raw HTML, javascript links, and svg+xml images while rendering file buttons", async () => {
    const onOpenFile = vi.fn();
    const md = [
      "<script>alert(1)</script>",
      "<img src=x onerror=alert(1)>",
      "[bad](javascript:alert(1))",
      "![svg](data:image/svg+xml;base64,PHN2Zz4=)",
      "See [main](file:///repo/src/main.ts#L5) and `src/util.ts:9` at `12:30`.",
      "```html-frame",
      "<p>isolated</p>",
      "```",
      "```html",
      "<p>plain</p>",
      "```",
    ].join("\n\n");

    const host = await mount(<SheetMarkdown body={md} enableMediaAndFiles onOpenFileLink={onOpenFile} />);
    expect(host.querySelector("script, img[onerror], a[href^='javascript:'], img[src^='data:image/svg']")).toBeNull();
    expect(host.querySelector('[data-image-blocked="true"]')).not.toBeNull();
    // Only html-frame auto-mounts iframe; ordinary html stays in source mode.
    expect(host.querySelectorAll("iframe")).toHaveLength(1);
    expect(host.querySelector("iframe")?.getAttribute("sandbox")).toBe("allow-scripts");

    const fileButtons = [...host.querySelectorAll<HTMLButtonElement>(".sheet-file-link")];
    expect(fileButtons).toHaveLength(2);
    expect(fileButtons.map((b) => b.getAttribute("data-file-path"))).toEqual(["/repo/src/main.ts", "src/util.ts"]);
    expect(host.textContent).toContain("12:30");

    await act(async () => fileButtons[0]!.click());
    expect(onOpenFile).toHaveBeenCalledTimes(1);
  });

  it("keeps file links and images inert when enableMediaAndFiles is false", async () => {
    const onOpenFile = vi.fn();
    const md = "[f](file:///repo/a.ts) ![i](https://example.test/x.png)";
    const host = await mount(<SheetMarkdown body={md} enableMediaAndFiles={false} onOpenFileLink={onOpenFile} />);
    expect(host.querySelector("img, .sheet-file-link")).toBeNull();
    expect(host.textContent).toContain("f");
    expect(host.textContent).toContain("i");
  });

  it("keeps bare filename.ext:line markdown links clickable (S3)", async () => {
    const onOpenFile = vi.fn();
    const host = await mount(<SheetMarkdown body="Open [app](app.tsx:10-20)" enableMediaAndFiles onOpenFileLink={onOpenFile} />);
    const btn = host.querySelector<HTMLButtonElement>(".sheet-file-link");
    expect(btn).not.toBeNull();
    expect(btn?.getAttribute("data-file-path")).toBe("app.tsx");
    expect(btn?.getAttribute("data-file-line")).toBe("10-20");
    await act(async () => btn?.click());
    expect(onOpenFile).toHaveBeenCalledTimes(1);
  });

  it("shows source immediately with notice when HTML exceeds 2 MiB (S3)", async () => {
    const huge = `<p>${"x".repeat(MAX_HTML_PREVIEW_BYTES + 16)}</p>`;
    const host = await mount(<HtmlFrameBlock html={huge} defaultMode="preview" languageLabel="html-frame" />);
    expect(host.querySelector("iframe")).toBeNull();
    expect(host.querySelector('[data-html-too-large="true"]')).not.toBeNull();
    expect(host.querySelector(".sheet-code-block")).not.toBeNull();
  });

  it("integrates SheetChatEntryRow with inline image, lightbox zoom without maxHeight cap, file link, and Quote/Copy", async () => {
    const onQuote = vi.fn();
    const onOpenFileLink = vi.fn();
    const onOpenInlineImage = vi.fn();
    const item = {
      key: "run_1:1",
      entry: {
        seq: 1,
        kind: "assistant" as const,
        text: "Check [shot](https://example.test/a.png) and ![shot](https://example.test/a.png) plus `src/app.ts:4`",
        timestamp: "2026-12-31T10:00:00.000Z",
      },
      role: "active" as const,
      targetRunId: "run_1",
      windowRunId: "run_1",
      unprovenReason: null,
    };
    const host = await mount(
      <SheetChatEntryRow
        item={item}
        resolveRun={() => ({ stageLabel: "Dev", agentTitle: "Engineer", model: "test-model" })}
        actions={{ readOnly: false, onQuote, onOpenFileLink, onOpenInlineImage }}
      />,
    );
    await act(async () => host.querySelector<HTMLButtonElement>(".sheet-inline-image-btn")?.click());
    expect(onOpenInlineImage).toHaveBeenCalledTimes(1);
    await act(async () => host.querySelector<HTMLButtonElement>(".sheet-file-link")?.click());
    expect(onOpenFileLink).toHaveBeenCalledTimes(1);
    await act(async () => host.querySelector<HTMLButtonElement>(".sheet-turn-action-btn")?.click());
    expect(onQuote).toHaveBeenCalledTimes(1);

    // Lightbox zoom removes maxHeight cap alongside maxWidth (S3).
    await act(async () => {
      root?.render(<SheetImageLightbox target={{ src: "https://example.test/a.png", alt: "shot" }} onClose={() => undefined} />);
    });
    const zoomIn = document.querySelector<HTMLButtonElement>('button[aria-label="放大"]');
    await act(async () => zoomIn?.click());
    const img = document.querySelector<HTMLImageElement>(".sheet-image-lightbox-img")!;
    expect(img.style.maxWidth).toBe("none");
    expect(img.style.maxHeight).toBe("none");
  });
});
