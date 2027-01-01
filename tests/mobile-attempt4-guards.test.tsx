// @vitest-environment happy-dom
import { StrictMode, act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionDto } from "@shared/dto/connection";
import type { ProjectDto, TaskDto } from "@shared/dto/task";
import { TOUCH_LONG_PRESS_MS } from "../client/src/features/board/touch-autoscroll.js";
import type { BoardArchiveResult } from "../client/src/features/board/use-free-session-archive.js";
import { Feedback } from "../client/src/components/ui/feedback.js";
import { LanguageProvider, LanguageSelect, LANGUAGE_STORAGE_KEY } from "../client/src/lib/language.js";
import { Board } from "../client/src/views/board.js";
import { TaskDetail, type TaskDetailSnapshot } from "../client/src/views/detail.js";

let view: Root | null = null;
const originalInnerWidth = window.innerWidth;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function setViewportWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  window.dispatchEvent(new Event("resize"));
}

async function mount(node: ReturnType<typeof createElement>, language = "zh-CN") {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  const host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  await act(async () => {
    view?.render(createElement(LanguageProvider, null, createElement(Feedback), node));
  });
  return host;
}

async function rerender(node: ReturnType<typeof createElement>) {
  await act(async () => {
    view?.render(createElement(LanguageProvider, null, createElement(Feedback), node));
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  setViewportWidth(375);
});

afterEach(async () => {
  await act(async () => view?.unmount());
  view = null;
  document.body.replaceChildren();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setViewportWidth(originalInnerWidth);
});

const projects: ProjectDto[] = [
  {
    id: "prj_1",
    name: "Folio",
    isDefault: false,
    archivedAt: null,
    summary: "",
    defaultTemplateId: null,
    defaultConnectionId: null,
    defaultCwd: null,
    defaultExecutionMode: "template",
    defaultExecutionPrompt: null,
    defaultModelCandidates: [],
    defaultPromptTemplate: null,
    maxConcurrency: 2,
    worktreeBase: null,
    paseoProjectId: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  } as unknown as ProjectDto,
];

function makeTask(id: string, title = "Task " + id): TaskDto {
  return {
    id,
    projectId: "prj_1",
    projectName: "Folio",
    title,
    description: "",
    acceptanceCriteria: "1. Check mobile layout",
    priority: "high",
    taskTypeId: null,
    taskType: null,
    status: "awaiting_review",
    workflowState: "waiting_human",
    currentStageId: null,
    currentRunId: null,
    templateId: null,
    reuseStageAgent: false,
    maxRejects: 3,
    autoRejectCount: 0,
    nextAction: "",
    externalRef: null,
    externalUrl: null,
    externalSourceId: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  } as unknown as TaskDto;
}

function makeUnstagedAcceptDetail(id: string, title = "Task " + id): TaskDetailSnapshot {
  return {
    task: makeTask(id, title),
    stages: [],
    archivedStages: [],
    runs: [],
    comments: [],
    commentStageIds: [],
    links: [],
    parents: [],
    childProgress: null,
    attachments: [],
    artifacts: [],
    associations: [],
    dispatches: [],
    activity: [],
    briefs: [],
    activeBrief: null,
    costSummary: null,
    evidencePack: null,
    acceptanceChecklist: [{
      itemKey: "chk_1",
      index: 1,
      text: "Check mobile layout",
      checked: false,
      checkedBy: null,
      checkedAt: null,
      latestEvidenceStatus: null,
    }],
    acceptanceChecklistRevision: 1,
    acceptanceAction: {
      kind: "accept_task",
      expectedRunId: null,
    },
    closePreview: { dependents: [], ownedWorkspaces: [] },
    setupProposal: null,
    stageWait: null,
  } as unknown as TaskDetailSnapshot;
}

function makeConnection(agentOverrides: Record<string, unknown> = {}, connectionOverrides: Record<string, unknown> = {}): ConnectionDto {
  return {
    id: "con_1",
    name: "Studio Mac",
    url: "http://127.0.0.1:19999",
    transport: "direct",
    freshness: "live",
    agents: [{
      id: "free_1",
      title: "Review mobile filters",
      cwd: "/tmp/fixture",
      provider: "codex",
      model: "test",
      status: "idle",
      execution: "idle",
      archivedAt: null,
      updatedAt: "2026-01-01T00:00:00Z",
      paseoUrl: null,
      labels: {},
      activeStageBinding: null,
      activeTurn: null,
      pendingPermissions: [],
      ...agentOverrides,
    }],
    ...connectionOverrides,
  } as unknown as ConnectionDto;
}

function boardProps(overrides: Record<string, unknown> = {}) {
  return {
    tasks: [makeTask("t1")],
    projects,
    connections: [makeConnection()],
    showFreeSessions: true,
    projectId: "",
    status: "",
    onlyWaiting: false,
    onlyFinished: false,
    inboxCount: 0,
    query: "",
    mode: "board" as const,
    activeId: null,
    phase: "ready" as const,
    error: null,
    onProject: vi.fn(),
    onStatus: vi.fn(),
    onOnlyWaiting: vi.fn(),
    onOnlyFinished: vi.fn(),
    onOpenInbox: vi.fn(),
    onMode: vi.fn(),
    onFinishedHistory: vi.fn(),
    onOpen: vi.fn(),
    onClearQuery: vi.fn(),
    onClearFilters: vi.fn(),
    onRetry: vi.fn(),
    onArchiveFreeSession: vi.fn(async (): Promise<BoardArchiveResult> => ({ ok: true, alreadyArchived: false })),
    ...overrides,
  };
}

function makeReviewQueue(overrides: Record<string, unknown> = {}) {
  return {
    index: 1,
    total: 2,
    canPrevious: false,
    canNext: true,
    autoNext: false,
    handled: false,
    departed: false,
    decisionsLocked: false,
    title: "Task Alpha",
    onPrevious: vi.fn(),
    onNext: vi.fn(),
    onAutoNextChange: vi.fn(),
    onReviewAction: vi.fn(),
    readCache: vi.fn(() => null),
    writeCache: vi.fn(),
    onFresh: vi.fn(),
    onBindLeaveGuard: vi.fn(),
    resetScroll: vi.fn(),
    ...overrides,
  };
}

describe("touch free-session archive dual gate, cancel on exit, and confirmation dialog", () => {
  it("anchors movement threshold to activation coordinates so 6px pre-drift + 1px jitter stay inert", async () => {
    vi.useFakeTimers();
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const onArchiveFreeSession = vi.fn(async (): Promise<BoardArchiveResult> => ({ ok: true, alreadyArchived: false }));
    const host = await mount(createElement(Board, boardProps({ onArchiveFreeSession })));
    const card = host.querySelector<HTMLElement>(".free-session-card")!;
    const finishedCol = host.querySelector<HTMLElement>('.column[data-status="finished"]')!;
    const origHit = document.elementFromPoint;
    document.elementFromPoint = () => finishedCol;
    try {
      await act(async () => {
        card.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, pointerType: "touch", clientX: 100, clientY: 600 }));
        window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, pointerType: "touch", clientX: 106, clientY: 600 }));
        await vi.advanceTimersByTimeAsync(TOUCH_LONG_PRESS_MS + 20);
        window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, pointerType: "touch", clientX: 107, clientY: 600 }));
        for (let i = 0; i < 3 && rafQueue.length > 0; i++) rafQueue.shift()!(16);
      });
      expect(card.getAttribute("data-dragging")).toBe("true");
      expect(finishedCol.getAttribute("data-drop-target")).toBeNull();
      expect(finishedCol.getAttribute("data-drop-active")).toBeNull();
      expect(finishedCol.querySelector(".drop-hint")).toBeNull();

      await act(async () => {
        window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1, pointerType: "touch", clientX: 107, clientY: 600 }));
      });
      expect(document.querySelector(".dialog-content")).toBeNull();
      expect(onArchiveFreeSession).toHaveBeenCalledTimes(0);

      await act(async () => {
        card.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 2, pointerType: "touch", clientX: 100, clientY: 600 }));
        window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 2, pointerType: "touch", clientX: 106, clientY: 600 }));
        await vi.advanceTimersByTimeAsync(TOUCH_LONG_PRESS_MS + 20);
        window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 2, pointerType: "touch", clientX: 111, clientY: 600 }));
      });
      expect(finishedCol.getAttribute("data-drop-target")).toBe("true");
      expect(finishedCol.getAttribute("data-drop-active")).toBe("true");
      expect(finishedCol.querySelector(".drop-hint")?.textContent).toBe("松手后核对会话，确认后在 Paseo 归档");

      await act(async () => {
        window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 2, pointerType: "touch", clientX: 111, clientY: 600 }));
      });
      expect(onArchiveFreeSession).toHaveBeenCalledTimes(0);
      const dialog = document.querySelector<HTMLElement>(".dialog-content");
      expect(dialog).not.toBeNull();
      expect(dialog?.textContent).toContain("确认归档游离会话");
      expect(dialog?.textContent).toContain("Review mobile filters");
      expect(dialog?.textContent).toContain("Studio Mac");
      expect(document.activeElement?.textContent).toBe("取消");

      const clickEv = new MouseEvent("click", { bubbles: true, cancelable: true });
      card.dispatchEvent(clickEv);
      expect(clickEv.defaultPrevented).toBe(true);
    } finally {
      document.elementFromPoint = origHit;
    }
  });

  it("cancels an active gesture over Finished when switching to list mode, hiding free sessions, or losing live availability", async () => {
    vi.useFakeTimers();
    const onArchiveFreeSession = vi.fn(async (): Promise<BoardArchiveResult> => ({ ok: true, alreadyArchived: false }));
    const host = await mount(createElement(Board, boardProps({ onArchiveFreeSession })));
    const origHit = document.elementFromPoint;
    document.elementFromPoint = () => host.querySelector<HTMLElement>('.column[data-status="finished"]');
    try {
      const startActiveOverFinished = async (pointerId: number) => {
        const card = host.querySelector<HTMLElement>(".free-session-card")!;
        await act(async () => {
          card.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId, pointerType: "touch", clientX: 100, clientY: 600 }));
          await vi.advanceTimersByTimeAsync(TOUCH_LONG_PRESS_MS + 20);
          window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId, pointerType: "touch", clientX: 100, clientY: 620 }));
        });
        expect(host.querySelector('.column[data-status="finished"][data-drop-active="true"]')).not.toBeNull();
      };

      // Case 1: Switch to list mode while actively dragging over Finished -> release produces 0 dialog, 0 POST.
      await startActiveOverFinished(11);
      await rerender(createElement(Board, boardProps({ mode: "list", onArchiveFreeSession })));
      await act(async () => {
        window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 11, pointerType: "touch", clientX: 100, clientY: 620 }));
      });
      expect(document.querySelector(".dialog-content")).toBeNull();
      expect(onArchiveFreeSession).toHaveBeenCalledTimes(0);

      // Restore board mode: still 0 dialog.
      await rerender(createElement(Board, boardProps({ mode: "board", onArchiveFreeSession })));
      expect(document.querySelector(".dialog-content")).toBeNull();

      // Case 2: Hide free sessions mid-drag -> release produces 0 dialog, 0 POST.
      await startActiveOverFinished(12);
      await rerender(createElement(Board, boardProps({ showFreeSessions: false, onArchiveFreeSession })));
      await act(async () => {
        window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 12, pointerType: "touch", clientX: 100, clientY: 620 }));
      });
      expect(document.querySelector(".dialog-content")).toBeNull();
      expect(onArchiveFreeSession).toHaveBeenCalledTimes(0);

      // Case 3: Target session becomes running mid-drag -> gesture canceled, release produces 0 dialog, 0 POST.
      await rerender(createElement(Board, boardProps({ showFreeSessions: true, onArchiveFreeSession })));
      await startActiveOverFinished(13);
      await rerender(createElement(Board, boardProps({
        connections: [makeConnection({ status: "running", execution: "running" })],
        onArchiveFreeSession,
      })));
      await act(async () => {
        window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 13, pointerType: "touch", clientX: 100, clientY: 620 }));
      });
      expect(document.querySelector(".dialog-content")).toBeNull();
      expect(onArchiveFreeSession).toHaveBeenCalledTimes(0);

      // Case 4: Real release coordinate check — move off Finished right before pointerup -> 0 dialog, 0 POST.
      await rerender(createElement(Board, boardProps({ onArchiveFreeSession })));
      await startActiveOverFinished(14);
      document.elementFromPoint = () => host.querySelector<HTMLElement>('.column[data-status="backlog"]');
      await act(async () => {
        window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 14, pointerType: "touch", clientX: 10, clientY: 10 }));
      });
      expect(document.querySelector(".dialog-content")).toBeNull();
      expect(onArchiveFreeSession).toHaveBeenCalledTimes(0);
    } finally {
      document.elementFromPoint = origHit;
    }
  });

  it("shows English touch drop hint and keeps snapshot visible with disabled confirm across live invalidations", async () => {
    vi.useFakeTimers();
    const onArchiveFreeSession = vi.fn(async (): Promise<BoardArchiveResult> => ({ ok: true, alreadyArchived: false }));
    const host = await mount(createElement(Board, boardProps({ onArchiveFreeSession })), "en");
    const card = host.querySelector<HTMLElement>(".free-session-card")!;
    const finishedCol = host.querySelector<HTMLElement>('.column[data-status="finished"]')!;
    const origHit = document.elementFromPoint;
    document.elementFromPoint = () => finishedCol;
    try {
      await act(async () => {
        card.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 10, pointerType: "touch", clientX: 100, clientY: 600 }));
        await vi.advanceTimersByTimeAsync(TOUCH_LONG_PRESS_MS + 20);
        window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 10, pointerType: "touch", clientX: 100, clientY: 612 }));
      });
      expect(finishedCol.querySelector(".drop-hint")?.textContent).toBe("Release to review before archiving");
      await act(async () => {
        window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 10, pointerType: "touch", clientX: 100, clientY: 612 }));
      });

      const cases: Array<{ name: string; connections: ConnectionDto[]; expectAlert: RegExp }> = [
        { name: "offline", connections: [makeConnection({}, { freshness: "stale" })], expectAlert: /offline/i },
        { name: "running", connections: [makeConnection({ status: "running", execution: "running" })], expectAlert: /running again/i },
        { name: "removed", connections: [{ ...makeConnection(), agents: [] }], expectAlert: /removed or bound/i },
        { name: "bound", connections: [makeConnection({ labels: { "folio.task_id": "tsk_99" } })], expectAlert: /removed or bound/i },
        { name: "permission", connections: [makeConnection({ execution: "permission", pendingPermissions: [{ id: "p1" }] })], expectAlert: /permission/i },
        { name: "error", connections: [makeConnection({ status: "error", execution: "error" })], expectAlert: /error/i },
        { name: "unknown", connections: [makeConnection({ status: "idle", execution: "idle", activeTurn: { id: "turn_1" } })], expectAlert: /isn’t available|not available|unavailable/i },
      ];

      for (const item of cases) {
        await rerender(createElement(Board, boardProps({ connections: item.connections, onArchiveFreeSession })));
        const dialog = document.querySelector<HTMLElement>(".dialog-content")!;
        expect(dialog, item.name).not.toBeNull();
        expect(dialog.textContent, item.name).toContain("Review mobile filters");
        expect(dialog.textContent, item.name).toContain("Studio Mac");
        const alert = dialog.querySelector('[role="alert"]');
        expect(alert?.textContent ?? "", item.name).toMatch(item.expectAlert);
        if (item.name === "unknown") {
          expect(alert?.textContent ?? "", item.name).not.toMatch(/offline|disconnect/i);
        }
        const confirmBtn = [...dialog.querySelectorAll("button")].find((b) => b.textContent?.includes("Confirm archive"))!;
        expect(confirmBtn.disabled, item.name).toBe(true);
        await act(async () => confirmBtn.click());
        expect(onArchiveFreeSession, item.name).toHaveBeenCalledTimes(0);
      }
    } finally {
      document.elementFromPoint = origHit;
    }
  });

  it("cancels without archiving on Cancel, Escape, overlay click, mode switch, and sends exactly one call on double-confirm", async () => {
    vi.useFakeTimers();
    const pendingArchive = deferred<BoardArchiveResult>();
    const onArchiveFreeSession = vi.fn(() => pendingArchive.promise);
    const host = await mount(createElement(Board, boardProps({ onArchiveFreeSession })));
    const origHit = document.elementFromPoint;
    document.elementFromPoint = () => host.querySelector<HTMLElement>('.column[data-status="finished"]')!;

    const openConfirm = async (pointerId: number) => {
      const card = host.querySelector<HTMLElement>(".free-session-card")!;
      await act(async () => {
        card.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId, pointerType: "touch", clientX: 100, clientY: 600 }));
        await vi.advanceTimersByTimeAsync(TOUCH_LONG_PRESS_MS + 20);
        window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId, pointerType: "touch", clientX: 100, clientY: 615 }));
        window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId, pointerType: "touch", clientX: 100, clientY: 615 }));
      });
      expect(document.querySelector(".dialog-content")).not.toBeNull();
    };

    try {
      await openConfirm(1);
      await act(async () => {
        [...document.querySelectorAll<HTMLButtonElement>(".dialog-content button")].find((b) => b.textContent === "取消")!.click();
      });
      expect(document.querySelector(".dialog-content")).toBeNull();

      await openConfirm(2);
      await act(async () => {
        document.querySelector(".dialog-content")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      });
      expect(document.querySelector(".dialog-content")).toBeNull();

      await openConfirm(3);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
        const overlay = document.querySelector<HTMLElement>(".dialog-overlay")!;
        overlay.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerId: 99, pointerType: "mouse" }));
        overlay.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0, pointerId: 99, pointerType: "mouse" }));
        overlay.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
      expect(document.querySelector(".dialog-content")).toBeNull();

      await openConfirm(4);
      await rerender(createElement(Board, boardProps({ mode: "list", onArchiveFreeSession })));
      expect(document.querySelector(".dialog-content")).toBeNull();
      await rerender(createElement(Board, boardProps({ mode: "board", onArchiveFreeSession })));
      expect(document.querySelector(".dialog-content")).toBeNull();
      expect(onArchiveFreeSession).toHaveBeenCalledTimes(0);

      await openConfirm(5);
      const confirmBtn = [...document.querySelectorAll<HTMLButtonElement>(".dialog-content button")].find((b) => b.textContent === "确认归档")!;
      await act(async () => {
        confirmBtn.click();
        confirmBtn.click();
      });
      expect(document.querySelector(".dialog-content")).toBeNull();
      expect(onArchiveFreeSession).toHaveBeenCalledTimes(1);
      expect(onArchiveFreeSession).toHaveBeenCalledWith("con_1", "free_1", "Review mobile filters");
      await act(async () => {
        pendingArchive.resolve({ ok: true, alreadyArchived: false });
      });
      expect(host.querySelector(".board-start-note")?.textContent).toContain("已在 Paseo 归档游离会话「Review mobile filters」");
    } finally {
      document.elementFromPoint = origHit;
    }
  });
});

describe("visit-scoped async detail isolation, operation locks, and ShareLinks identity guard", () => {
  it("really fires task A acceptance PUT, isolates delayed 200 on task B, and targets share links at task B", async () => {
    const putA = deferred<Response>();
    let putACount = 0;
    const requestedShares: string[] = [];
    const detailFetches: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/acceptance-checks/chk_1") && init?.method === "PUT") {
        if (url.includes("/t_a/")) {
          putACount += 1;
          return putA.promise;
        }
        return Response.json({ ok: true });
      }
      if (url.endsWith("/shares")) {
        requestedShares.push(url);
        return Response.json({ shares: [] });
      }
      detailFetches.push(url);
      const match = url.match(/\/api\/tasks\/([^/?]+)/);
      const id = match?.[1] ?? "t_a";
      return Response.json(makeUnstagedAcceptDetail(id, id === "t_a" ? "Task Alpha" : "Task Beta"));
    }));

    const reviewQueue = makeReviewQueue();
    const host = await mount(createElement(TaskDetail, {
      taskId: "t_a",
      projects,
      connections: [],
      revision: 0,
      authRequired: true,
      onChanged: vi.fn(),
      onClose: vi.fn(),
      onOpenTask: vi.fn(),
      reviewQueue,
    }));

    await vi.waitFor(() => expect(host.querySelector("[data-task-id='t_a'] h2")?.textContent).toBe("Task Alpha"));
    await act(async () => host.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')!.click());
    const checklistBox = host.querySelector<HTMLInputElement>(".acceptance-check-row input[type='checkbox']")!;
    expect(checklistBox).not.toBeNull();
    await act(async () => { checklistBox.click(); });
    expect(putACount).toBe(1);

    await rerender(createElement(TaskDetail, {
      taskId: "t_b",
      projects,
      connections: [],
      revision: 0,
      authRequired: true,
      onChanged: vi.fn(),
      onClose: vi.fn(),
      onOpenTask: vi.fn(),
      reviewQueue: makeReviewQueue({ index: 2, title: "Task Beta" }),
    }));
    await vi.waitFor(() => expect(host.querySelector("[data-task-id='t_b'] h2")?.textContent).toBe("Task Beta"));
    const detailFetchesBefore = detailFetches.length;

    await act(async () => {
      putA.resolve(Response.json({ ok: true }));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(detailFetches.length).toBe(detailFetchesBefore);
    expect(host.querySelector("h2")?.textContent).toBe("Task Beta");
    expect(host.querySelector("[data-task-id]")?.getAttribute("data-task-id")).toBe("t_b");
    expect(document.querySelector(".feedback")?.textContent).not.toContain("状态刷新失败");

    await act(async () => host.querySelector<HTMLButtonElement>(".sheet-mobile-more-btn")!.click());
    const shareBtn = host.querySelector<HTMLButtonElement>('.sheet-mobile-more-popover [role="menuitem"]')!;
    expect(shareBtn.disabled).toBe(false);
    await act(async () => shareBtn.click());
    await vi.waitFor(() => expect(requestedShares).toEqual(["/api/tasks/t_b/shares"]));
  });

  it("releases workflow lock when task A accept POST settles after switching to B and allows B to submit its own accept POST", async () => {
    const acceptA = deferred<Response>();
    const postedAccepts: string[] = [];
    const onChanged = vi.fn();
    const onReviewAction = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/accept") && init?.method === "POST") {
        postedAccepts.push(url);
        if (url.includes("/t_a/")) return acceptA.promise;
        return Response.json({ ok: true });
      }
      if (url.endsWith("/shares")) return Response.json({ shares: [] });
      const match = url.match(/\/api\/tasks\/([^/?]+)/);
      const id = match?.[1] ?? "t_a";
      return Response.json(makeUnstagedAcceptDetail(id, id === "t_a" ? "Task Alpha" : "Task Beta"));
    }));

    const reviewQueue = makeReviewQueue({ onReviewAction });
    const host = await mount(createElement(TaskDetail, {
      taskId: "t_a",
      projects,
      connections: [],
      revision: 0,
      authRequired: true,
      onChanged,
      onClose: vi.fn(),
      onOpenTask: vi.fn(),
      reviewQueue,
    }));

    await vi.waitFor(() => expect(host.querySelector("[data-task-id='t_a'] h2")?.textContent).toBe("Task Alpha"));
    const acceptBtnA = [...host.querySelectorAll<HTMLButtonElement>("fieldset.workflow-controls button")]
      .find((b) => b.textContent?.includes("验收通过"))!;
    expect(acceptBtnA).toBeTruthy();
    await act(async () => { acceptBtnA.click(); });
    expect(postedAccepts).toEqual(["/api/tasks/t_a/accept"]);

    // Switch to Task B while Task A's accept POST is still pending.
    await rerender(createElement(TaskDetail, {
      taskId: "t_b",
      projects,
      connections: [],
      revision: 0,
      authRequired: true,
      onChanged,
      onClose: vi.fn(),
      onOpenTask: vi.fn(),
      reviewQueue: makeReviewQueue({ index: 2, title: "Task Beta", onReviewAction }),
    }));
    await vi.waitFor(() => expect(host.querySelector("[data-task-id='t_b'] h2")?.textContent).toBe("Task Beta"));

    // Resolve delayed Task A POST 200 -> Task B's workflow fieldset MUST stay enabled and unpolluted.
    await act(async () => {
      acceptA.resolve(Response.json({ ok: true }));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const fieldsetB = host.querySelector<HTMLFieldSetElement>("fieldset.workflow-controls")!;
    expect(fieldsetB.disabled).toBe(false);
    expect(fieldsetB.getAttribute("aria-busy")).not.toBe("true");
    expect(onChanged).toHaveBeenCalledTimes(0);
    expect(onReviewAction).toHaveBeenCalledTimes(0);
    expect(host.querySelector("[role='alert']")).toBeNull();

    // Task B MUST still be able to submit its own accept POST!
    const acceptBtnB = [...fieldsetB.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("验收通过"))!;
    expect(acceptBtnB).toBeTruthy();
    await act(async () => { acceptBtnB.click(); });
    await vi.waitFor(() => expect(postedAccepts).toEqual(["/api/tasks/t_a/accept", "/api/tasks/t_b/accept"]));
    await vi.waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it("isolates A -> B -> A revisit so the first visit to A cannot mutate or unlock the second visit to A", async () => {
    const acceptFirstA = deferred<Response>();
    const acceptSecondA = deferred<Response>();
    let acceptACalls = 0;
    const onChanged = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/t_a/accept") && init?.method === "POST") {
        acceptACalls += 1;
        return acceptACalls === 1 ? acceptFirstA.promise : acceptSecondA.promise;
      }
      const match = url.match(/\/api\/tasks\/([^/?]+)/);
      const id = match?.[1] ?? "t_a";
      return Response.json(makeUnstagedAcceptDetail(id, id === "t_a" ? "Task Alpha" : "Task Beta"));
    }));

    const reviewQueue = makeReviewQueue();
    const host = await mount(createElement(TaskDetail, {
      taskId: "t_a",
      projects,
      connections: [],
      revision: 0,
      onChanged,
      onClose: vi.fn(),
      onOpenTask: vi.fn(),
      reviewQueue,
    }));

    await vi.waitFor(() => expect(host.querySelector("[data-task-id='t_a'] h2")?.textContent).toBe("Task Alpha"));
    const btn1 = [...host.querySelectorAll<HTMLButtonElement>("fieldset.workflow-controls button")]
      .find((b) => b.textContent?.includes("验收通过"))!;
    await act(async () => { btn1.click(); });
    expect(acceptACalls).toBe(1);

    // Visit B, then revisit A (new visit epoch!).
    await rerender(createElement(TaskDetail, {
      taskId: "t_b", projects, connections: [], revision: 0, onChanged, onClose: vi.fn(), onOpenTask: vi.fn(),
      reviewQueue: makeReviewQueue({ index: 2, title: "Task Beta" }),
    }));
    await vi.waitFor(() => expect(host.querySelector("[data-task-id='t_b']")).not.toBeNull());

    await rerender(createElement(TaskDetail, {
      taskId: "t_a", projects, connections: [], revision: 0, onChanged, onClose: vi.fn(), onOpenTask: vi.fn(), reviewQueue,
    }));
    await vi.waitFor(() => expect(host.querySelector("[data-task-id='t_a']")).not.toBeNull());

    // Second visit to A starts its own accept POST and must stay busy even when the FIRST visit resolves!
    const fieldsetA2 = host.querySelector<HTMLFieldSetElement>("fieldset.workflow-controls")!;
    expect(fieldsetA2.disabled).toBe(false);
    const btn2 = [...fieldsetA2.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("验收通过"))!;
    await act(async () => { btn2.click(); });
    expect(acceptACalls).toBe(2);
    expect(host.querySelector<HTMLFieldSetElement>("fieldset.workflow-controls")!.disabled).toBe(true);

    // Resolve FIRST visit with 409 error -> must NOT show alert, call onChanged, or unlock SECOND visit!
    await act(async () => {
      acceptFirstA.resolve(Response.json({ error: { code: "stale_run", message: "Old visit" } }, { status: 409 }));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host.querySelector<HTMLFieldSetElement>("fieldset.workflow-controls")!.disabled).toBe(true);
    expect(host.querySelector("[role='alert']")).toBeNull();
    expect(onChanged).toHaveBeenCalledTimes(0);

    // Now resolve SECOND visit -> unlocks cleanly and notifies once.
    await act(async () => {
      acceptSecondA.resolve(Response.json({ ok: true }));
    });
    await vi.waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(host.querySelector<HTMLFieldSetElement>("fieldset.workflow-controls")!.disabled).toBe(false));
  });

  it("disables ShareLinks trigger while fetched detail identity does not match taskId", async () => {
    const fetchB = deferred<Response>();
    const requestedShares: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/shares")) {
        requestedShares.push(url);
        return Response.json({ shares: [] });
      }
      if (url.includes("/api/tasks/t_b")) return fetchB.promise;
      return Response.json(makeUnstagedAcceptDetail("t_a", "Task Alpha"));
    }));

    const reviewQueue = makeReviewQueue({
      readCache: vi.fn((id: string) => (id === "t_b" ? makeUnstagedAcceptDetail("t_a", "Task Alpha") : null)),
    });

    const host = await mount(createElement(TaskDetail, {
      taskId: "t_a",
      projects,
      connections: [],
      revision: 0,
      authRequired: true,
      onChanged: vi.fn(),
      onClose: vi.fn(),
      onOpenTask: vi.fn(),
      reviewQueue,
    }));
    await vi.waitFor(() => expect(host.querySelector("[data-task-id='t_a']")).not.toBeNull());
    await act(async () => host.querySelector<HTMLButtonElement>(".sheet-mobile-more-btn")!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('.sheet-mobile-more-popover [role="menuitem"]')!.click());
    await vi.waitFor(() => expect(document.querySelector(".share-form")).not.toBeNull());

    await rerender(createElement(TaskDetail, {
      taskId: "t_b",
      projects,
      connections: [],
      revision: 0,
      authRequired: true,
      onChanged: vi.fn(),
      onClose: vi.fn(),
      onOpenTask: vi.fn(),
      reviewQueue: makeReviewQueue({ index: 2, title: "Task Beta", readCache: reviewQueue.readCache }),
    }));
    expect(document.querySelector(".share-form")).toBeNull();
    const moreBtnWhilePending = host.querySelector<HTMLButtonElement>(".sheet-mobile-more-btn");
    if (moreBtnWhilePending) {
      await act(async () => moreBtnWhilePending.click());
      const shareItemWhilePending = host.querySelector<HTMLButtonElement>('.sheet-mobile-more-popover [role="menuitem"]');
      if (shareItemWhilePending) expect(shareItemWhilePending.disabled).toBe(true);
    }

    await act(async () => {
      fetchB.resolve(Response.json(makeUnstagedAcceptDetail("t_a", "Wrong Alpha")));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host.querySelector("h2")?.textContent).not.toBe("Wrong Alpha");
    expect(requestedShares).toEqual(["/api/tasks/t_a/shares"]);
  });

  it("ignores inbox settleQueueAction callback when task switches while /api/inbox is pending", async () => {
    const inboxGet = deferred<Response>();
    const onInboxAction = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/accept") && init?.method === "POST") return Response.json({ ok: true });
      if (url === "/api/inbox") return inboxGet.promise;
      const match = url.match(/\/api\/tasks\/([^/?]+)/);
      const id = match?.[1] ?? "t_a";
      return Response.json(makeUnstagedAcceptDetail(id, id === "t_a" ? "Task Alpha" : "Task Beta"));
    }));

    const inboxBridge = {
      wide: false,
      index: 1,
      total: 2,
      canPrevious: false,
      canNext: true,
      handled: false,
      departed: false,
      decisionsLocked: false,
      item: null,
      onPrevious: vi.fn(),
      onNext: vi.fn(),
      onExpand: vi.fn(),
      onInboxAction,
      readCache: vi.fn(() => null),
      writeCache: vi.fn(),
      onFresh: vi.fn(),
      onBindLeaveGuard: vi.fn(),
      resetScroll: vi.fn(),
    };

    const host = await mount(createElement(TaskDetail, {
      taskId: "t_a",
      projects,
      connections: [],
      revision: 0,
      onChanged: vi.fn(),
      onClose: vi.fn(),
      onOpenTask: vi.fn(),
      inbox: inboxBridge,
    }));
    await vi.waitFor(() => expect(host.querySelector("[data-task-id='t_a']")).not.toBeNull());
    const acceptBtn = [...host.querySelectorAll<HTMLButtonElement>("fieldset.workflow-controls button")]
      .find((b) => b.textContent?.includes("验收通过"))!;
    await act(async () => { acceptBtn.click(); });

    // Switch to Task B while /api/inbox settlement query is still in flight.
    await rerender(createElement(TaskDetail, {
      taskId: "t_b",
      projects,
      connections: [],
      revision: 0,
      onChanged: vi.fn(),
      onClose: vi.fn(),
      onOpenTask: vi.fn(),
      inbox: { ...inboxBridge, index: 2 },
    }));
    await vi.waitFor(() => expect(host.querySelector("[data-task-id='t_b']")).not.toBeNull());

    await act(async () => {
      inboxGet.resolve(Response.json({ items: [] }));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onInboxAction).toHaveBeenCalledTimes(0);
  });

  it("loads an uncached task detail cleanly under React StrictMode effect replay and task switching", async () => {
    const requested: string[] = [];
    const aborted: boolean[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requested.push(url);
      const signal = init?.signal;
      if (signal) {
        signal.addEventListener("abort", () => aborted.push(true), { once: true });
      }
      const match = url.match(/\/api\/tasks\/([^/?]+)/);
      const id = match?.[1] ?? "t_strict_a";
      await Promise.resolve();
      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      return Response.json(makeUnstagedAcceptDetail(id, id === "t_strict_a" ? "Strict Alpha" : "Strict Beta"));
    }));

    const host = document.createElement("div");
    document.body.appendChild(host);
    view = createRoot(host);
    await act(async () => {
      view?.render(createElement(StrictMode, null, createElement(LanguageProvider, null, createElement(Feedback), createElement(TaskDetail, {
        taskId: "t_strict_a",
        projects,
        connections: [],
        revision: 0,
        onChanged: vi.fn(),
        onClose: vi.fn(),
        onOpenTask: vi.fn(),
      }))));
    });

    await vi.waitFor(() => expect(host.querySelector("[data-task-id='t_strict_a'] h2")?.textContent).toBe("Strict Alpha"));
    // StrictMode aborted the first mount's GET and replayed a valid second GET.
    expect(requested.filter((url) => url.endsWith("/api/tasks/t_strict_a")).length).toBeGreaterThanOrEqual(2);
    expect(aborted.length).toBeGreaterThanOrEqual(1);

    // Switching task under StrictMode also loads cleanly.
    await act(async () => {
      view?.render(createElement(StrictMode, null, createElement(LanguageProvider, null, createElement(Feedback), createElement(TaskDetail, {
        taskId: "t_strict_b",
        projects,
        connections: [],
        revision: 0,
        onChanged: vi.fn(),
        onClose: vi.fn(),
        onOpenTask: vi.fn(),
      }))));
    });
    await vi.waitFor(() => expect(host.querySelector("[data-task-id='t_strict_b'] h2")?.textContent).toBe("Strict Beta"));
  });

  it("keeps the second same-visit accept locked when an older 409 inbox settlement GET resolves", async () => {
    const firstInboxGet = deferred<Response>();
    const secondAcceptPost = deferred<Response>();
    let acceptCalls = 0;
    const onInboxAction = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/t_same/accept") && init?.method === "POST") {
        acceptCalls += 1;
        if (acceptCalls === 1) {
          return Response.json({ error: { code: "stale_run", message: "Conflict" } }, { status: 409 });
        }
        return secondAcceptPost.promise;
      }
      if (url === "/api/inbox") {
        return firstInboxGet.promise;
      }
      return Response.json(makeUnstagedAcceptDetail("t_same", "Same Visit Task"));
    }));

    const inboxBridge = {
      wide: false,
      index: 1,
      total: 1,
      canPrevious: false,
      canNext: false,
      handled: false,
      departed: false,
      decisionsLocked: false,
      item: null,
      onPrevious: vi.fn(),
      onNext: vi.fn(),
      onExpand: vi.fn(),
      onInboxAction,
      readCache: vi.fn(() => null),
      writeCache: vi.fn(),
      onFresh: vi.fn(),
      onBindLeaveGuard: vi.fn(),
      resetScroll: vi.fn(),
    };

    const host = await mount(createElement(TaskDetail, {
      taskId: "t_same",
      projects,
      connections: [],
      revision: 0,
      onChanged: vi.fn(),
      onClose: vi.fn(),
      onOpenTask: vi.fn(),
      inbox: inboxBridge,
    }));

    await vi.waitFor(() => expect(host.querySelector("[data-task-id='t_same'] h2")?.textContent).toBe("Same Visit Task"));
    const clickAccept = () => {
      const btn = [...host.querySelectorAll<HTMLButtonElement>("fieldset.workflow-controls button")]
        .find((b) => b.textContent?.includes("验收通过"))!;
      btn.click();
    };

    // First Accept -> 409 -> refreshes -> awaits delayed /api/inbox GET (lock #1 already released).
    await act(async () => { clickAccept(); });
    await vi.waitFor(() => expect(acceptCalls).toBe(1));
    await vi.waitFor(() => expect(host.querySelector<HTMLFieldSetElement>("fieldset.workflow-controls")!.disabled).toBe(false));

    // Second Accept starts on the SAME visit while first /api/inbox GET is still pending.
    await act(async () => { clickAccept(); });
    await vi.waitFor(() => expect(acceptCalls).toBe(2));
    expect(host.querySelector<HTMLFieldSetElement>("fieldset.workflow-controls")!.disabled).toBe(true);
    expect(host.querySelector<HTMLFieldSetElement>("fieldset.workflow-controls")!.getAttribute("aria-busy")).toBe("true");

    // Delayed old /api/inbox GET resolves -> MUST NOT unlock second Accept!
    await act(async () => {
      firstInboxGet.resolve(Response.json({ items: [] }));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const fieldsetDuringSecond = host.querySelector<HTMLFieldSetElement>("fieldset.workflow-controls")!;
    expect(fieldsetDuringSecond.disabled).toBe(true);
    expect(fieldsetDuringSecond.getAttribute("aria-busy")).toBe("true");

    // Attempting a third Accept click while second is still in flight MUST NOT send a 3rd POST.
    await act(async () => { clickAccept(); });
    expect(acceptCalls).toBe(2);

    // Resolve second Accept -> unlocks cleanly!
    await act(async () => {
      secondAcceptPost.resolve(Response.json({ ok: true }));
    });
    await vi.waitFor(() => expect(host.querySelector<HTMLFieldSetElement>("fieldset.workflow-controls")!.disabled).toBe(false));
  });

  it("keeps the selected tab scrolled into view when language or tab counts change content width", async () => {
    setViewportWidth(320);
    const detailZh = makeUnstagedAcceptDetail("t_lang_tab", "Lang Tab Task");
    const detailLinks = {
      ...detailZh,
      links: [{
        id: "lnk_1",
        relation: "blocks" as const,
        sourceTaskId: "t_lang_tab",
        targetTaskId: "t_other",
        targetTitle: "Other",
        targetStatus: "backlog" as const,
        targetWorkflowState: "idle" as const,
        unlockStageId: null,
        unlockStageName: null,
        satisfied: false,
      }],
    } as unknown as TaskDetailSnapshot;
    let payloadToReturn = detailZh;
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(payloadToReturn)));

    const host = document.createElement("div");
    document.body.appendChild(host);
    view = createRoot(host);
    await act(async () => {
      view?.render(createElement(LanguageProvider, null, createElement(Feedback), createElement(LanguageSelect), createElement(TaskDetail, {
        taskId: "t_lang_tab",
        projects,
        connections: [],
        revision: 0,
        onChanged: vi.fn(),
        onClose: vi.fn(),
        onOpenTask: vi.fn(),
      })));
    });
    await vi.waitFor(() => expect(host.querySelector('[data-dossier-toggle="true"]')).not.toBeNull());
    await act(async () => host.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')!.click());
    const tabs = [...host.querySelectorAll<HTMLButtonElement>('.dossier-tabs [role="tab"]')];
    expect(tabs).toHaveLength(4);
    await act(async () => tabs[3]!.click());
    expect(tabs[3]!.getAttribute("aria-selected")).toBe("true");

    // Switching language zh-CN -> en updates dossier tab labels while keeping Properties selected.
    const langSelect = host.querySelector<HTMLSelectElement>("select.language-select")!;
    await act(async () => {
      langSelect.value = "en";
      langSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(host.querySelector<HTMLButtonElement>('[data-dossier-tab="props"]')?.textContent).toBe("Properties");
    expect(host.querySelector<HTMLButtonElement>('[data-dossier-tab="props"]')?.getAttribute("aria-selected")).toBe("true");

    // Updating links count via revision bump updates Links tab count without losing Properties selection.
    payloadToReturn = detailLinks;
    await act(async () => {
      view?.render(createElement(LanguageProvider, null, createElement(Feedback), createElement(LanguageSelect), createElement(TaskDetail, {
        taskId: "t_lang_tab",
        projects,
        connections: [],
        revision: 1,
        onChanged: vi.fn(),
        onClose: vi.fn(),
        onOpenTask: vi.fn(),
      })));
    });
    await vi.waitFor(() => expect(host.querySelector('[data-dossier-tab="links"]')?.textContent).toContain("(1)"));
    expect(host.querySelector<HTMLButtonElement>('[data-dossier-tab="props"]')?.getAttribute("aria-selected")).toBe("true");
  });

  it("freezes release-time session and host names for touch confirm dialog even after mid-drag and post-open renames", async () => {
    vi.useFakeTimers();
    const onArchiveFreeSession = vi.fn(async (): Promise<BoardArchiveResult> => ({ ok: true, alreadyArchived: false }));
    const host = await mount(createElement(Board, boardProps({
      connections: [makeConnection({ title: "Old Session Title" }, { name: "Old Host Name" })],
      onArchiveFreeSession,
    })));
    const origHit = document.elementFromPoint;
    document.elementFromPoint = () => host.querySelector<HTMLElement>('.column[data-status="finished"]')!;
    try {
      const card = host.querySelector<HTMLElement>(".free-session-card")!;
      await act(async () => {
        card.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 21, pointerType: "touch", clientX: 100, clientY: 600 }));
        await vi.advanceTimersByTimeAsync(TOUCH_LONG_PRESS_MS + 20);
        window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 21, pointerType: "touch", clientX: 100, clientY: 616 }));
      });
      // Mid-drag rename BEFORE pointerup (same composite ID).
      await rerender(createElement(Board, boardProps({
        connections: [makeConnection({ title: "Release Session Title" }, { name: "Release Host Name" })],
        onArchiveFreeSession,
      })));
      await act(async () => {
        window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 21, pointerType: "touch", clientX: 100, clientY: 616 }));
      });
      expect(onArchiveFreeSession).toHaveBeenCalledTimes(0);
      const dialog = document.querySelector<HTMLElement>(".dialog-content")!;
      expect(dialog.textContent).toContain("Release Session Title");
      expect(dialog.textContent).toContain("Release Host Name");
      expect(dialog.textContent).not.toContain("Old Session Title");
      expect(dialog.textContent).not.toContain("Old Host Name");

      // Post-open rename MUST NOT overwrite the frozen snapshot!
      await rerender(createElement(Board, boardProps({
        connections: [makeConnection({ title: "Later Session Title" }, { name: "Later Host Name" })],
        onArchiveFreeSession,
      })));
      expect(dialog.textContent).toContain("Release Session Title");
      expect(dialog.textContent).toContain("Release Host Name");
      expect(dialog.textContent).not.toContain("Later Session Title");
      expect(dialog.textContent).not.toContain("Later Host Name");

      // Confirm sends exactly 1 call with the frozen release-time title.
      const confirmBtn = [...dialog.querySelectorAll("button")].find((b) => b.textContent === "确认归档")!;
      await act(async () => confirmBtn.click());
      expect(onArchiveFreeSession).toHaveBeenCalledTimes(1);
      expect(onArchiveFreeSession).toHaveBeenCalledWith("con_1", "free_1", "Release Session Title");
    } finally {
      document.elementFromPoint = origHit;
    }
  });
});
