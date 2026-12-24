// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReviewBriefAttachmentDto } from "../shared/dto/review-brief.js";
import { LanguageProvider } from "../client/src/lib/language.js";
import { MAX_HTML_PREVIEW_BYTES } from "../client/src/views/detail/html-preview-sandbox.js";
import { ReviewBriefAttachments } from "../client/src/views/detail/review-brief-attachments.js";

const now = "2026-12-24T10:00:00.000Z";
let root: Root | undefined;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(async () => {
  if (root) {
    await act(async () => { root?.unmount(); });
    root = undefined;
  }
  document.body.innerHTML = "";
  delete document.documentElement.dataset.theme;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => { await Promise.resolve(); });
  }
}

function makeAtt(overrides: Partial<ReviewBriefAttachmentDto> & { id: string; filename: string; mimeType: string }): ReviewBriefAttachmentDto {
  return {
    sizeBytes: 1024,
    createdAt: now,
    ...overrides,
  };
}

async function mount(node: React.ReactNode) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<LanguageProvider>{node}</LanguageProvider>);
  });
  await flush();
  return host;
}

describe("ReviewBriefAttachments UI", () => {
  it("renders nothing when attachmentIds is empty", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const host = await mount(
      <ReviewBriefAttachments
        taskId="tsk_1"
        attachmentIds={[]}
        attachments={[]}
        defaultExpandHtml
      />,
    );
    expect(host.querySelector(".rb-att")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("renders single sandboxed HTML stage, switches tabs aborting previous request, image gallery, file bar, and deleted row", async () => {
    document.documentElement.dataset.theme = "light";
    const aborts: string[] = [];
    const urls: string[] = [];

    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mock-image");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const fetchSpy = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      if (init?.signal) {
        init.signal.addEventListener("abort", () => aborts.push(url));
      }
      if (url.includes("att_h1")) {
        return new Promise<Response>((resolve) => {
          setTimeout(() => {
            resolve(new Response("<!doctype html><html><body><h1>Proto 1</h1></body></html>", {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
            }));
          }, 50);
        });
      }
      if (url.includes("att_h2")) {
        return Promise.resolve(new Response("<!doctype html><html><body><h1>Proto 2</h1></body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }));
      }
      if (url.includes("att_i1") || url.includes("att_i2")) {
        return Promise.resolve(new Response(new Uint8Array([137, 80, 78, 71]), {
          status: 200,
          headers: { "content-type": "image/png" },
        }));
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    });
    vi.stubGlobal("fetch", fetchSpy);

    const onOpenHtmlPreview = vi.fn();
    const onOpenLightbox = vi.fn();
    const onLocateAttachment = vi.fn();
    const atts: ReviewBriefAttachmentDto[] = [
      makeAtt({ id: "att_h1", filename: "alpha.html", mimeType: "text/html", sizeBytes: 4200 }),
      makeAtt({ id: "att_h2", filename: "beta.html", mimeType: "text/html", sizeBytes: 3100 }),
      makeAtt({ id: "att_i1", filename: "desktop.png", mimeType: "image/png", sizeBytes: 24800 }),
      makeAtt({ id: "att_i2", filename: "mobile.png", mimeType: "image/png", sizeBytes: 16400 }),
      makeAtt({ id: "att_pdf", filename: "spec.pdf", mimeType: "application/pdf", sizeBytes: 120000 }),
    ];

    const host = await mount(
      <ReviewBriefAttachments
        taskId="tsk_1"
        attachmentIds={["att_h1", "att_h2", "att_i1", "att_i2", "att_pdf", "att_deleted"]}
        attachments={atts}
        defaultExpandHtml
        annotationStatsByAttachment={new Map([["att_i1", { total: 2, open: 1 }]])}
        onOpenHtmlPreview={onOpenHtmlPreview}
        onOpenLightbox={onOpenLightbox}
        onLocateAttachment={onLocateAttachment}
      />,
    );

    // Deleted attachment renders neutral row without 404 fetch
    const deletedRow = host.querySelector('.rb-file-bar[data-deleted="true"]');
    expect(deletedRow?.textContent).toContain("att_deleted");
    expect(urls.some((u) => u.includes("att_deleted"))).toBe(false);

    // Multi-HTML tabs switch immediately and abort previous in-flight request
    const tabs = [...host.querySelectorAll<HTMLButtonElement>(".rb-html-tab")];
    expect(tabs).toHaveLength(2);
    expect(tabs[0]?.getAttribute("aria-pressed")).toBe("true");

    await act(async () => { tabs[1]!.click(); });
    await flush();
    expect(aborts.some((u) => u.includes("att_h1"))).toBe(true);
    expect(tabs[1]?.getAttribute("aria-pressed")).toBe("true");

    const iframes = host.querySelectorAll("iframe.rb-html-frame");
    expect(iframes).toHaveLength(1);
    const frame = iframes[0]!;
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame.getAttribute("srcdoc")).toContain("default-src 'none'");
    expect(frame.getAttribute("srcdoc")).toContain("--paseo-surface-0:");
    expect(frame.getAttribute("srcdoc")).toContain("Proto 2");

    // Fullscreen/viewport button calls shared HtmlPreviewDialog opener
    const fullBtn = [...host.querySelectorAll<HTMLButtonElement>(".rb-html-actions button")].find((b) =>
      b.textContent?.includes("全屏 / 视口"),
    );
    expect(fullBtn).toBeTruthy();
    await act(async () => { fullBtn!.click(); });
    expect(onOpenHtmlPreview).toHaveBeenCalledWith("att_h2");

    // Gallery shows 2 images in pair mode, annotation badge, and opens Lightbox with ordered galleryAttachmentIds
    const gallery = host.querySelector(".rb-gallery");
    expect(gallery?.getAttribute("data-count")).toBe("pair");
    const firstTrigger = host.querySelector<HTMLButtonElement>('[data-attachment-id="att_i1"] .thumb-trigger');
    expect(firstTrigger?.getAttribute("aria-label")).toContain("desktop.png");
    expect(firstTrigger?.getAttribute("aria-label")).toContain("2");
    await act(async () => { firstTrigger!.click(); });
    expect(onOpenLightbox).toHaveBeenCalledWith({
      attachmentId: "att_i1",
      sourceCommentId: null,
      galleryAttachmentIds: ["att_i1", "att_i2"],
    });

    // Locate non-visual PDF button calls onLocateAttachment
    const locateBtn = host.querySelector<HTMLButtonElement>('[data-attachment-id="att_pdf"] .rb-file-actions button:last-child');
    await act(async () => { locateBtn!.click(); });
    expect(onLocateAttachment).toHaveBeenCalledWith("att_pdf");
  });

  it("defers HTML fetching when collapsed and only loads on expand", async () => {
    const requestedUrls: string[] = [];
    const fetchSpy = vi.fn((input: RequestInfo | URL) => {
      requestedUrls.push(String(input));
      return Promise.resolve(new Response("<p>Lazy</p>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }));
    });
    vi.stubGlobal("fetch", fetchSpy);

    const host = await mount(
      <ReviewBriefAttachments
        taskId="tsk_1"
        attachmentIds={["att_h1", "att_h2"]}
        attachments={[
          makeAtt({ id: "att_h1", filename: "one.html", mimeType: "text/html" }),
          makeAtt({ id: "att_h2", filename: "two.html", mimeType: "text/html" }),
        ]}
        defaultExpandHtml={false}
      />,
    );

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(host.querySelector("iframe")).toBeNull();

    // Switching tabs while collapsed must NOT fetch
    const tabs = [...host.querySelectorAll<HTMLButtonElement>(".rb-html-tab")];
    await act(async () => { tabs[1]!.click(); });
    await flush();
    expect(fetchSpy).not.toHaveBeenCalled();

    // Expanding fetches only the selected tab
    const expandBtn = [...host.querySelectorAll<HTMLButtonElement>(".rb-html-actions button")].find((b) =>
      b.textContent?.includes("展开内联预览"),
    );
    await act(async () => { expandBtn!.click(); });
    await flush();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(requestedUrls[0]).toContain("att_h2");
    expect(host.querySelector("iframe.rb-html-frame")).not.toBeNull();
  });

  it("handles >2MiB without duplicate header download, invalid UTF-8, empty file, 410 gone propagation, and network retry", async () => {
    // >2 MiB
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const largeHost = await mount(
      <ReviewBriefAttachments
        taskId="tsk_1"
        attachmentIds={["att_big"]}
        attachments={[makeAtt({ id: "att_big", filename: "huge.html", mimeType: "text/html", sizeBytes: MAX_HTML_PREVIEW_BYTES + 1 })]}
        defaultExpandHtml
      />,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(largeHost.querySelector('.rb-html-stage[data-state="too_large"]')).not.toBeNull();
    // Header download icon is hidden when stage displays inline download button
    expect(largeHost.querySelector('.rb-html-actions button[title="下载原文件"]')).toBeNull();
    await act(async () => { root?.unmount(); });
    root = undefined;
    document.body.innerHTML = "";

    // Invalid UTF-8
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(new Uint8Array([0xff, 0xfe, 0x00]), { status: 200 }))));
    const badHost = await mount(
      <ReviewBriefAttachments
        taskId="tsk_1"
        attachmentIds={["att_bad"]}
        attachments={[makeAtt({ id: "att_bad", filename: "bad.html", mimeType: "text/html" })]}
        defaultExpandHtml
      />,
    );
    expect(badHost.querySelector('.rb-html-stage[data-state="invalid_text"]')).not.toBeNull();
    await act(async () => { root?.unmount(); });
    root = undefined;
    document.body.innerHTML = "";

    // Empty HTML
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response("   ", { status: 200 }))));
    const emptyHost = await mount(
      <ReviewBriefAttachments
        taskId="tsk_1"
        attachmentIds={["att_empty"]}
        attachments={[makeAtt({ id: "att_empty", filename: "empty.html", mimeType: "text/html" })]}
        defaultExpandHtml
      />,
    );
    expect(emptyHost.querySelector('.rb-html-stage[data-state="empty"]')).not.toBeNull();
    await act(async () => { root?.unmount(); });
    root = undefined;
    document.body.innerHTML = "";

    // 410 storage_switched propagates and hides preview/download across image/file/html
    const onStorageSwitched = vi.fn();
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json(
      { error: { code: "storage_switched", message: "gone" } },
      { status: 410 },
    ))));
    const goneHost = await mount(
      <ReviewBriefAttachments
        taskId="tsk_1"
        attachmentIds={["att_h", "att_i", "att_f"]}
        attachments={[
          makeAtt({ id: "att_h", filename: "legacy.html", mimeType: "text/html" }),
          makeAtt({ id: "att_i", filename: "legacy.png", mimeType: "image/png" }),
          makeAtt({ id: "att_f", filename: "legacy.pdf", mimeType: "application/pdf" }),
        ]}
        defaultExpandHtml
        goneIds={new Set(["att_i", "att_f"])}
        onStorageSwitched={onStorageSwitched}
      />,
    );
    expect(onStorageSwitched).toHaveBeenCalledWith("att_h");
    expect(goneHost.querySelector('.rb-html-stage[data-state="storage_switched"]')).not.toBeNull();
    expect(goneHost.querySelector(".rb-gallery-gone")).not.toBeNull();
    expect(goneHost.querySelector('.rb-file-bar[data-gone="true"] .rb-file-actions')).toBeNull();
    await act(async () => { root?.unmount(); });
    root = undefined;
    document.body.innerHTML = "";

    // Network error + retry
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(() => {
      calls += 1;
      if (calls === 1) return Promise.reject(new Error("offline"));
      return Promise.resolve(new Response("<p>Recovered</p>", { status: 200 }));
    }));
    const retryHost = await mount(
      <ReviewBriefAttachments
        taskId="tsk_1"
        attachmentIds={["att_net"]}
        attachments={[makeAtt({ id: "att_net", filename: "flaky.html", mimeType: "text/html" })]}
        defaultExpandHtml
      />,
    );
    expect(retryHost.querySelector('.rb-html-stage[data-state="network_error"]')).not.toBeNull();
    const retryBtn = [...retryHost.querySelectorAll<HTMLButtonElement>(".rb-html-state-actions button")].find((b) =>
      b.textContent?.includes("重试"),
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => { retryBtn!.click(); });
    await flush();
    expect(retryHost.querySelector('.rb-html-stage[data-state="ready"] iframe')).not.toBeNull();
  });
});
