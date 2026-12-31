// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import path from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AttachmentDto } from "../shared/dto/collaboration.js";
import { Dialog } from "../client/src/components/ui/dialog.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import {
  PREVIEW_MIME,
  downloadOrOpenAttachment,
  isHtmlAttachment,
} from "../client/src/views/detail/attachment-media.js";
import {
  HTML_PREVIEW_ALLOW,
  HTML_PREVIEW_CSP,
  HTML_PREVIEW_SANDBOX,
  MAX_HTML_PREVIEW_BYTES,
  buildSandboxedHtml,
  decodeHtmlBytes,
  readBoundedBytes,
  readThemeVariables,
} from "../client/src/views/detail/html-preview-sandbox.js";
import { HtmlPreviewDialog } from "../client/src/views/detail/html-preview-dialog.js";
import { FilesPanel } from "../client/src/views/detail/files.js";
import { CommentMediaAndRefs } from "../client/src/views/detail/comment-attachments-view.js";

let root: Root | undefined;

async function unmount() {
  if (!root) return;
  const current = root;
  root = undefined;
  await act(async () => { current.unmount(); });
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(async () => {
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  document.documentElement.dataset.theme = "light";
  await unmount();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeAttachment(overrides: Partial<AttachmentDto> = {}): AttachmentDto {
  return {
    id: "att_html_1",
    taskId: "tsk_1",
    stageRunId: null,
    filename: "prototype.html",
    mimeType: "text/html",
    sizeBytes: 128,
    sha256: "abc",
    storageBackend: "local",
    uploadedByType: "human",
    uploadedByName: "Reviewer",
    createdAt: "2026-12-23T08:00:00.000Z",
    ...overrides,
  };
}

function render(node: React.ReactNode, language: "zh-CN" | "en" = "en") {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  return act(async () => {
    root!.render(<LanguageProvider>{node}</LanguageProvider>);
  });
}

describe("HTML attachment recognition and blob safety", () => {
  it("recognizes HTML attachments separately from PREVIEW_MIME and excludes SVG/XHTML/plain text", () => {
    expect(PREVIEW_MIME["text/html"]).toBeUndefined();
    expect(PREVIEW_MIME["application/xhtml+xml"]).toBeUndefined();
    expect(PREVIEW_MIME["image/svg+xml"]).toBeUndefined();

    expect(isHtmlAttachment({ filename: "demo.html", mimeType: "text/html" })).toBe(true);
    expect(isHtmlAttachment({ filename: "demo.bin", mimeType: "TEXT/HTML; charset=utf-8" })).toBe(true);
    expect(isHtmlAttachment({ filename: "export.html", mimeType: "application/octet-stream" })).toBe(true);
    expect(isHtmlAttachment({ filename: "EXPORT.HTM", mimeType: "application/octet-stream; charset=binary" })).toBe(true);

    expect(isHtmlAttachment({ filename: "archive.zip", mimeType: "application/octet-stream" })).toBe(false);
    expect(isHtmlAttachment({ filename: "fake.html", mimeType: "image/svg+xml" })).toBe(false);
    expect(isHtmlAttachment({ filename: "page.xhtml", mimeType: "application/xhtml+xml" })).toBe(false);
    expect(isHtmlAttachment({ filename: "notes.html", mimeType: "text/plain" })).toBe(false);
  });

  it("refuses to window.open HTML, SVG, XHTML, or untyped responses inline and cancels stream", async () => {
    const openSpy = vi.fn();
    vi.stubGlobal("open", openSpy);

    for (const contentType of ["text/html", "text/html; charset=utf-8", "image/svg+xml", "application/xhtml+xml", ""]) {
      const cancelSpy = vi.fn(async () => {});
      const stream = new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(new Uint8Array([60, 112, 62])); },
        cancel: cancelSpy,
      });
      vi.stubGlobal("fetch", vi.fn(async () => new Response(stream, {
        status: 200,
        headers: contentType ? { "content-type": contentType } : {},
      })));
      const failed = await downloadOrOpenAttachment("tsk_1", "att_1", "x.html", true);
      expect(failed, contentType).not.toBeNull();
      expect(failed?.storage).toBe(false);
      expect(openSpy).not.toHaveBeenCalled();
      expect(cancelSpy).toHaveBeenCalledTimes(1);
    }

    vi.stubGlobal("fetch", vi.fn(async () => new Response("plain", {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8" },
    })));
    const ok = await downloadOrOpenAttachment("tsk_1", "att_1", "note.txt", true);
    expect(ok).toBeNull();
    expect(openSpy).toHaveBeenCalledTimes(1);
  });
});

describe("HTML sandbox decoding, bounded reading, and document builder", () => {
  it("decodes valid UTF-8, strips BOM, and rejects empty/NUL/invalid UTF-8 bytes", () => {
    const encoder = new TextEncoder();
    expect(decodeHtmlBytes(encoder.encode("\uFEFF<div>ok</div>"))).toEqual({ ok: true, html: "<div>ok</div>" });
    expect(decodeHtmlBytes(new Uint8Array([]))).toEqual({ ok: false, reason: "empty" });
    expect(decodeHtmlBytes(encoder.encode("\uFEFF   \n\t "))).toEqual({ ok: false, reason: "empty" });
    expect(decodeHtmlBytes(encoder.encode("<div>bad\u0000</div>"))).toEqual({ ok: false, reason: "invalid_text" });
    expect(decodeHtmlBytes(new Uint8Array([0xff, 0xfe]))).toEqual({ ok: false, reason: "invalid_text" });
  });

  it("aborts downloads exceeding MAX_HTML_PREVIEW_BYTES via content-length, stream, and arrayBuffer fallback", async () => {
    const headerController = new AbortController();
    const cancelSpy = vi.fn(async () => {});
    const oversizeStream = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new Uint8Array([1, 2, 3])); },
      cancel: cancelSpy,
    });
    const headerRes = new Response(oversizeStream, {
      status: 200,
      headers: { "content-length": String(MAX_HTML_PREVIEW_BYTES + 1) },
    });
    const byHeader = await readBoundedBytes(headerRes, headerController);
    expect(byHeader).toEqual({ ok: false, reason: "too_large", sizeBytes: MAX_HTML_PREVIEW_BYTES + 1 });
    expect(headerController.signal.aborted).toBe(true);
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    const streamController = new AbortController();
    const chunk = new Uint8Array(64);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(chunk);
        c.enqueue(chunk);
        c.close();
      },
    });
    const streamRes = new Response(stream, { status: 200 });
    const byStream = await readBoundedBytes(streamRes, streamController, 100);
    expect(byStream).toEqual({ ok: false, reason: "too_large", sizeBytes: 128 });
    expect(streamController.signal.aborted).toBe(true);

    const fallbackController = new AbortController();
    const fakeResponse = {
      headers: new Headers(),
      body: null,
      arrayBuffer: async () => new Uint8Array(120).buffer,
    } as unknown as Response;
    const byFallback = await readBoundedBytes(fakeResponse, fallbackController, 100);
    expect(byFallback).toEqual({ ok: false, reason: "too_large", sizeBytes: 120 });
  });

  it("strips dangerous elements, prepends strict CSP, bridges 13 --paseo-* tokens, and adds nav guard", () => {
    const raw = `
      <!doctype html>
      <html>
        <head>
          <base href="https://evil.example/">
          <meta http-equiv="Refresh" content="0;url=https://evil.example/">
          <meta http-equiv="Set-Cookie" content="a=b">
          <title>Proto</title>
          <style>body { color: orange; }</style>
        </head>
        <body>
          <object data="x"></object>
          <embed src="y">
          <applet code="z"></applet>
          <frame src="f"></frame>
          <frameset></frameset>
          <portal src="p"></portal>
          <p>Safe</p>
        </body>
      </html>
    `;
    const built = buildSandboxedHtml(raw, "dark");
    const parsed = new DOMParser().parseFromString(built, "text/html");
    expect(parsed.querySelector("base, object, embed, applet, frame, frameset, portal")).toBeNull();
    expect(parsed.querySelector('meta[http-equiv="refresh" i], meta[http-equiv="set-cookie" i]')).toBeNull();

    const headChildren = [...parsed.head.children];
    expect(headChildren[0]?.tagName).toBe("META");
    expect(headChildren[0]?.getAttribute("charset")).toBe("utf-8");
    expect(headChildren[1]?.tagName).toBe("META");
    expect(headChildren[1]?.getAttribute("http-equiv")).toBe("Content-Security-Policy");
    expect(headChildren[1]?.getAttribute("content")).toBe(HTML_PREVIEW_CSP);
    expect(headChildren[2]?.tagName).toBe("STYLE");
    expect(headChildren[2]?.getAttribute("data-folio-preview-theme")).toBe("1");
    expect(headChildren[3]?.tagName).toBe("SCRIPT");
    expect(headChildren[3]?.getAttribute("data-folio-preview-nav")).toBe("1");

    const themeCss = headChildren[2]!.textContent ?? "";
    expect(themeCss).toContain("color-scheme: dark;");
    expect(themeCss).toContain(":where(html, body)");
    for (const name of [
      "--paseo-surface-0",
      "--paseo-surface-1",
      "--paseo-surface-2",
      "--paseo-border",
      "--paseo-foreground",
      "--paseo-foreground-muted",
      "--paseo-accent",
      "--paseo-accent-foreground",
      "--paseo-status-success",
      "--paseo-success-foreground",
      "--paseo-status-warning",
      "--paseo-warning-foreground",
      "--paseo-status-danger",
    ]) {
      expect(themeCss, name).toContain(name);
    }

    expect(parsed.body.textContent).toContain("Safe");
    expect(HTML_PREVIEW_SANDBOX).toBe("allow-scripts");
    expect(HTML_PREVIEW_ALLOW).toContain("camera 'none'");

    const sanitized = readThemeVariables("light", {
      getPropertyValue: (name) => (name === "--background" ? "red; } body { display: none" : "220 14% 96%"),
    } as CSSStyleDeclaration);
    expect(sanitized["--paseo-surface-0"]).not.toContain("display: none");
  });

  it("ignores stale getComputedStyle when documentElement.dataset.theme differs and stays aligned with tokens.css", () => {
    const tokensCss = readFileSync(path.resolve("client/src/styles/tokens.css"), "utf8");
    const lightBlock = tokensCss.match(/\[data-style="atelier"\]\[data-theme="light"\]\s*\{([^}]*)\}/)?.[1] ?? "";
    const darkBlock = tokensCss.match(/\[data-style="atelier"\]\[data-theme="dark"\]\s*\{([^}]*)\}/)?.[1] ?? "";
    const parseToken = (block: string, name: string) =>
      block.match(new RegExp(`${name}:\\s*([^;]+);`))?.[1]?.trim();

    const styleSpy = vi.spyOn(window, "getComputedStyle");

    // Simulate dataset.theme still "light" during render before ThemeProvider's useLayoutEffect runs
    document.documentElement.dataset.theme = "light";
    styleSpy.mockReturnValue({
      getPropertyValue: (name: string) => parseToken(lightBlock, name) ?? "",
    } as CSSStyleDeclaration);
    const darkVars = readThemeVariables("dark");
    expect(darkVars["--paseo-surface-0"]).toBe(`hsl(${parseToken(darkBlock, "--background")})`);
    expect(darkVars["--paseo-foreground"]).toBe(`hsl(${parseToken(darkBlock, "--foreground")})`);
    const darkDoc = buildSandboxedHtml("<div>probe</div>", "dark");
    expect(darkDoc).toContain("color-scheme: dark;");
    expect(darkDoc).toContain(`--paseo-surface-0: hsl(${parseToken(darkBlock, "--background")});`);
    expect(darkDoc).not.toContain(`--paseo-surface-0: hsl(${parseToken(lightBlock, "--background")});`);

    // Reverse polarity: dataset.theme still "dark", requesting "light"
    document.documentElement.dataset.theme = "dark";
    styleSpy.mockReturnValue({
      getPropertyValue: (name: string) => parseToken(darkBlock, name) ?? "",
    } as CSSStyleDeclaration);
    const lightVars = readThemeVariables("light");
    expect(lightVars["--paseo-surface-0"]).toBe(`hsl(${parseToken(lightBlock, "--background")})`);
    expect(lightVars["--paseo-foreground"]).toBe(`hsl(${parseToken(lightBlock, "--foreground")})`);

    // Parity check across all 11 mapped tokens for both polarities
    const pairs: ReadonlyArray<readonly [string, string]> = [
      ["--paseo-surface-0", "--background"],
      ["--paseo-surface-1", "--muted"],
      ["--paseo-surface-2", "--accent"],
      ["--paseo-border", "--border"],
      ["--paseo-foreground", "--foreground"],
      ["--paseo-foreground-muted", "--muted-foreground"],
      ["--paseo-accent", "--primary"],
      ["--paseo-accent-foreground", "--primary-foreground"],
      ["--paseo-status-success", "--success"],
      ["--paseo-status-warning", "--warning"],
      ["--paseo-status-danger", "--destructive"],
    ];
    for (const [theme, block] of [["light", lightBlock], ["dark", darkBlock]] as const) {
      document.documentElement.dataset.theme = theme === "light" ? "dark" : "light";
      const vars = readThemeVariables(theme);
      for (const [paseoName, folioName] of pairs) {
        expect(vars[paseoName], `${theme}:${paseoName}`).toBe(`hsl(${parseToken(block, folioName)})`);
      }
    }

    // Confirm loading disabled style rule exists in dialogs.css
    const dialogsCss = readFileSync(path.resolve("client/src/styles/dialogs.css"), "utf8");
    const disabledRule = dialogsCss.match(/\.html-preview-dialog\s+\.seg\s+button:disabled\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(disabledRule).toContain("opacity: 0.45");
    expect(disabledRule).toContain("cursor: not-allowed");
  });
});

describe("Dialog titleTooltip and HtmlPreviewDialog states", () => {
  it("forwards titleTooltip to the dialog title element", async () => {
    await render(
      <Dialog open onOpenChange={() => {}} title="Long name" titleTooltip="very-long-filename.html">
        <p>Body</p>
      </Dialog>,
    );
    expect(document.querySelector(".dialog-title")?.getAttribute("title")).toBe("very-long-filename.html");
  });

  it("renders sandboxed iframe, preserves srcDoc across viewport switches, and omits new-tab button", async () => {
    const fetchSpy = vi.fn(async (url: RequestInfo | URL) => {
      expect(String(url)).toBe("/api/tasks/tsk_1/attachments/att_html_1");
      return new Response("<!doctype html><html><body><button>Hi</button></body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    });
    vi.stubGlobal("fetch", fetchSpy);

    const attachment = makeAttachment({ filename: "very-long-interactive-prototype-name.html" });
    await render(
      <HtmlPreviewDialog taskId="tsk_1" attachment={attachment} onClose={() => {}} />,
      "zh-CN",
    );
    await vi.waitFor(() => expect(document.querySelector("iframe.html-preview-frame")).not.toBeNull());

    const frame = document.querySelector<HTMLIFrameElement>("iframe.html-preview-frame")!;
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame.getAttribute("allow")).toContain("camera 'none'");
    expect(document.querySelector(".dialog-title")?.getAttribute("title")).toBe(attachment.filename);
    expect(document.querySelector(".html-preview-dialog")?.textContent).not.toContain("新标签");

    const initialSrcDoc = frame.getAttribute("srcdoc");
    const tabletBtn = [...document.querySelectorAll<HTMLButtonElement>(".seg button")].find((b) => b.textContent === "平板")!;
    await act(async () => { tabletBtn.click(); });
    expect(frame.style.width).toBe("768px");
    expect(frame.getAttribute("srcdoc")).toBe(initialSrcDoc);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("skips fetch for > 2 MiB attachments and hides toolbar in terminal states", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    await render(
      <HtmlPreviewDialog
        taskId="tsk_1"
        attachment={makeAttachment({ sizeBytes: MAX_HTML_PREVIEW_BYTES + 1024 })}
        onClose={() => {}}
      />,
      "en",
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(document.querySelector(".html-preview-toolbar")).toBeNull();
    expect(document.querySelector(".html-preview-state .note:not(.bad)")).not.toBeNull();
    expect(document.querySelectorAll(".html-preview-state button")).toHaveLength(1);
  });

  it("shows empty, invalid_text, storage_switched, and network_error states cleanly", async () => {
    const onSwitched = vi.fn();

    vi.stubGlobal("fetch", vi.fn(async () => new Response("   ", { status: 200 })));
    await render(<HtmlPreviewDialog taskId="tsk_1" attachment={makeAttachment()} onClose={() => {}} />, "en");
    await vi.waitFor(() => expect(document.querySelector(".html-preview-empty")).not.toBeNull());
    expect(document.querySelector(".note.bad")).toBeNull();
    expect(document.querySelector(".html-preview-toolbar")).toBeNull();
    await unmount();

    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([0xff, 0xfe]), { status: 200 })));
    await render(<HtmlPreviewDialog taskId="tsk_1" attachment={makeAttachment()} onClose={() => {}} />, "en");
    await vi.waitFor(() => expect(document.querySelector(".html-preview-state .note.bad")).not.toBeNull());
    expect([...document.querySelectorAll(".html-preview-state button")].map((b) => b.textContent)).toEqual(["Download original file"]);
    await unmount();

    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { code: "storage_switched", message: "gone" } }, { status: 410 })));
    await render(
      <HtmlPreviewDialog taskId="tsk_1" attachment={makeAttachment()} onClose={() => {}} onStorageSwitched={onSwitched} />,
      "en",
    );
    await vi.waitFor(() => expect(onSwitched).toHaveBeenCalledWith("att_html_1"));
    expect(document.querySelectorAll(".html-preview-state button")).toHaveLength(0);
    expect(document.querySelector(".html-preview-toolbar")).toBeNull();
    await unmount();

    const netFetch = vi.fn(async () => new Response("boom", { status: 502 }));
    vi.stubGlobal("fetch", netFetch);
    await render(<HtmlPreviewDialog taskId="tsk_1" attachment={makeAttachment()} onClose={() => {}} />, "en");
    await vi.waitFor(() => expect(document.querySelector(".html-preview-state .note.bad")).not.toBeNull());
    const buttons = [...document.querySelectorAll(".html-preview-state button")].map((b) => b.textContent);
    expect(buttons).toEqual(["Download original file", "Retry"]);
    await unmount();

    // Download 410 transitions dialog into storage_switched and calls onStorageSwitched
    vi.stubGlobal("fetch", vi.fn(async () =>
      Response.json({ error: { code: "storage_switched", message: "gone" } }, { status: 410 }),
    ));
    const onSwitchedDownload = vi.fn();
    await render(
      <HtmlPreviewDialog
        taskId="tsk_1"
        attachment={makeAttachment({ sizeBytes: MAX_HTML_PREVIEW_BYTES + 10 })}
        onClose={() => {}}
        onStorageSwitched={onSwitchedDownload}
      />,
      "en",
    );
    await act(async () => {
      document.querySelector<HTMLButtonElement>(".html-preview-state button")!.click();
    });
    await vi.waitFor(() => expect(onSwitchedDownload).toHaveBeenCalledWith("att_html_1"));
    expect(document.querySelectorAll(".html-preview-state button")).toHaveLength(0);
    await unmount();

    // Unmounting aborts an in-flight fetch
    const signalBox: { current: AbortSignal | undefined } = { current: undefined };
    vi.stubGlobal("fetch", vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      signalBox.current = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    }));
    await render(<HtmlPreviewDialog taskId="tsk_1" attachment={makeAttachment()} onClose={() => {}} />, "en");
    expect(signalBox.current?.aborted).toBe(false);
    await unmount();
    expect(signalBox.current?.aborted).toBe(true);
  });

  it("wires HTML preview entries in FilesPanel and CommentMediaAndRefs while keeping SVG download-only", async () => {
    const htmlMime = makeAttachment({ id: "att_h1", filename: "a.html", mimeType: "text/html" });
    const htmlOctet = makeAttachment({ id: "att_h2", filename: "b.htm", mimeType: "application/octet-stream" });
    const svg = makeAttachment({ id: "att_s1", filename: "mark.svg", mimeType: "image/svg+xml" });
    const onPreviewFiles = vi.fn();
    const onPreviewComment = vi.fn();

    await render(
      <FilesPanel
        taskId="tsk_1"
        attachments={[htmlMime, htmlOctet, svg]}
        artifacts={[]}
        readOnly
        onOpenHtmlPreview={onPreviewFiles}
        onChanged={() => {}}
      />,
      "en",
    );
    const fileButtons = (id: string) =>
      [...document.querySelectorAll(`[data-attachment-id="${id}"] button`)].map((b) => b.textContent);
    expect(fileButtons("att_h1")).toEqual(["Preview", "Download"]);
    expect(fileButtons("att_h2")).toEqual(["Preview", "Download"]);
    expect(fileButtons("att_s1")).toEqual(["Download"]);
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-attachment-id="att_h2"] button')!.click();
    });
    expect(onPreviewFiles).toHaveBeenCalledWith("att_h2");
    await unmount();

    const byId = new Map([htmlMime, htmlOctet, svg].map((item) => [item.id, item]));
    await render(
      <CommentMediaAndRefs
        taskId="tsk_1"
        comment={{
          id: "cmt_1",
          taskId: "tsk_1",
          seq: 1,
          ref: "#C1",
          stageRunId: null,
          actorType: "human",
          actorName: "Owner",
          body: "Check HTML",
          createdAt: "2026-12-23T08:00:00.000Z",
          kind: "note",
          status: null,
          scope: "task",
          scopeStageId: null,
          summary: "",
          items: [],
          parentCommentId: null,
          targetItemId: null,
          resolvedBy: null,
          resolvedAt: null,
          resolvedByCommentId: null,
          supersededByCommentId: null,
          attachmentIds: ["att_h1", "att_h2", "att_s1"],
          artifactIds: [],
          imageAnnotations: [],
          refs: [],
        }}
        attachmentsById={byId}
        artifactsById={new Map()}
        acceptanceKeySet={new Set()}
        runIdSet={new Set()}
        annotationStatsByAttachment={new Map()}
        onOpenHtmlPreview={onPreviewComment}
      />,
      "en",
    );
    const commentPreviewText = (id: string) =>
      [...document.querySelectorAll(`.comment-media-bar[data-attachment-id="${id}"] button`)].map((b) => b.textContent?.trim());
    expect(commentPreviewText("att_h1")).toContain("Preview");
    expect(commentPreviewText("att_h2")).toContain("Preview");
    expect(commentPreviewText("att_s1")).not.toContain("Preview");
    await act(async () => {
      document.querySelector<HTMLButtonElement>('.comment-media-bar[data-attachment-id="att_h1"] button')!.click();
    });
    expect(onPreviewComment).toHaveBeenCalledWith("att_h1");
  });
});
