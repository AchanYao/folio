// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AcceptanceChecklistItemDto,
  ArtifactDto,
  AttachmentDto,
  CommentDto,
} from "../shared/dto/collaboration.js";
import type { StageRunDto, TaskStageDto } from "../shared/dto/workflow.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { SHEET_LENS_STORAGE_KEY } from "../client/src/lib/sheet-lens.js";
import { TaskDetail, type InboxDetailBridge } from "../client/src/views/detail.js";
import { ActivityPanel } from "../client/src/views/detail/activity.js";
import { AttachmentLightbox, type LightboxOpenRequest } from "../client/src/views/detail/attachment-lightbox.js";
import type { DetailPayload } from "../client/src/views/detail/types.js";

const taskId = "tsk_media_ui";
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

function stubImageFetch() {
  let blobSeq = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:mock-${++blobSeq}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
}

function makeAttachment(overrides: Partial<AttachmentDto> = {}): AttachmentDto {
  return {
    id: "att_img_1",
    taskId,
    stageRunId: "run_1",
    filename: "review-screen.png",
    mimeType: "image/png",
    sizeBytes: 2048,
    sha256: "abc123",
    storageBackend: "local",
    uploadedByType: "human",
    uploadedByName: "Owner",
    createdAt: "2026-06-01T10:00:00.000Z",
    ...overrides,
  };
}

function makeArtifact(overrides: Partial<ArtifactDto> = {}): ArtifactDto {
  return {
    id: "art_1",
    taskId,
    label: "设计规格",
    href: "https://example.com/spec",
    createdBy: "Owner",
    createdAt: "2026-06-01T10:00:00.000Z",
    ...overrides,
  };
}

function makeStage(overrides: Partial<TaskStageDto> = {}): TaskStageDto {
  return {
    id: "stg_1",
    taskId,
    sourceStageId: null,
    position: 0,
    name: "实现",
    kind: "agent",
    promptTemplate: "实现功能",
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
    id: "cmt_1",
    taskId,
    seq: 1,
    ref: "#C1",
    stageRunId: "run_1",
    actorType: "human",
    actorName: "Owner",
    body: "核对截图",
    createdAt: "2026-06-01T10:05:00.000Z",
    kind: "note",
    status: null,
    scope: "task",
    scopeStageId: null,
    summary: "核对截图",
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

describe("comment composer media upload, retry reuse, and card rendering", () => {
  it("supports paste/select without orphan uploads on removal, reuses attachmentId on partial failure retry, and links existing media/refs", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    stubImageFetch();

    const existingImg = makeAttachment();
    const existingArt = makeArtifact();
    const acceptanceItems: AcceptanceChecklistItemDto[] = [
      { itemKey: "crit_1", index: 1, text: "支持截图框选", checked: false, checkedBy: null, checkedAt: null, latestEvidenceStatus: null },
    ];
    const stage = makeStage();
    const run = makeRun();

    const uploadCalls: string[] = [];
    let failSecondOnce = true;
    vi.spyOn(api, "upload").mockImplementation(async (_path, form) => {
      const file = form.get("file") as File;
      uploadCalls.push(file.name);
      if (file.name === "second.png" && failSecondOnce) {
        failSecondOnce = false;
        throw new Error("temporary network failure");
      }
      return {
        attachment: makeAttachment({ id: `att_uploaded_${file.name}`, filename: file.name }),
      } as never;
    });

    const postBodies: Array<Record<string, unknown>> = [];
    vi.spyOn(api, "request").mockImplementation(async (_path, init) => {
      if (init?.method === "POST" && typeof init.body === "string") {
        const parsed = JSON.parse(init.body) as Record<string, unknown>;
        postBodies.push(parsed);
        return { comment: makeComment({ id: "cmt_new", seq: 2, ref: "#C2", body: String(parsed.body) }) } as never;
      }
      return {} as never;
    });

    vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(new Blob(["png"], { type: "image/png" }), { status: 200 })));

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root?.render(
        <LanguageProvider>
          <ActivityPanel
            taskId={taskId}
            comments={[]}
            stages={[stage]}
            runs={[run]}
            attachments={[existingImg]}
            artifacts={[existingArt]}
            acceptanceItems={acceptanceItems}
            currentStageId={stage.id}
            commentStageIds={[stage.id]}
            onChanged={() => undefined}
          />
        </LanguageProvider>,
      );
    });

    // Open media tray and select a file, then remove it -> zero upload requests sent.
    const mediaBtn = [...host.querySelectorAll("button")].find((btn) => btn.textContent?.includes("附件/产物"))!;
    await click(mediaBtn);
    const fileInput = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    const tempFile = new File(["tmp"], "temp.png", { type: "image/png" });
    await act(async () => {
      Object.defineProperty(fileInput, "files", { value: [tempFile], configurable: true });
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(host.textContent).toContain("temp.png");
    expect(uploadCalls).toEqual([]);

    const removeTemp = host.querySelector<HTMLButtonElement>('button[aria-label="移除 temp.png"]')!;
    await click(removeTemp);
    expect(host.textContent).not.toContain("temp.png");
    expect(uploadCalls).toEqual([]);

    // Paste two images, select existing attachment & artifact, select a criterion ref.
    const textarea = host.querySelector<HTMLTextAreaElement>("textarea")!;
    const file1 = new File(["img1"], "first.png", { type: "image/png" });
    const file2 = new File(["img2"], "second.png", { type: "image/png" });
    await act(async () => {
      const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(pasteEvent, "clipboardData", {
        value: { files: [file1, file2], items: [] },
      });
      textarea.dispatchEvent(pasteEvent);
    });
    expect(host.textContent).toContain("first.png");
    expect(host.textContent).toContain("second.png");

    // Check existing attachment & artifact in media tray.
    const existingCheckboxes = [...host.querySelectorAll<HTMLInputElement>('.comment-composer-tray[data-tray="media"] input[type="checkbox"]')];
    expect(existingCheckboxes).toHaveLength(2);
    await click(existingCheckboxes[0]);
    await click(existingCheckboxes[1]);

    // Switch to refs tray and check the criterion.
    const refsBtn = [...host.querySelectorAll("button")].find((btn) => btn.textContent?.includes("引用"))!;
    await click(refsBtn);
    const refCheckbox = host.querySelector<HTMLInputElement>('.comment-composer-tray[data-tray="refs"] input[type="checkbox"]')!;
    await click(refCheckbox);

    await setInputValue(textarea, "附上两张新截图与验收引用");

    // First submit: first.png succeeds, second.png fails -> comment NOT posted yet, first.png marked uploaded.
    const submitBtn = host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await click(submitBtn);
    expect(uploadCalls).toEqual(["first.png", "second.png"]);
    expect(postBodies).toHaveLength(0);
    expect(host.querySelector('[data-uploaded="true"]')).toBeTruthy();

    // Retry submit: first.png is NOT re-uploaded; only second.png uploads, then comment posts with all IDs & refs.
    await click(submitBtn);
    expect(uploadCalls).toEqual(["first.png", "second.png", "second.png"]);
    expect(postBodies).toHaveLength(1);
    expect(postBodies[0]).toMatchObject({
      body: "附上两张新截图与验收引用",
      attachmentIds: [existingImg.id, "att_uploaded_first.png", "att_uploaded_second.png"],
      artifactIds: [existingArt.id],
      refs: [{ kind: "criterion", id: "crit_1" }],
    });
  });

  it("folds media and annotation counts into disclosure meta for settled comments while keeping open comments visible", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    stubImageFetch();
    vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(new Blob(["png"], { type: "image/png" }), { status: 200 })));

    const img = makeAttachment();
    const openComment = makeComment({
      id: "cmt_open",
      seq: 1,
      ref: "#C1",
      kind: "change_request",
      status: "open",
      body: "长评论内容 ".repeat(60),
      summary: "待修改摘要",
      attachmentIds: [img.id],
      imageAnnotations: [{ id: "1", attachmentId: img.id, x: 0.1, y: 0.2, width: 0.3, height: 0.25, note: "对齐偏移" }],
    });
    const settledComment = makeComment({
      id: "cmt_done",
      seq: 2,
      ref: "#C2",
      kind: "change_request",
      status: "addressed",
      body: "已解决评论",
      summary: "已核销摘要",
      attachmentIds: [img.id],
      imageAnnotations: [{ id: "1", attachmentId: img.id, x: 0.2, y: 0.2, width: 0.2, height: 0.2, note: "已修正" }],
    });

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(
        <LanguageProvider>
          <ActivityPanel
            taskId={taskId}
            comments={[openComment, settledComment]}
            attachments={[img]}
            onChanged={() => undefined}
          />
        </LanguageProvider>,
      );
    });

    const openArticle = host.querySelector('[data-comment-id="cmt_open"]')!;
    expect(openArticle.querySelector(".comment-media")).toBeTruthy();
    expect(openArticle.querySelector(".comment-annotations")).toBeTruthy();

    const settledArticle = host.querySelector('[data-comment-id="cmt_done"]')!;
    expect(settledArticle.querySelector(".comment-media")).toBeNull();
    expect(settledArticle.querySelector(".comment-collapse-meta")?.textContent).toContain("1 个附件");
    expect(settledArticle.querySelector(".comment-collapse-meta")?.textContent).toContain("1 处标注");
  });
});

describe("AttachmentLightbox multi-region drag annotation and status sync", () => {
  it("supports reverse-direction dragging, auto-synthesized body with @stage, null parentCommentId from FilesPanel, and jump-back", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    stubImageFetch();
    vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(new Blob(["png"], { type: "image/png" }), { status: 200 })));

    const img = makeAttachment();
    const stage = makeStage({ id: "stg_1", name: "开发", position: 0, status: "active" });
    const run = makeRun({ id: "run_1", taskStageId: "stg_1" });
    const existingOpen = makeComment({
      id: "cmt_prev",
      seq: 1,
      ref: "#C1",
      kind: "change_request",
      status: "open",
      imageAnnotations: [{ id: "1", attachmentId: img.id, x: 0.1, y: 0.1, width: 0.2, height: 0.2, note: "旧标注" }],
    });
    const existingResolved = makeComment({
      id: "cmt_resolved",
      seq: 2,
      ref: "#C2",
      kind: "question",
      status: "addressed",
      imageAnnotations: [{ id: "1", attachmentId: img.id, x: 0.5, y: 0.1, width: 0.2, height: 0.2, note: "已解决标注" }],
    });

    const postBodies: Array<Record<string, unknown>> = [];
    vi.spyOn(api, "request").mockImplementation(async (_path, init) => {
      if (init?.method === "POST" && typeof init.body === "string") {
        const parsed = JSON.parse(init.body) as Record<string, unknown>;
        postBodies.push(parsed);
        return { comment: makeComment({ id: "cmt_annotated", seq: 3, ref: "#C3", body: String(parsed.body) }) } as never;
      }
      return {} as never;
    });

    const jumped: string[] = [];
    const created: CommentDto[] = [];
    const request: LightboxOpenRequest = { attachmentId: img.id, sourceCommentId: null };

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(
        <LanguageProvider>
          <AttachmentLightbox
            request={request}
            taskId={taskId}
            attachment={img}
            comments={[existingOpen, existingResolved]}
            stages={[stage]}
            runs={[run]}
            currentStageId={stage.id}
            commentStageIds={[stage.id]}
            readOnly={false}
            onClose={() => undefined}
            onJumpToComment={(id) => jumped.push(id)}
            onCreated={(comment) => created.push(comment)}
          />
        </LanguageProvider>,
      );
    });

    // Wait for authenticated image fetch effect.
    await act(async () => { await Promise.resolve(); });

    // Existing saved boxes show warning (open) and success (addressed).
    const openBox = document.querySelector<HTMLElement>('[data-annotation-key="cmt_prev:1"]')!;
    const resolvedBox = document.querySelector<HTMLElement>('[data-annotation-key="cmt_resolved:1"]')!;
    expect(openBox.dataset.tone).toBe("warning");
    expect(resolvedBox.dataset.tone).toBe("success");

    // Sidebar starts collapsed; expand it to verify jump-back button works.
    expect(document.querySelector(".lightbox-sidebar")).toBeNull();
    await click(document.querySelector<HTMLButtonElement>(".lightbox-sidebar-toggle"));
    const jumpBtn = [...document.querySelectorAll("button")].find((btn) => btn.textContent?.includes("跳回原评论 #C1"))!;
    await click(jumpBtn);
    expect(jumped).toEqual(["cmt_prev"]);

    // Switch from default Browse mode to Annotate mode before dragging a box.
    const annotateBtn = document.querySelector<HTMLButtonElement>('.lightbox-toolbar .seg button[data-mode="annotate"]')!;
    await click(annotateBtn);

    // Drag a box in reverse direction (bottom-right to top-left) on the overlay.
    const overlay = document.querySelector<HTMLDivElement>(".lightbox-overlay")!;
    vi.spyOn(overlay, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, width: 200, height: 100, right: 200, bottom: 100, x: 0, y: 0, toJSON: () => ({}),
    });

    // Tiny accidental click (< 1.5%) is ignored.
    await act(async () => {
      overlay.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1, pointerType: "mouse", clientX: 50, clientY: 50 }));
      overlay.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 1, pointerType: "mouse", clientX: 51, clientY: 51 }));
    });
    expect(document.querySelectorAll('[data-annotation-box="draft"]')).toHaveLength(0);

    // Real reverse drag: (140, 80) -> (40, 20) => x=0.2, y=0.2, width=0.5, height=0.6
    await act(async () => {
      overlay.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 2, pointerType: "mouse", clientX: 140, clientY: 80 }));
      overlay.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, button: 0, pointerId: 2, pointerType: "mouse", clientX: 40, clientY: 20 }));
      overlay.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 2, pointerType: "mouse", clientX: 40, clientY: 20 }));
    });
    expect(document.querySelectorAll('[data-annotation-box="draft"]')).toHaveLength(1);

    // Fill region note, leave overall note untouched (keeps prefilled @stage mention), and submit.
    const noteInput = document.querySelector<HTMLInputElement>('.lightbox-draft-item input[type="text"]')!;
    await setInputValue(noteInput, "按钮对齐偏右");

    const submitBtn = [...document.querySelectorAll("button")].find((btn) => btn.textContent?.includes("提交标注跟进"))!;
    await click(submitBtn);

    expect(postBodies).toHaveLength(1);
    expect(postBodies[0]).not.toHaveProperty("parentCommentId");
    expect(postBodies[0]).toMatchObject({
      kind: "change_request",
      notifyStageIds: ["stg_1"],
      imageAnnotations: [{
        attachmentId: img.id,
        x: 0.2,
        y: 0.2,
        width: 0.5,
        height: 0.6,
        note: "按钮对齐偏右",
      }],
    });
    expect(String(postBodies[0]!.body)).toContain("@#1 开发");
    expect(String(postBodies[0]!.body)).toContain("按钮对齐偏右");
    expect(created).toHaveLength(1);
  });

  it("defaults draw mode off on coarse-pointer touch screens until explicitly toggled", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    stubImageFetch();
    vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(new Blob(["png"], { type: "image/png" }), { status: 200 })));
    vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("coarse"),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })));

    const img = makeAttachment();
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
    await act(async () => { await Promise.resolve(); });

    const overlay = document.querySelector<HTMLDivElement>(".lightbox-overlay")!;
    expect(overlay.dataset.drawEnabled).toBe("false");

    const toggleBtn = [...document.querySelectorAll("button")].find((btn) => btn.textContent?.includes("框选标注"))!;
    await click(toggleBtn);
    expect(overlay.dataset.drawEnabled).toBe("true");
  });
});

describe("cross-entity reference navigation in TaskDetail and Inbox embed", () => {
  it("jumps and highlights criterion, active/archived stage_run, artifact, attachment, and degrades gracefully on deleted targets", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    localStorage.setItem(SHEET_LENS_STORAGE_KEY, "hybrid");
    stubImageFetch();
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => undefined);

    const activeStage = makeStage({ id: "stg_1", name: "开发", position: 0, status: "active" });
    const archivedStage = makeStage({ id: "stg_old", name: "旧方案", position: 0, status: "delivered" });
    const runOldAttempt = makeRun({ id: "run_retry_1", taskStageId: "stg_1", attempt: 1, status: "error" });
    const runCurrent = makeRun({ id: "run_current", taskStageId: "stg_1", attempt: 2, status: "running" });
    const runArchived = makeRun({ id: "run_archived", taskStageId: "stg_old", attempt: 1, status: "delivered" });
    const attachment = makeAttachment({ id: "att_live", filename: "final.png" });
    const artifact = makeArtifact({ id: "art_live", label: "上线文档" });

    const payload: DetailPayload = {
      task: {
        id: taskId,
        projectId: "prj_1",
        projectName: "Folio",
        title: "跨实体引用验证",
        description: "测试跨实体跳回",
        status: "in_progress",
        priority: "none",
        ownerType: "human",
        ownerName: "Owner",
        ownerAgentKey: null,
        reviewerName: "Owner",
        nextAction: "",
        acceptanceCriteria: "- 验收项一\n",
        templateId: null,
        workflowState: "running",
        currentStageId: activeStage.id,
        currentRunId: runCurrent.id,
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
      acceptanceChecklist: [
        { itemKey: "crit_live", index: 1, text: "验收项一", checked: false, checkedBy: null, checkedAt: null, latestEvidenceStatus: null },
      ],
      acceptanceChecklistRevision: 1,
      artifacts: [artifact],
      activity: [],
      associations: [],
      dispatches: [],
      stages: [activeStage],
      archivedStages: [archivedStage],
      runs: [runOldAttempt, runCurrent, runArchived],
      comments: [
        makeComment({
          id: "cmt_refs",
          seq: 1,
          ref: "#C1",
          body: "查看四类引用与容错占位",
          refs: [
            { kind: "criterion", id: "crit_live", label: "#1 验收项一" },
            { kind: "criterion", id: "crit_gone", label: "#9 已删验收项" },
            { kind: "stage_run", id: runCurrent.id, label: "开发 #2" },
            { kind: "stage_run", id: runOldAttempt.id, label: "开发 #1" },
            { kind: "stage_run", id: runArchived.id, label: "旧方案 #1" },
            { kind: "artifact", id: artifact.id, label: artifact.label },
            { kind: "attachment", id: attachment.id, label: attachment.filename },
            { kind: "attachment", id: "att_deleted", label: "removed.png" },
          ],
        }),
      ],
      commentStageIds: [activeStage.id],
      attachments: [attachment],
      links: [],
      currentWorkspace: null,
      costSummary: null,
      stageStopReason: null,
    };

    vi.spyOn(api, "request").mockResolvedValue(payload as never);
    vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(new Blob(["png"], { type: "image/png" }), { status: 200 })));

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

    // Missing/changed refs render as non-clickable soft placeholders.
    const missingRefs = host.querySelectorAll('.comment-ref-missing[data-missing="true"]');
    expect(missingRefs).toHaveLength(2);
    expect(host.textContent).toContain("已变更");
    expect(host.textContent).toContain("已删除");

    // 1. Criterion jump -> highlights [data-criterion-key="crit_live"]
    const criterionBtn = [...host.querySelectorAll("button.comment-ref-item")].find((btn) => btn.textContent?.includes("#1 验收项一"))!;
    await click(criterionBtn);
    expect(host.querySelector('[data-criterion-key="crit_live"]')?.getAttribute("data-highlight")).toBe("true");

    // 2. Featured current stage_run jump -> highlights .run-result[data-stage-run-id="run_current"]
    const featuredRunBtn = [...host.querySelectorAll("button.comment-ref-item")].find((btn) => btn.textContent?.includes("开发 #2"))!;
    await click(featuredRunBtn);
    const featuredEl = host.querySelector<HTMLElement>('.run-result[data-stage-run-id="run_current"]')!;
    expect(featuredEl.getAttribute("data-highlight")).toBe("true");

    // 3. Non-featured history retry stage_run jump -> expands history Disclosure and highlights [data-stage-run-id="run_retry_1"]
    const retryRunBtn = [...host.querySelectorAll("button.comment-ref-item")].find((btn) => btn.textContent?.includes("开发 #1"))!;
    await click(retryRunBtn);
    const retryEl = host.querySelector<HTMLDetailsElement>('[data-stage-run-id="run_retry_1"]')!;
    expect(retryEl.open).toBe(true);
    expect(retryEl.getAttribute("data-highlight")).toBe("true");

    // 3. Archived stage_run jump -> expands archived stage + run Disclosure and highlights [data-stage-run-id="run_archived"]
    const archivedRunBtn = [...host.querySelectorAll("button.comment-ref-item")].find((btn) => btn.textContent?.includes("旧方案 #1"))!;
    await click(archivedRunBtn);
    const archivedEl = host.querySelector<HTMLDetailsElement>('[data-stage-run-id="run_archived"]')!;
    expect(archivedEl.open).toBe(true);
    expect(archivedEl.getAttribute("data-highlight")).toBe("true");

    // 4. Artifact jump -> opens dossier Files tab and highlights [data-artifact-id="art_live"]
    const artifactBtn = [...host.querySelectorAll("button.comment-ref-item")].find((btn) => btn.textContent?.includes("上线文档"))!;
    await click(artifactBtn);
    expect(host.querySelector('[data-artifact-id="art_live"]')?.getAttribute("data-highlight")).toBe("true");

    // Click attachment ref directly (timeline stays mounted alongside dossier) -> highlights [data-attachment-id="att_live"]
    const attachmentBtn = [...host.querySelectorAll("button.comment-ref-item")].find((btn) => btn.textContent?.includes("final.png"))!;
    await click(attachmentBtn);
    expect(host.querySelector('[data-attachment-id="att_live"]')?.getAttribute("data-highlight")).toBe("true");
  });
});
