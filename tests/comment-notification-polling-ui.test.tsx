// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { AttachmentDto, CommentDto, CommentNotification } from "../shared/dto/collaboration.js";
import type { DetailPayload } from "../client/src/views/detail/types";
import { useTaskDetail } from "../client/src/views/detail/use-task-detail";
import { ActivityPanel } from "../client/src/views/detail/activity";
import { AttachmentLightbox } from "../client/src/views/detail/attachment-lightbox";
import { LanguageProvider } from "../client/src/lib/language";
import { Feedback } from "../client/src/components/ui/feedback";
import { api } from "../client/src/lib/api";

let view: Root | null = null;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(async () => {
  await act(async () => view?.unmount());
  view = null;
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeDetail(options: {
  taskId?: string;
  taskStatus?: DetailPayload["task"]["status"];
  workflowState?: DetailPayload["task"]["workflowState"];
  runStatus?: string;
  notifications?: CommentNotification[];
}): DetailPayload {
  const taskId = options.taskId ?? "tsk_poll";
  const stageId = "stg_1";
  const runId = options.runStatus ? "run_1" : null;
  const comment: CommentDto = {
    id: "cmt_1",
    taskId,
    seq: 1,
    ref: "#C1",
    stageRunId: runId,
    actorType: "human",
    actorName: "Owner",
    body: "Please check",
    createdAt: "2026-12-23T09:00:00.000Z",
    kind: "note",
    status: null,
    scope: "task",
    scopeStageId: null,
    summary: "Please check",
    items: [],
    parentCommentId: null,
    targetItemId: null,
    resolvedBy: null,
    resolvedAt: null,
    resolvedByCommentId: null,
    supersededByCommentId: null,
    notifications: options.notifications,
  };
  return {
    task: {
      id: taskId,
      projectId: "prj_1",
      projectName: "Demo",
      title: "Poll task",
      description: "",
      acceptanceCriteria: "",
      priority: "medium",
      taskTypeId: null,
      taskType: null,
      status: options.taskStatus ?? "in_progress",
      workflowState: options.workflowState ?? "running",
      currentStageId: stageId,
      currentRunId: runId,
      maxRejects: 3,
      autoRejectCount: 0,
      nextAction: "",
      external: { ref: null, url: "", sourceId: null },
      createdAt: "2026-12-23T09:00:00.000Z",
      updatedAt: "2026-12-23T09:00:00.000Z",
      closedAt: null,
      closedReason: null,
    } as unknown as DetailPayload["task"],
    stages: [{
      id: stageId,
      position: 0,
      name: "Dev",
      kind: "agent",
      status: "active",
    } as unknown as DetailPayload["stages"][number]],
    runs: runId ? [{
      id: runId,
      taskStageId: stageId,
      attempt: 1,
      kind: "agent",
      status: options.runStatus,
      startedAt: "2026-12-23T09:00:00.000Z",
    } as unknown as DetailPayload["runs"][number]] : [],
    comments: options.notifications ? [comment] : [],
    activity: [],
    attachments: [],
    artifacts: [],
    links: [],
    parents: [],
    children: [],
    acceptanceChecks: [],
    evidence: [],
    commentStageIds: [stageId],
    acceptanceAction: null,
    currentWorkspace: null,
    latestHistoricalAgent: null,
    closePreview: null,
  } as unknown as DetailPayload;
}

function HookHarness({ taskId, revision }: { taskId: string; revision: number }) {
  useTaskDetail({ taskId, revision, inbox: null, onChanged: () => undefined });
  return null;
}

async function mountHarness(taskId: string, revision = 0) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  await act(async () => {
    view!.render(createElement(LanguageProvider, null, createElement(HookHarness, { taskId, revision }), createElement(Feedback)));
  });
}

async function flushMicrotasks(rounds = 4) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

it.each([
  { label: "awaiting_delivery", taskStatus: "in_progress" as const, workflowState: "running" as const, runStatus: "awaiting_delivery" },
  { label: "done", taskStatus: "done" as const, workflowState: "completed" as const, runStatus: "delivered" },
])("chains 1000ms refreshes without aborting slow GETs and stops once settled (%s)", async ({ taskStatus, workflowState, runStatus }) => {
  vi.useFakeTimers();
  const pendingReceipt: CommentNotification = {
    stageId: "stg_1", stageName: "Dev", stagePosition: 0, status: "pending", phase: "checking",
  };
  const sentReceipt: CommentNotification = {
    stageId: "stg_1", stageName: "Dev", stagePosition: 0, status: "sent",
  };

  let calls = 0;
  const abortedCalls: number[] = [];
  const slowResolve = Promise.withResolvers<DetailPayload>();
  vi.spyOn(api, "request").mockImplementation((_path, init) => {
    const id = ++calls;
    init?.signal?.addEventListener("abort", () => { abortedCalls.push(id); });
    if (id === 1) return Promise.resolve(makeDetail({ taskStatus, workflowState, runStatus, notifications: [pendingReceipt] }));
    if (id === 2) return slowResolve.promise;
    return Promise.resolve(makeDetail({ taskStatus, workflowState, runStatus, notifications: [sentReceipt] }));
  });

  await mountHarness("tsk_poll");
  await flushMicrotasks();
  expect(calls).toBe(1);

  // Advance 1000ms -> starts slow poll #2.
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(calls).toBe(2);

  // While poll #2 takes 1500ms, chained setTimeout must NOT fire a 3rd poll or abort poll #2.
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(calls).toBe(2);
  expect(abortedCalls).not.toContain(2);

  // Resolve slow poll #2 with still-pending receipt -> schedules poll #3 after another 1000ms.
  await act(async () => {
    slowResolve.resolve(makeDetail({ taskStatus, workflowState, runStatus, notifications: [{ ...pendingReceipt, phase: "sending" }] }));
    await Promise.resolve();
  });
  await flushMicrotasks();
  expect(calls).toBe(2);

  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  await flushMicrotasks();
  expect(calls).toBe(3);

  // Poll #3 returned settled "sent" -> polling must stop completely.
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect(calls).toBe(3);
});

it("uses 1000ms polling while pending on a dynamic task and falls back to 5000ms once settled", async () => {
  vi.useFakeTimers();
  const pendingReceipt: CommentNotification = {
    stageId: "stg_1", stageName: "Dev", stagePosition: 0, status: "pending", phase: "checking",
  };
  const sentReceipt: CommentNotification = {
    stageId: "stg_1", stageName: "Dev", stagePosition: 0, status: "sent",
  };
  let calls = 0;
  vi.spyOn(api, "request").mockImplementation(() => {
    calls += 1;
    return Promise.resolve(makeDetail({
      taskId: "tsk_dyn",
      runStatus: "running",
      notifications: [calls === 1 ? pendingReceipt : sentReceipt],
    }));
  });

  await mountHarness("tsk_dyn");
  await flushMicrotasks();
  expect(calls).toBe(1);

  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  await flushMicrotasks();
  expect(calls).toBe(2);

  // Now settled: must NOT poll at 1000ms..9000ms, only at the 10000ms fallback interval (SSE degraded).
  await act(async () => { await vi.advanceTimersByTimeAsync(9000); });
  expect(calls).toBe(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(calls).toBe(3);
});

it("clears pending polling timer on task switch and unmount", async () => {
  vi.useFakeTimers();
  const pendingReceipt: CommentNotification = {
    stageId: "stg_1", stageName: "Dev", stagePosition: 0, status: "pending", phase: "checking",
  };
  const requested: string[] = [];
  vi.spyOn(api, "request").mockImplementation((path) => {
    requested.push(String(path));
    return Promise.resolve(makeDetail({
      taskId: String(path).endsWith("tsk_a") ? "tsk_a" : "tsk_b",
      runStatus: "awaiting_delivery",
      notifications: String(path).endsWith("tsk_a") ? [pendingReceipt] : undefined,
    }));
  });

  await mountHarness("tsk_a");
  await flushMicrotasks();
  expect(requested).toEqual(["/api/tasks/tsk_a"]);

  await act(async () => {
    view!.render(createElement(LanguageProvider, null, createElement(HookHarness, { taskId: "tsk_b", revision: 0 }), createElement(Feedback)));
  });
  await flushMicrotasks();
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(requested).toEqual(["/api/tasks/tsk_a", "/api/tasks/tsk_b"]);

  await act(async () => view!.unmount());
  view = null;
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(requested).toEqual(["/api/tasks/tsk_a", "/api/tasks/tsk_b"]);
});

it("unlocks ActivityPanel immediately on 201 pending checking and shows checking toast", async () => {
  const pendingReceipt: CommentNotification = {
    stageId: "stg_1", stageName: "Dev", stagePosition: 0, status: "pending", phase: "checking",
  };
  const created: CommentDto = {
    id: "cmt_new", taskId: "tsk_1", seq: 1, ref: "#C1", stageRunId: null, actorType: "human", actorName: "Owner",
    body: "Hello", createdAt: "2026-12-23T09:00:00.000Z", kind: "note", status: null, scope: "task", scopeStageId: null,
    summary: "Hello", items: [], parentCommentId: null, targetItemId: null, resolvedBy: null, resolvedAt: null,
    resolvedByCommentId: null, supersededByCommentId: null, notifications: [pendingReceipt],
  };
  vi.spyOn(api, "request").mockResolvedValue({ comment: created });
  const onChanged = vi.fn();

  const host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  await act(async () => {
    view!.render(createElement(
      LanguageProvider,
      null,
      createElement(ActivityPanel, {
        taskId: "tsk_1",
        comments: [],
        stages: [{ id: "stg_1", name: "Dev", kind: "agent", position: 0 } as DetailPayload["stages"][number]],
        commentStageIds: ["stg_1"],
        readOnly: false,
        onChanged,
      }),
      createElement(Feedback),
    ));
  });

  const textarea = host.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(textarea, "Hello");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const submit = [...host.querySelectorAll<HTMLButtonElement>("button[type='submit']")][0]!;
  await act(async () => submit.click());
  await flushMicrotasks();

  expect(textarea.value).toBe("");
  expect(host.querySelector("fieldset")?.disabled).toBe(false);
  expect(onChanged).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).toMatch(/正在查证 Agent 状态|Checking Agent status/);
});

it("closes AttachmentLightbox immediately on 201 pending checking and invokes onCreated", async () => {
  const pendingReceipt: CommentNotification = {
    stageId: "stg_1", stageName: "Dev", stagePosition: 0, status: "pending", phase: "checking",
  };
  const created: CommentDto = {
    id: "cmt_box", taskId: "tsk_1", seq: 2, ref: "#C2", stageRunId: null, actorType: "human", actorName: "Owner",
    body: "Fix this region", createdAt: "2026-12-23T09:00:00.000Z", kind: "change_request", status: "open",
    scope: "task", scopeStageId: null, summary: "Fix this region", items: [], parentCommentId: null,
    targetItemId: null, resolvedBy: null, resolvedAt: null, resolvedByCommentId: null, supersededByCommentId: null,
    notifications: [pendingReceipt],
  };
  vi.spyOn(api, "request").mockResolvedValue({ comment: created });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/png" } })));
  if (!URL.createObjectURL) URL.createObjectURL = () => "blob:mock";
  if (!URL.revokeObjectURL) URL.revokeObjectURL = () => undefined;

  const onClose = vi.fn();
  const onCreated = vi.fn();
  const attachment: AttachmentDto = {
    id: "att_1", taskId: "tsk_1", stageRunId: null, filename: "ui.png", mimeType: "image/png", sizeBytes: 12,
    sha256: "abc", storageBackend: "local", uploadedByType: "human", uploadedByName: "Owner",
    createdAt: "2026-12-23T09:00:00.000Z",
  } as AttachmentDto;

  const host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  await act(async () => {
    view!.render(createElement(
      LanguageProvider,
      null,
      createElement(AttachmentLightbox, {
        request: { attachmentId: "att_1", sourceCommentId: null },
        taskId: "tsk_1",
        attachment,
        comments: [],
        stages: [{ id: "stg_1", name: "Dev", kind: "agent", position: 0 }],
        runs: [],
        currentStageId: "stg_1",
        commentStageIds: ["stg_1"],
        readOnly: false,
        onClose,
        onJumpToComment: () => undefined,
        onCreated,
      }),
      createElement(Feedback),
    ));
  });
  await flushMicrotasks();

  const overlay = document.body.querySelector<HTMLDivElement>(".lightbox-overlay");
  if (!overlay) throw new Error("Expected lightbox overlay");
  overlay.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 200, right: 200, bottom: 200, x: 0, y: 0, toJSON: () => ({}) });

  const annotateBtn = document.body.querySelector<HTMLButtonElement>('.lightbox-toolbar .seg button[data-mode="annotate"]');
  if (!annotateBtn) throw new Error("Expected annotate mode button");
  await act(async () => annotateBtn.click());

  await act(async () => {
    overlay.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1, clientX: 20, clientY: 20 }));
    overlay.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientX: 120, clientY: 120 }));
    overlay.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1, clientX: 120, clientY: 120 }));
  });
  const noteInput = document.body.querySelector<HTMLInputElement>(".lightbox-draft-item input[type='text']")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(noteInput, "Adjust spacing");
    noteInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const submit = document.body.querySelector<HTMLButtonElement>(".lightbox-draft-form button[type='submit']")!;
  await act(async () => submit.click());
  await flushMicrotasks();

  expect(onCreated).toHaveBeenCalledWith(created);
  expect(onClose).toHaveBeenCalledTimes(1);
});
