// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AttachmentDto, CommentDto } from "../shared/dto/collaboration.js";
import type { StageRunDto, TaskStageDto } from "../shared/dto/workflow.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { SHEET_LENS_STORAGE_KEY } from "../client/src/lib/sheet-lens.js";
import { TaskDetail } from "../client/src/views/detail.js";
import { AttachmentLightbox, type LightboxOpenRequest } from "../client/src/views/detail/attachment-lightbox.js";
import type { DetailPayload } from "../client/src/views/detail/types.js";

const taskId = "tsk_lightbox_gallery";
let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stubImageUrls() {
  let seq = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:gallery-${++seq}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
}

function makeAttachment(overrides: Partial<AttachmentDto> = {}): AttachmentDto {
  return {
    id: "att_1",
    taskId,
    stageRunId: "run_1",
    filename: "shot-1.png",
    mimeType: "image/png",
    sizeBytes: 1024,
    sha256: "sha1",
    storageBackend: "local",
    uploadedByType: "human",
    uploadedByName: "Owner",
    createdAt: "2026-12-24T01:00:00.000Z",
    ...overrides,
  };
}

function makeStage(overrides: Partial<TaskStageDto> = {}): TaskStageDto {
  return {
    id: "stg_1",
    taskId,
    sourceStageId: null,
    position: 0,
    name: "开发",
    kind: "agent",
    promptTemplate: "实现",
    connectionId: "con_1",
    cwd: "/work/app",
    provider: "omp/viate/grok-4.7",
    modeId: null,
    thinkingOptionId: null,
    modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
    isolateWorkspace: false,
    autoAdvance: true,
    delaySeconds: null,
    timeoutSeconds: null,
    timeoutEscalation: null,
    waitUntil: null,
    waitUntilTime: null,
    waitTimezone: null,
    allowAgentEditTask: false,
    allowAgentSpawnTasks: false,
    allowAgentEditFutureStages: false,
    allowAgentSubmitSetupProposal: false,
    allowAgentDispatch: false,
    defaultRejectPosition: null,
    hostWeight: null,
    resourceClaims: [],
    status: "active",
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: "2026-12-24T01:00:00.000Z",
    ...overrides,
  };
}

function makeRun(overrides: Partial<StageRunDto> = {}): StageRunDto {
  return {
    id: "run_1",
    taskId,
    taskStageId: "stg_1",
    attempt: 1,
    kind: "agent",
    status: "running",
    connectionId: "con_1",
    paseoAgentId: "agt_1",
    paseoAgentTitle: "Agent",
    paseoAgentUrl: null,
    paseoWorkspaceId: null,
    provider: "omp/viate/grok-4.7",
    candidateIndex: 0,
    fallbackHistory: [],
    cwd: "/work/app",
    wakeAt: null,
    deliverySummary: null,
    deliveredBy: null,
    lastMessage: null,
    error: null,
    startedAt: "2026-12-24T01:00:00.000Z",
    finishedAt: null,
    updatedAt: "2026-12-24T01:00:00.000Z",
    spawnNonce: null,
    unreconciled: false,
    autoRejectParked: false,
    paseoUnreachableAt: null,
    paseoUnreachableReason: null,
    usage: null,
    timeoutEscalatedAt: null,
    timeoutSnoozedUntil: null,
    timeoutEscalationCount: 0,
    ...overrides,
  };
}

function makeComment(overrides: Partial<CommentDto> = {}): CommentDto {
  return {
    id: "cmt_1",
    taskId,
    seq: 1,
    ref: "#C1",
    stageRunId: "run_1",
    actorType: "human",
    actorName: "Owner",
    body: "查看多张截图",
    createdAt: "2026-12-24T01:05:00.000Z",
    kind: "note",
    status: null,
    scope: "task",
    scopeStageId: null,
    summary: "查看多张截图",
    items: [],
    parentCommentId: null,
    targetItemId: null,
    resolvedBy: null,
    resolvedAt: null,
    resolvedByCommentId: null,
    supersededByCommentId: null,
    ...overrides,
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function click(el: Element | null | undefined) {
  if (!el) throw new Error("Missing element to click");
  await act(async () => (el as HTMLElement).click());
}

function mockRect(el: Element, rect: { left: number; top: number; width: number; height: number }) {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    x: rect.left,
    y: rect.top,
    toJSON: () => ({}),
  });
}

describe("AttachmentLightbox v2 browse-default, collapsible sidebar, gallery navigation, and zoom", () => {
  it("opens in Browse mode with collapsed sidebar by default, switches modes via .seg/A without jitter, and keeps state across switches", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    stubImageUrls();
    vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>().mockImplementation(async () => (
      new Response(new Blob(["png"], { type: "image/png" }), { status: 200 })
    )));

    const a1 = makeAttachment({ id: "att_1", filename: "first.png" });
    const a2 = makeAttachment({ id: "att_2", filename: "second.png" });
    const pdf = makeAttachment({ id: "att_pdf", filename: "doc.pdf", mimeType: "application/pdf" });
    const a3 = makeAttachment({ id: "att_3", filename: "third.png" });
    const openComment = makeComment({
      id: "cmt_open",
      status: "open",
      imageAnnotations: [{ id: "1", attachmentId: a1.id, x: 0.1, y: 0.1, width: 0.2, height: 0.2, note: "待处理标注" }],
    });

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    let currentRequest: LightboxOpenRequest = {
      attachmentId: a1.id,
      sourceCommentId: "cmt_1",
      galleryAttachmentIds: [a1.id, pdf.id, a2.id, a3.id, "att_deleted", a1.id],
    };

    const renderLightbox = async (req: LightboxOpenRequest) => {
      currentRequest = req;
      const att = [a1, a2, a3, pdf].find((item) => item.id === req.attachmentId) ?? null;
      await act(async () => {
        root?.render(
          <LanguageProvider>
            <AttachmentLightbox
              request={req}
              taskId={taskId}
              attachment={att}
              attachments={[a1, a2, a3, pdf]}
              comments={[openComment]}
              stages={[]}
              runs={[]}
              currentStageId={null}
              readOnly={false}
              onClose={() => undefined}
              onJumpToComment={() => undefined}
              onCreated={() => undefined}
              onSelectAttachment={(nextId) => {
                void renderLightbox({ ...currentRequest, attachmentId: nextId, focusCommentId: null, focusAnnotationId: null });
              }}
            />
          </LanguageProvider>,
        );
      });
      await flush();
    };

    await renderLightbox(currentRequest);

    // Default Browse mode + collapsed sidebar (full-width canvas) + open warning dot + count (1).
    const overlay = document.querySelector<HTMLElement>(".lightbox-overlay")!;
    expect(overlay.dataset.drawEnabled).toBe("false");
    expect(overlay.dataset.zoomFit).toBe("true");
    expect(document.querySelector(".lightbox-sidebar")).toBeNull();
    expect(document.querySelector(".lightbox-sidebar-toggle .lightbox-sidebar-dot")).toBeTruthy();
    expect(document.querySelector(".lightbox-sidebar-toggle")?.textContent).toContain("1");
    expect(document.querySelector(".lightbox-hint")?.textContent).toContain("按 A 切至框选标注");
    expect(document.querySelector('.lightbox-toolbar .seg button[data-mode="browse"]')?.getAttribute("aria-pressed")).toBe("true");

    // Filtered out non-image (pdf), deleted ID, and duplicate a1 -> 3 items.
    expect(document.querySelector(".lightbox-nav-count")?.textContent).toBe("1 / 3");
    expect(document.querySelector(".lightbox-nav-count")?.getAttribute("role")).toBe("status");
    const prevBtn = document.querySelector<HTMLButtonElement>('button[aria-label="上一张"]')!;
    const nextBtn = document.querySelector<HTMLButtonElement>('button[aria-label="下一张"]')!;
    expect(prevBtn.disabled).toBe(true);
    expect(nextBtn.disabled).toBe(false);

    // Pressing 'A' switches to Annotate mode WITHOUT opening sidebar.
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true }));
    });
    expect(overlay.dataset.drawEnabled).toBe("true");
    expect(overlay.dataset.zoomFit).toBeUndefined();
    expect(document.querySelector(".lightbox-sidebar")).toBeNull();
    expect(document.querySelector(".lightbox-hint")?.textContent).toContain("按 A 返回浏览");

    // Zoom in to 2x before switching.
    const zoomInBtn = document.querySelector<HTMLButtonElement>('button[aria-label="放大"]')!;
    await click(zoomInBtn);
    await click(zoomInBtn);
    expect(document.querySelector(".lightbox-zoom-readout")?.textContent).toBe("200%");
    expect(document.querySelector<HTMLElement>(".lightbox-image-frame")?.dataset.zoom).toBe("2");

    // Switch via Next button -> resets zoom to 1x, keeps drawEnabled = true and sidebar collapsed.
    await click(nextBtn);
    await flush();
    expect(document.querySelector(".lightbox-nav-count")?.textContent).toBe("2 / 3");
    expect(document.querySelector(".lightbox-zoom-readout")?.textContent).toBe("适应");
    expect(document.querySelector<HTMLElement>(".lightbox-overlay")?.dataset.drawEnabled).toBe("true");
    expect(document.querySelector(".lightbox-sidebar")).toBeNull();

    // Manually expand sidebar on a2 (0 annotations), switch to a3 -> stays expanded (zero layout jitter).
    await click(document.querySelector<HTMLButtonElement>(".lightbox-sidebar-toggle"));
    expect(document.querySelector(".lightbox-sidebar")).toBeTruthy();
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    });
    await flush();
    expect(document.querySelector(".lightbox-nav-count")?.textContent).toBe("3 / 3");
    expect(document.querySelector(".lightbox-sidebar")).toBeTruthy();
    expect(document.querySelector<HTMLButtonElement>('button[aria-label="下一张"]')?.disabled).toBe(true);

    // ArrowRight at last image does not wrap around.
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    });
    await flush();
    expect(document.querySelector(".lightbox-nav-count")?.textContent).toBe("3 / 3");

    // Clicking a saved annotation box on a1 auto-expands sidebar even if closed.
    await renderLightbox({ attachmentId: a1.id, sourceCommentId: null, galleryAttachmentIds: [a1.id] });
    expect(document.querySelector(".lightbox-nav-group")).toBeNull();
    expect(document.querySelector(".lightbox-sidebar")).toBeNull();
    await click(document.querySelector<HTMLButtonElement>('[data-annotation-box="saved"]'));
    expect(document.querySelector(".lightbox-sidebar")).toBeTruthy();

    // Opening with focusCommentId auto-expands sidebar immediately.
    await renderLightbox({ attachmentId: a1.id, sourceCommentId: null, focusCommentId: openComment.id });
    expect(document.querySelector(".lightbox-sidebar")).toBeTruthy();
  });

  it("guards unsaved drafts when switching, aborts obsolete fetches, auto-expands sidebar on first draft, and shows errors when collapsed", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    stubImageUrls();

    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input, init) => {
      const url = String(input);
      if (init?.signal) signals.push(init.signal);
      if (url.includes("att_fail")) {
        return new Response(JSON.stringify({ error: { code: "storage_switched", message: "旧存储" } }), { status: 410 });
      }
      if (url.includes("att_slow")) {
        return await new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          setTimeout(() => resolve(new Response(new Blob(["slow"], { type: "image/png" }), { status: 200 })), 5000);
        });
      }
      return new Response(new Blob(["ok"], { type: "image/png" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const a1 = makeAttachment({ id: "att_1", filename: "one.png" });
    const aFail = makeAttachment({ id: "att_fail", filename: "gone.png" });
    const aSlow = makeAttachment({ id: "att_slow", filename: "slow.png" });
    const aLast = makeAttachment({ id: "att_last", filename: "last.png" });
    const all = [a1, aFail, aSlow, aLast];

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    const renderReq = async (attachmentId: string) => {
      const att = all.find((item) => item.id === attachmentId) ?? null;
      await act(async () => {
        root?.render(
          <LanguageProvider>
            <AttachmentLightbox
              request={{ attachmentId, sourceCommentId: null, galleryAttachmentIds: all.map((i) => i.id) }}
              taskId={taskId}
              attachment={att}
              attachments={all}
              comments={[]}
              stages={[]}
              runs={[]}
              currentStageId={null}
              readOnly={false}
              onClose={() => undefined}
              onJumpToComment={() => undefined}
              onCreated={() => undefined}
              onSelectAttachment={(nextId) => { void renderReq(nextId); }}
            />
          </LanguageProvider>,
        );
      });
      await flush();
    };

    await renderReq(a1.id);
    expect(document.querySelector(".lightbox-sidebar")).toBeNull();

    // Switch to Annotate mode via .seg, draw first draft box -> auto-expands sidebar.
    await click(document.querySelector<HTMLButtonElement>('.lightbox-toolbar .seg button[data-mode="annotate"]'));
    const overlay = document.querySelector<HTMLDivElement>(".lightbox-overlay")!;
    mockRect(overlay, { left: 0, top: 0, width: 200, height: 100 });
    await act(async () => {
      overlay.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1, pointerType: "mouse", clientX: 20, clientY: 20 }));
      overlay.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, button: 0, pointerId: 1, pointerType: "mouse", clientX: 120, clientY: 80 }));
      overlay.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 1, pointerType: "mouse", clientX: 120, clientY: 80 }));
    });
    expect(document.querySelectorAll('[data-annotation-box="draft"]')).toHaveLength(1);
    expect(document.querySelector(".lightbox-sidebar")).toBeTruthy();

    // Pressing ArrowRight shows discard confirmation instead of switching immediately.
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    });
    expect(document.querySelector(".lightbox-discard-bar")).toBeTruthy();
    expect(document.querySelector(".lightbox-nav-count")?.textContent).toBe("1 / 4");

    // Keyboard shortcuts should NOT fire when typing inside draft note input or composing IME.
    const noteInput = document.querySelector<HTMLInputElement>('.lightbox-draft-item input[type="text"]')!;
    await act(async () => {
      noteInput.dispatchEvent(new KeyboardEvent("keydown", { key: "+", bubbles: true, cancelable: true }));
      noteInput.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true }));
      noteInput.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "+", isComposing: true, bubbles: true, cancelable: true }));
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "a", isComposing: true, bubbles: true, cancelable: true }));
    });
    expect(document.querySelector(".lightbox-zoom-readout")?.textContent).toBe("适应");
    expect(document.querySelector<HTMLElement>(".lightbox-overlay")?.dataset.drawEnabled).toBe("true");

    // Confirm discard and switch -> moves to failed 410 image without closing dialog.
    const discardSwitchBtn = [...document.querySelectorAll("button")].find((btn) => btn.textContent?.includes("放弃并切换"))!;
    await click(discardSwitchBtn);
    await flush();
    expect(document.querySelector(".lightbox-nav-count")?.textContent).toBe("2 / 4");
    expect(document.querySelector(".lightbox-state")).toBeTruthy();

    // Even when current image fails (410), user can switch to slow image, then immediately abort it by switching to last.
    await click(document.querySelector<HTMLButtonElement>('button[aria-label="下一张"]')!);
    expect(document.querySelector(".lightbox-nav-count")?.textContent).toBe("3 / 4");
    const slowSignal = signals[signals.length - 1]!;
    expect(slowSignal.aborted).toBe(false);

    await click(document.querySelector<HTMLButtonElement>('button[aria-label="下一张"]')!);
    await flush();
    expect(slowSignal.aborted).toBe(true);
    expect(document.querySelector(".lightbox-nav-count")?.textContent).toBe("4 / 4");
    expect(document.querySelector("img.lightbox-image")).toBeTruthy();

    // Global error banner renders above .lightbox-layout even when sidebar is collapsed.
    await click(document.querySelector<HTMLButtonElement>(".lightbox-sidebar-toggle"));
    expect(document.querySelector(".lightbox-sidebar")).toBeNull();
    vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>().mockImplementation(async () => (
      new Response(JSON.stringify({ error: { message: "下载失败" } }), { status: 500 })
    )));
    await click(document.querySelector<HTMLButtonElement>('button[aria-label="下载"]'));
    await flush();
    expect(document.querySelector(".lightbox-error[role='alert']")?.textContent).toContain("下载失败");
  });

  it("supports Browse double-click 1x<->2x zoom, immediate left-drag pan without drawing, Ctrl+wheel zoom, and keyboard zoom", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    stubImageUrls();
    vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>().mockImplementation(async () => (
      new Response(new Blob(["png"], { type: "image/png" }), { status: 200 })
    )));

    const img = makeAttachment({ id: "att_zoom", filename: "zoom.png" });
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root?.render(
        <LanguageProvider>
          <AttachmentLightbox
            request={{ attachmentId: img.id, sourceCommentId: null }}
            taskId={taskId}
            attachment={img}
            comments={[]}
            stages={[]}
            runs={[]}
            currentStageId={null}
            readOnly={false}
            onClose={() => undefined}
            onJumpToComment={() => undefined}
            onCreated={() => undefined}
          />
        </LanguageProvider>,
      );
    });
    await flush();

    const stage = document.querySelector<HTMLDivElement>(".lightbox-stage")!;
    const frame = document.querySelector<HTMLDivElement>(".lightbox-image-frame")!;
    const imgEl = document.querySelector<HTMLImageElement>("img.lightbox-image")!;
    const overlay = document.querySelector<HTMLDivElement>(".lightbox-overlay")!;
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;

    mockRect(stage, { left: 0, top: 0, width: 400, height: 300 });
    mockRect(frame, { left: 50, top: 50, width: 300, height: 200 });
    mockRect(imgEl, { left: 50, top: 50, width: 300, height: 200 });
    mockRect(overlay, { left: 50, top: 50, width: 300, height: 200 });

    // Default Browse mode: dblclick zooms to 2x with real pixel dimensions, left-drag immediately pans without creating drafts.
    expect(overlay.dataset.drawEnabled).toBe("false");
    expect(overlay.dataset.zoomFit).toBe("true");
    let downPrevented = false;
    await act(async () => {
      const down = new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: "mouse", clientX: 290, clientY: 210 });
      overlay.dispatchEvent(down);
      downPrevented = down.defaultPrevented;
      overlay.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 1, pointerType: "mouse", clientX: 290, clientY: 210 }));
      overlay.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, clientX: 290, clientY: 210 }));
    });
    expect(downPrevented).toBe(false);
    expect(frame.dataset.zoom).toBe("2");
    expect(frame.dataset.zoomed).toBe("true");
    expect(overlay.dataset.panEnabled).toBe("true");
    expect(imgEl.style.width).toBe("600px");
    expect(imgEl.style.height).toBe("400px");

    stage.scrollLeft = 100;
    stage.scrollTop = 80;
    await act(async () => {
      overlay.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerId: 9, pointerType: "mouse", clientX: 200, clientY: 150 }));
      overlay.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, button: 0, pointerId: 9, pointerType: "mouse", clientX: 160, clientY: 120 }));
      overlay.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 9, pointerType: "mouse", clientX: 160, clientY: 120 }));
    });
    expect(stage.scrollLeft).toBe(140);
    expect(stage.scrollTop).toBe(110);
    expect(document.querySelectorAll('[data-annotation-box="draft"]')).toHaveLength(0);

    // Plain wheel does NOT zoom or get blocked by our wheel handler when stage is scrollable.
    Object.defineProperty(stage, "clientHeight", { value: 300, configurable: true });
    Object.defineProperty(stage, "scrollHeight", { value: 400, configurable: true });
    Object.defineProperty(stage, "clientWidth", { value: 400, configurable: true });
    Object.defineProperty(stage, "scrollWidth", { value: 600, configurable: true });
    const plainWheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 40 });
    await act(async () => { stage.dispatchEvent(plainWheel); });
    expect(plainWheel.defaultPrevented).toBe(false);
    expect(frame.dataset.zoom).toBe("2");

    // Ctrl+wheel zooms in to 3x and prevents default page zoom.
    const ctrlWheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100 });
    Object.defineProperties(ctrlWheel, { ctrlKey: { value: true }, clientX: { value: 200 }, clientY: { value: 150 } });
    await act(async () => { stage.dispatchEvent(ctrlWheel); });
    expect(ctrlWheel.defaultPrevented).toBe(true);
    expect(frame.dataset.zoom).toBe("3");
    expect(imgEl.style.width).toBe("900px");

    // Keyboard '+' zooms to 4x, '-' zooms to 3x, '0' resets to 1x.
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "+", shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(frame.dataset.zoom).toBe("4");
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "-", bubbles: true, cancelable: true }));
    });
    expect(frame.dataset.zoom).toBe("3");
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "0", bubbles: true, cancelable: true }));
    });
    expect(frame.dataset.zoom).toBe("1");
    expect(frame.dataset.zoomed).toBeUndefined();
    expect(imgEl.style.width).toBe("");
  });

  it("collects comment-scoped and files-scoped galleries in TaskDetail", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    localStorage.setItem(SHEET_LENS_STORAGE_KEY, "hybrid");
    stubImageUrls();
    vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>().mockImplementation(async () => (
      new Response(new Blob(["png"], { type: "image/png" }), { status: 200 })
    )));

    const stage = makeStage();
    const run = makeRun();
    const img1 = makeAttachment({ id: "att_1", filename: "c1-a.png" });
    const img2 = makeAttachment({ id: "att_2", filename: "c1-b.png" });
    const img3 = makeAttachment({ id: "att_3", filename: "c2-only.png" });
    const comment1 = makeComment({
      id: "cmt_1",
      seq: 1,
      ref: "#C1",
      attachmentIds: [img1.id],
      imageAnnotations: [{ id: "1", attachmentId: img2.id, x: 0.1, y: 0.1, width: 0.2, height: 0.2, note: "补充图" }],
    });
    const comment2 = makeComment({ id: "cmt_2", seq: 2, ref: "#C2", attachmentIds: [img3.id] });

    const payload: DetailPayload = {
      task: {
        id: taskId,
        projectId: "prj_1",
        projectName: "Folio",
        title: "画廊范围验证",
        description: "",
        status: "in_progress",
        priority: "none",
        ownerType: "human",
        ownerName: "Owner",
        ownerAgentKey: null,
        reviewerName: "Owner",
        nextAction: "",
        acceptanceCriteria: "",
        templateId: null,
        workflowState: "running",
        currentStageId: stage.id,
        currentRunId: run.id,
        maxRejects: 3,
        autoRejectCount: 0,
        reuseStageAgent: true,
        archiveAgentOnStageDeliver: false,
        archiveWorkspaceOnWorkflowComplete: false,
        worktreeEnabled: false,
        worktreeBase: null,
        rejectLimitPrompt: "",
        autoRejectSourceStageId: null,
        externalRef: null,
        externalUrl: "",
        externalSourceId: null,
        taskTypeId: null,
        taskType: null,
        createdAt: "2026-12-24T00:00:00.000Z",
        updatedAt: "2026-12-24T01:00:00.000Z",
        completedAt: null,
        closedAt: null,
        closedBy: null,
        closeReason: null,
      },
      acceptanceAction: null,
      acceptanceChecklist: [],
      acceptanceChecklistRevision: 1,
      artifacts: [],
      activity: [],
      associations: [],
      dispatches: [],
      stages: [stage],
      archivedStages: [],
      runs: [run],
      comments: [comment1, comment2],
      commentStageIds: [stage.id],
      attachments: [img1, img2, img3],
      links: [],
      currentWorkspace: null,
      costSummary: null,
      stageStopReason: null,
    };

    vi.spyOn(api, "request").mockResolvedValue(payload as never);

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(
        <LanguageProvider>
          <TaskDetail
            taskId={taskId}
            projects={[]}
            connections={[]}
            revision={1}
            onChanged={() => undefined}
            onClose={() => undefined}
            onOpenTask={() => undefined}
          />
        </LanguageProvider>,
      );
    });
    await flush();

    // Open image from comment #C1 -> gallery contains only img1 + img2 (2 images), sidebar collapsed.
    await click(host.querySelector<HTMLButtonElement>('[data-comment-id="cmt_1"] .comment-media-thumb-card .thumb-trigger'));
    await flush();
    expect(document.querySelector(".lightbox-nav-count")?.textContent).toBe("1 / 2");
    expect(document.querySelector(".lightbox-sidebar")).toBeNull();

    // Close and open Task Dossier Files tab -> gallery contains all 3 images.
    await click(document.querySelector<HTMLButtonElement>('button[aria-label="关闭"]'));
    await click(host.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]'));
    const filesTab = host.querySelector<HTMLButtonElement>('[data-dossier-tab="files"]')!;
    await click(filesTab);
    await flush();
    const filePreviewBtn = [...host.querySelectorAll('[data-attachment-id="att_2"] button')].find((btn) => btn.textContent?.includes("预览"))!;
    await click(filePreviewBtn);
    await flush();
    expect(document.querySelector(".lightbox-nav-count")?.textContent).toBe("2 / 3");
    expect(document.querySelector(".lightbox-nav-count")?.getAttribute("role")).toBe("status");
  });

  it("hides .seg in readOnly mode, accumulates tiny pinch deltas, guards modifier arrows, ignores touch drag-pan, switches past decodeError, and preserves sourceCommentId", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    stubImageUrls();
    vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>().mockImplementation(async () => (
      new Response(new Blob(["png"], { type: "image/png" }), { status: 200 })
    )));

    const a1 = makeAttachment({ id: "att_1", filename: "one.png" });
    const a2 = makeAttachment({ id: "att_2", filename: "two.png" });
    const all = [a1, a2];
    const postBodies: Array<Record<string, unknown>> = [];
    vi.spyOn(api, "request").mockImplementation(async (_path, init) => {
      if (init?.method === "POST" && typeof init.body === "string") {
        const parsed = JSON.parse(init.body) as Record<string, unknown>;
        postBodies.push(parsed);
        return { comment: makeComment({ id: "cmt_follow", seq: 2, ref: "#C2", body: String(parsed.body) }) } as never;
      }
      return {} as never;
    });

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    const renderLightbox = async (attachmentId: string, readOnly = false) => {
      const att = all.find((item) => item.id === attachmentId) ?? null;
      await act(async () => {
        root?.render(
          <LanguageProvider>
            <AttachmentLightbox
              request={{ attachmentId, sourceCommentId: "cmt_origin", galleryAttachmentIds: all.map((i) => i.id) }}
              taskId={taskId}
              attachment={att}
              attachments={all}
              comments={[]}
              stages={[makeStage()]}
              runs={[makeRun()]}
              currentStageId="stg_1"
              commentStageIds={["stg_1"]}
              readOnly={readOnly}
              onClose={() => undefined}
              onJumpToComment={() => undefined}
              onCreated={() => undefined}
              onSelectAttachment={(nextId) => { void renderLightbox(nextId, readOnly); }}
            />
          </LanguageProvider>,
        );
      });
      await flush();
    };

    // 1. readOnly hides .seg, keeps sidebar toggle, shows read-only hint, supports dblclick/pinch/mouse pan.
    await renderLightbox(a1.id, true);
    expect(document.querySelector(".lightbox-toolbar .seg")).toBeNull();
    expect(document.querySelector(".lightbox-sidebar-toggle")).toBeTruthy();
    expect(document.querySelector(".lightbox-hint")?.textContent).toContain("只读查看");

    const stage = document.querySelector<HTMLDivElement>(".lightbox-stage")!;
    const frame = document.querySelector<HTMLDivElement>(".lightbox-image-frame")!;
    const imgEl = document.querySelector<HTMLImageElement>("img.lightbox-image")!;
    const overlay = document.querySelector<HTMLDivElement>(".lightbox-overlay")!;
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    mockRect(stage, { left: 0, top: 0, width: 400, height: 300 });
    mockRect(frame, { left: 50, top: 50, width: 300, height: 200 });
    mockRect(imgEl, { left: 50, top: 50, width: 300, height: 200 });
    mockRect(overlay, { left: 50, top: 50, width: 300, height: 200 });

    // Modifier + Arrow keys and 'A' in readOnly must not switch images.
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true, bubbles: true, cancelable: true }));
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", ctrlKey: true, bubbles: true, cancelable: true }));
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", metaKey: true, bubbles: true, cancelable: true }));
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true }));
    });
    expect(document.querySelector(".lightbox-nav-count")?.textContent).toBe("1 / 2");
    expect(overlay.dataset.drawEnabled).toBe("false");

    // 5 tiny pinch events (total -10 < 40) must NOT zoom straight to 4x.
    for (let i = 0; i < 5; i++) {
      const pinch = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -2 });
      Object.defineProperties(pinch, { ctrlKey: { value: true }, clientX: { value: 200 }, clientY: { value: 150 } });
      await act(async () => { stage.dispatchEvent(pinch); });
      expect(pinch.defaultPrevented).toBe(true);
    }
    expect(frame.dataset.zoom).toBe("1");

    const pinchCommit = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -30 });
    Object.defineProperties(pinchCommit, { ctrlKey: { value: true }, clientX: { value: 200 }, clientY: { value: 150 } });
    await act(async () => { stage.dispatchEvent(pinchCommit); });
    expect(frame.dataset.zoom).toBe("1.5");

    await act(async () => {
      overlay.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, clientX: 200, clientY: 150 }));
    });
    expect(frame.dataset.zoom).toBe("1");
    await act(async () => {
      overlay.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, clientX: 200, clientY: 150 }));
    });
    expect(frame.dataset.zoom).toBe("2");
    expect(overlay.dataset.panEnabled).toBe("true");

    // Touch drag must NOT trigger JS mouse panning.
    stage.scrollLeft = 50;
    stage.scrollTop = 40;
    await act(async () => {
      overlay.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 3, pointerType: "touch", clientX: 200, clientY: 150 }));
      overlay.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 3, pointerType: "touch", clientX: 120, clientY: 100 }));
      overlay.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 3, pointerType: "touch", clientX: 120, clientY: 100 }));
    });
    expect(stage.scrollLeft).toBe(50);
    expect(stage.scrollTop).toBe(40);

    // Mouse drag DOES pan in readOnly mode.
    await act(async () => {
      overlay.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 4, pointerType: "mouse", clientX: 200, clientY: 150 }));
      overlay.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 4, pointerType: "mouse", clientX: 160, clientY: 130 }));
      overlay.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 4, pointerType: "mouse", clientX: 160, clientY: 130 }));
    });
    expect(stage.scrollLeft).toBe(90);
    expect(stage.scrollTop).toBe(60);

    // 2. Decode error still permits switching to adjacent image.
    await act(async () => { imgEl.dispatchEvent(new Event("error")); });
    expect(document.querySelector(".lightbox-overlay")).toBeNull();
    await click(document.querySelector<HTMLButtonElement>('button[aria-label="下一张"]')!);
    await flush();
    expect(document.querySelector(".lightbox-nav-count")?.textContent).toBe("2 / 2");
    expect(document.querySelector("img.lightbox-image")).toBeTruthy();

    // 3. Switching within a comment gallery preserves sourceCommentId as parentCommentId when posting follow-up.
    await renderLightbox(a1.id, false);
    await click(document.querySelector<HTMLButtonElement>('button[aria-label="下一张"]')!);
    await flush();
    await click(document.querySelector<HTMLButtonElement>('.lightbox-toolbar .seg button[data-mode="annotate"]'));
    const overlay2 = document.querySelector<HTMLDivElement>(".lightbox-overlay")!;
    mockRect(overlay2, { left: 0, top: 0, width: 200, height: 100 });
    await act(async () => {
      overlay2.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 5, pointerType: "mouse", clientX: 20, clientY: 20 }));
      overlay2.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 5, pointerType: "mouse", clientX: 120, clientY: 80 }));
      overlay2.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 5, pointerType: "mouse", clientX: 120, clientY: 80 }));
    });
    const noteInput = document.querySelector<HTMLInputElement>('.lightbox-draft-item input[type="text"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(noteInput, "切图后标注");
      noteInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const submitBtn = [...document.querySelectorAll("button")].find((btn) => btn.textContent?.includes("提交标注跟进"))!;
    await click(submitBtn);
    expect(postBodies).toHaveLength(1);
    expect(postBodies[0]).toMatchObject({
      parentCommentId: "cmt_origin",
      imageAnnotations: [{ attachmentId: a2.id, note: "切图后标注" }],
    });
  });
});
