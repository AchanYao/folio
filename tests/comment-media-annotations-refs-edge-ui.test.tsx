// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ArtifactDto,
  AttachmentDto,
  CommentDto,
} from "../shared/dto/collaboration.js";
import type { StageRunDto, TaskStageDto } from "../shared/dto/workflow.js";
import { api } from "../client/src/lib/api.js";
import { MAX_ATTACHMENT_BYTES } from "../client/src/lib/labels.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { SHEET_LENS_STORAGE_KEY } from "../client/src/lib/sheet-lens.js";
import { TaskDetail, type InboxDetailBridge } from "../client/src/views/detail.js";
import { ActivityPanel } from "../client/src/views/detail/activity.js";
import { AttachmentLightbox } from "../client/src/views/detail/attachment-lightbox.js";
import { AuthenticatedAttachmentThumb } from "../client/src/views/detail/attachment-media.js";
import type { DetailPayload } from "../client/src/views/detail/types.js";

const taskId = "tsk_media_edge";
let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  localStorage.removeItem(SHEET_LENS_STORAGE_KEY);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeAttachment(overrides: Partial<AttachmentDto> = {}): AttachmentDto {
  return {
    id: "att_edge_1",
    taskId,
    stageRunId: "run_1",
    filename: "edge.png",
    mimeType: "image/png",
    sizeBytes: 1024,
    sha256: "deadbeef",
    storageBackend: "local",
    uploadedByType: "human",
    uploadedByName: "Owner",
    createdAt: "2026-06-01T10:00:00.000Z",
    ...overrides,
  };
}

function makeArtifact(overrides: Partial<ArtifactDto> = {}): ArtifactDto {
  return {
    id: "art_edge_1",
    taskId,
    label: "设计稿",
    href: "https://example.com/design",
    createdBy: "Owner",
    createdAt: "2026-06-01T10:00:00.000Z",
    ...overrides,
  };
}

function makeStage(overrides: Partial<TaskStageDto> = {}): TaskStageDto {
  return {
    id: "stg_edge_1",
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
    createdAt: "2026-06-01T09:00:00.000Z",
    updatedAt: "2026-06-01T10:00:00.000Z",
    ...overrides,
  };
}

function makeRun(overrides: Partial<StageRunDto> = {}): StageRunDto {
  return {
    id: "run_edge_1",
    taskId,
    taskStageId: "stg_edge_1",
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
    startedAt: "2026-06-01T10:00:00.000Z",
    finishedAt: null,
    updatedAt: "2026-06-01T10:00:00.000Z",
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
    id: "cmt_edge_1",
    taskId,
    seq: 1,
    ref: "#C1",
    stageRunId: "run_edge_1",
    actorType: "human",
    actorName: "Owner",
    body: "核对",
    createdAt: "2026-06-01T10:05:00.000Z",
    kind: "note",
    status: null,
    scope: "task",
    scopeStageId: null,
    summary: "核对",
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

async function click(el: Element | null | undefined) {
  if (!el) throw new Error("Missing element to click");
  await act(async () => (el as HTMLElement).click());
}

async function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("comment composer drag-and-drop, size rejection, pending drop guard, and object URL cleanup", () => {
  it("handles drag-and-drop, rejects >25 MiB files, revokes preview URLs, blocks empty-body submit with extras, and ignores drops while submitting", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    let seq = 0;
    const createSpy = vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:edge-${++seq}`);
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);

    let resolveUpload!: (value: unknown) => void;
    const uploadPromise = new Promise((resolve) => { resolveUpload = resolve; });
    vi.spyOn(api, "upload").mockImplementation(() => uploadPromise as never);
    vi.spyOn(api, "request").mockResolvedValue({ comment: makeComment({ id: "cmt_posted", seq: 2, ref: "#C2" }) } as never);

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(
        <LanguageProvider>
          <ActivityPanel taskId={taskId} comments={[]} onChanged={() => undefined} />
        </LanguageProvider>,
      );
    });

    const form = host.querySelector<HTMLFormElement>("form.comment-composer")!;

    // Oversized file (> 25 MiB) is rejected with an error message and creates no draft.
    const hugeFile = new File(["x"], "huge.png", { type: "image/png" });
    Object.defineProperty(hugeFile, "size", { value: MAX_ATTACHMENT_BYTES + 1 });
    await act(async () => {
      const dropEvent = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(dropEvent, "dataTransfer", { value: { files: [hugeFile], types: ["Files"] } });
      form.dispatchEvent(dropEvent);
    });
    expect(host.textContent).toContain("huge.png");
    expect(host.querySelectorAll(".comment-draft-pill")).toHaveLength(0);

    // Valid image dropped creates a draft with preview URL; removing revokes the URL.
    const dropFile1 = new File(["img"], "drop-1.png", { type: "image/png" });
    await act(async () => {
      const dropEvent = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(dropEvent, "dataTransfer", { value: { files: [dropFile1], types: ["Files"] } });
      form.dispatchEvent(dropEvent);
    });
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(host.querySelectorAll(".comment-draft-pill")).toHaveLength(1);

    // Submitting with draft extras but empty body shows a clear validation error instead of silently doing nothing.
    const submitBtn = host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await click(submitBtn);
    expect(host.textContent).toContain("请填写评论正文后再发送");

    await click(host.querySelector<HTMLButtonElement>('button[aria-label="移除 drop-1.png"]'));
    expect(revokeSpy).toHaveBeenCalledWith("blob:edge-1");

    // Drop a second image, fill body, begin submit (pending upload), and confirm in-flight drop is ignored.
    const dropFile2 = new File(["img2"], "drop-2.png", { type: "image/png" });
    await act(async () => {
      const dropEvent = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(dropEvent, "dataTransfer", { value: { files: [dropFile2], types: ["Files"] } });
      form.dispatchEvent(dropEvent);
    });
    const textarea = host.querySelector<HTMLTextAreaElement>("textarea")!;
    await setInputValue(textarea, "测试提交中防重入");

    await act(async () => {
      submitBtn.click();
    });

    // While upload is in flight (op.pending), dropping another file must be ignored.
    const lateFile = new File(["late"], "late.png", { type: "image/png" });
    await act(async () => {
      const dropEvent = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(dropEvent, "dataTransfer", { value: { files: [lateFile], types: ["Files"] } });
      form.dispatchEvent(dropEvent);
    });
    expect(host.textContent).not.toContain("late.png");

    await act(async () => {
      resolveUpload({ attachment: makeAttachment({ id: "att_drop_2", filename: "drop-2.png" }) });
      await Promise.resolve();
    });
    expect(revokeSpy).toHaveBeenCalledWith("blob:edge-2");
  });
});

describe("AuthenticatedAttachmentThumb non-410 fallback and AttachmentLightbox resilience", () => {
  it("renders error + Retry + Download on non-410 thumbnail failure and recovers on retry", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:thumb-ok");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);

    let calls = 0;
    vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
      calls += 1;
      if (calls === 1) return new Response(JSON.stringify({ error: { message: "服务暂时不可用" } }), { status: 500 });
      return new Response(new Blob(["png"], { type: "image/png" }), { status: 200 });
    }));

    const downloaded = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(
        <LanguageProvider>
          <AuthenticatedAttachmentThumb
            href="/api/tasks/tsk_media_edge/attachments/att_edge_1?inline=1"
            alt="edge.png"
            onDownload={downloaded}
          />
        </LanguageProvider>,
      );
    });
    await act(async () => { await Promise.resolve(); });

    expect(host.textContent).toContain("服务暂时不可用");
    const downloadBtn = [...host.querySelectorAll("button")].find((btn) => btn.textContent?.includes("下载原文件"))!;
    await click(downloadBtn);
    expect(downloaded).toHaveBeenCalledTimes(1);

    const retryBtn = [...host.querySelectorAll("button")].find((btn) => btn.textContent?.includes("重试"))!;
    await click(retryBtn);
    await act(async () => { await Promise.resolve(); });
    expect(host.querySelector("img.thumb")?.getAttribute("src")).toBe("blob:thumb-ok");
  });

  it("handles lostpointercapture, guards closing with unsaved drafts, and shows decode-error fallback on broken image", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:lightbox-ok");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(new Blob(["png"], { type: "image/png" }), { status: 200 })));

    const img = makeAttachment();
    const onClose = vi.fn();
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
            onClose={onClose}
            onJumpToComment={() => undefined}
            onCreated={() => undefined}
          />
        </LanguageProvider>,
      );
    });
    await act(async () => { await Promise.resolve(); });

    const overlay = document.querySelector<HTMLDivElement>(".lightbox-overlay")!;
    vi.spyOn(overlay, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, width: 200, height: 100, right: 200, bottom: 100, x: 0, y: 0, toJSON: () => ({}),
    });

    // Switch from default Browse mode to Annotate mode before dragging.
    await click(document.querySelector<HTMLButtonElement>('.lightbox-toolbar .seg button[data-mode="annotate"]'));

    // Drag interrupted by lostpointercapture cancels cleanly without leaving active drag box.
    await act(async () => {
      overlay.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 7, pointerType: "mouse", clientX: 20, clientY: 20 }));
      overlay.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, button: 0, pointerId: 7, pointerType: "mouse", clientX: 120, clientY: 80 }));
      overlay.dispatchEvent(new PointerEvent("lostpointercapture", { bubbles: true, pointerId: 7, pointerType: "mouse" }));
    });
    expect(document.querySelector('[data-annotation-box="drawing"]')).toBeNull();
    expect(document.querySelectorAll('[data-annotation-box="draft"]')).toHaveLength(0);

    // Draw a valid draft box, then click Close -> shows discard confirmation instead of closing immediately.
    await act(async () => {
      overlay.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 8, pointerType: "mouse", clientX: 20, clientY: 20 }));
      overlay.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, button: 0, pointerId: 8, pointerType: "mouse", clientX: 120, clientY: 80 }));
      overlay.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 8, pointerType: "mouse", clientX: 120, clientY: 80 }));
    });
    expect(document.querySelectorAll('[data-annotation-box="draft"]')).toHaveLength(1);

    const closeBtn = document.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!;
    await click(closeBtn);
    expect(onClose).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("未提交的框选标注");

    // Keep editing dismisses the confirmation bar and keeps draft intact.
    const keepBtn = [...document.querySelectorAll("button")].find((btn) => btn.textContent?.includes("继续编辑"))!;
    await click(keepBtn);
    expect(document.querySelector(".lightbox-discard-bar")).toBeNull();
    expect(document.querySelectorAll('[data-annotation-box="draft"]')).toHaveLength(1);

    // Image decode error hides overlay and shows download + retry fallback.
    const imgEl = document.querySelector<HTMLImageElement>("img.lightbox-image")!;
    await act(async () => {
      imgEl.dispatchEvent(new Event("error"));
    });
    expect(document.querySelector(".lightbox-overlay")).toBeNull();
    expect(document.body.textContent).toContain("下载原文件");

    // Confirming discard closes the lightbox.
    await click(closeBtn);
    const discardBtn = [...document.querySelectorAll("button")].find((btn) => btn.textContent?.includes("放弃并关闭"))!;
    await click(discardBtn);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("cross-tab ref navigation dirty guard", () => {
  it("preserves unsaved comment draft without blocking when opening Files dossier tab, and guards leaving dirty Properties tab", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    localStorage.setItem(SHEET_LENS_STORAGE_KEY, "hybrid");
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:guard-ok");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => undefined);

    const stage = makeStage();
    const run = makeRun();
    const artifact = makeArtifact();
    const payload: DetailPayload = {
      task: {
        id: taskId,
        projectId: "prj_1",
        projectName: "Folio",
        title: "脏草稿保护",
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
        createdAt: "2026-06-01T09:00:00.000Z",
        updatedAt: "2026-06-01T10:00:00.000Z",
        completedAt: null,
        closedAt: null,
        closedBy: null,
        closeReason: null,
      },
      acceptanceAction: null,
      acceptanceChecklist: [],
      acceptanceChecklistRevision: 1,
      artifacts: [artifact],
      activity: [],
      associations: [],
      dispatches: [],
      stages: [stage],
      archivedStages: [],
      runs: [run],
      comments: [
        makeComment({
          body: "查看产物",
          refs: [{ kind: "artifact", id: artifact.id, label: artifact.label }],
        }),
      ],
      commentStageIds: [stage.id],
      attachments: [],
      links: [],
      currentWorkspace: null,
      costSummary: null,
      stageStopReason: null,
    };

    vi.spyOn(api, "request").mockResolvedValue(payload as never);
    const inboxBridge: InboxDetailBridge = {
      wide: true,
      item: null,
      handled: false,
      departed: false,
      index: 0,
      total: 1,
      canPrevious: false,
      canNext: false,
      decisionsLocked: false,
      onPrevious: () => undefined,
      onNext: () => undefined,
      onExpand: () => undefined,
      onInboxAction: () => undefined,
      readCache: () => payload,
      writeCache: () => undefined,
      onFresh: () => undefined,
      onBindLeaveGuard: () => undefined,
      resetScroll: () => undefined,
    };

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
            inbox={inboxBridge}
            onChanged={() => undefined}
            onClose={() => undefined}
            onOpenTask={() => undefined}
          />
        </LanguageProvider>,
      );
    });

    // Stratified dirty guard (INV-DIRTY-SPLIT): composer stays mounted when opening Task Dossier, so clicking an artifact ref opens Files and preserves draft.
    const textarea = host.querySelector<HTMLTextAreaElement>("textarea")!;
    await setInputValue(textarea, "未发送的草稿");
    const artifactBtn = [...host.querySelectorAll("button.comment-ref-item")].find((btn) => btn.textContent?.includes("设计稿"))!;
    await click(artifactBtn);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector('[data-artifact-id="art_edge_1"]')).not.toBeNull();
    expect(host.querySelector<HTMLTextAreaElement>(".comment-composer textarea")?.value).toBe("未发送的草稿");

    // Switching to Properties, starting edit, and clicking an artifact ref DOES prompt the leave guard before unmounting Properties.
    await click(host.querySelector<HTMLButtonElement>('[data-dossier-tab="props"]'));
    const editBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.trim() === "编辑属性")!;
    await click(editBtn);
    await click(artifactBtn);
    expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    expect(host.querySelector('[data-artifact-id="art_edge_1"]')).toBeNull();
  });
});
