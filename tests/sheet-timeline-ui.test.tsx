// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommentDto } from "../shared/dto/collaboration.js";
import type { TaskDto } from "../shared/dto/task.js";
import type { StageRunDto, TaskStageDto } from "../shared/dto/workflow.js";
import type { ChatEntry } from "../shared/dto/stage-chat.js";
import { chatDeliveryKey } from "../shared/dto/stage-chat.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { ActivityPanel } from "../client/src/views/detail/activity.js";
import { TaskDetail } from "../client/src/views/detail.js";
import type { DetailPayload } from "../client/src/views/detail/types.js";
import type { SheetChatItem, SheetLocalItem, SheetStageFold, SheetTimelineController } from "../client/src/views/detail/sheet/sheet-types.js";
import { interactiveCapable, type SheetRun } from "../client/src/views/detail/sheet/stage-chat-types.js";

let root: Root | undefined;
let host: HTMLDivElement;
const originalRequest = api.request.bind(api);

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  host?.remove();
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  api.request = originalRequest;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function entry(seq: number, extra: Partial<ChatEntry> = {}): ChatEntry {
  return {
    seq, startSeq: seq, sourceSeqRanges: [{ startSeq: seq, endSeq: seq }], turnId: `turn_${seq}`,
    kind: "assistant", text: `Entry text ${seq}`, timestamp: `2026-12-31T10:00:0${seq}.000Z`,
    ...extra,
  };
}

function chatItem(seq: number, over: Partial<SheetChatItem> = {}): SheetChatItem {
  return {
    key: `chat:run_a:${seq}`, entry: entry(seq), role: "active", targetRunId: "run_a", windowRunId: "run_a", unprovenReason: null,
    ...over,
  };
}

function localItem(over: Partial<SheetLocalItem> = {}): SheetLocalItem {
  return {
    key: "local:folio-chat:run_a:abc", messageId: "folio-chat:run_a:abc", clientMessageId: "abc", text: "pending message",
    at: "2026-12-31T10:00:09.000Z", runId: "run_a", binding: { connectionId: "con_1", endpointGeneration: 4, agentId: "agt_1" },
    state: "unknown", source: "chat", reason: "unconfirmed", reconcile: null, ...over,
  };
}

function makeController(over: Partial<SheetTimelineController> = {}): SheetTimelineController {
  return {
    interactive: true, chatRoute: true, streamStatus: "live", streamUnavailableReason: null, activeRunId: "run_a",
    activeItems: [], localItems: [], linkedCommentIds: new Set(), pairedCommentIds: new Set(), commentTargetRunIds: new Map(), unknownItems: [],
    reconciling: false, closed: false, resetReason: null, gap: false, hasOlder: false, loadingEarlier: false,
    loadEarlier: vi.fn(), reconcile: vi.fn(), sendChat: vi.fn(async () => ({ kind: "accepted" as const })), folds: [],
    ...over,
  };
}

function makeRun(over: Partial<SheetRun> & { id: string }): SheetRun {
  return {
    taskStageId: "stg_a", status: "running", connectionId: "con_1", paseoAgentId: "agt_1", paseoEndpointGeneration: 4,
    spawnNonce: "nonce", startedAt: "2026-12-31T10:00:00.000Z", paseoAgentTitle: "Builder", provider: "omp/viate/grok", ...over,
  };
}

function makeComment(id: string, deliveryMessageId?: string, notificationStatus: "sent" | "unknown" = "sent"): CommentDto {
  const delivery = deliveryMessageId ? { connectionId: "con_1", endpointGeneration: 4, agentId: "agt_1", messageId: deliveryMessageId } : undefined;
  const notifications: NonNullable<CommentDto["notifications"]> = delivery
    ? notificationStatus === "unknown"
      ? [{ stageId: "stg_a", stageName: "Build", stagePosition: 0, status: "unknown", reason: "unconfirmed", delivery }]
      : [{ stageId: "stg_a", stageName: "Build", stagePosition: 0, status: "sent", delivery }]
    : [];
  return {
    id, taskId: "tsk_1", seq: 1, ref: "#C1", stageRunId: null, actorType: "human", actorName: "Achan", body: `Comment ${id}`,
    createdAt: "2026-12-31T10:00:05.000Z", kind: "note", status: null, scope: "task", scopeStageId: null, summary: `Comment ${id}`,
    items: [], parentCommentId: null, targetItemId: null, resolvedBy: null, resolvedAt: null, resolvedByCommentId: null,
    supersededByCommentId: null,
    notifications,
  };
}

async function render(controller: SheetTimelineController, options: {
  runs?: SheetRun[];
  stages?: { id: string; kind: "agent" | "human_only"; name: string; position: number; status?: "active" | "pending" | "delivered" | "rejected" | "skipped" }[];
  comments?: CommentDto[];
  commentStageIds?: string[];
  readOnly?: boolean;
} = {}) {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(JSON.stringify({
    comment: makeComment("cmt_new"),
  }), { status: 201, headers: { "content-type": "application/json" } }));
  vi.stubGlobal("fetch", fetch);
  const onChanged = vi.fn();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const stages = options.stages ?? [{ id: "stg_a", kind: "agent" as const, name: "Build", position: 0, status: "active" }];
  await act(async () => root?.render(
    <LanguageProvider>
      <ActivityPanel
        taskId="tsk_1"
        comments={options.comments ?? []}
        stages={stages}
        runs={options.runs ?? [makeRun({ id: "run_a" }), makeRun({ id: "run_old", taskStageId: "stg_old", paseoAgentTitle: "Old", provider: "p/old" }), makeRun({ id: "run_webhook", taskStageId: "stg_web", driverType: "webhook", capabilities: { interactiveChat: false } })]}
        currentStageId={stages[0]!.id}
        commentStageIds={options.commentStageIds ?? []}
        readOnly={options.readOnly}
        onChanged={onChanged}
        unified={controller}
      />
    </LanguageProvider>,
  ));
  return { host, api: fetch, onChanged };
}

function button(label: string): HTMLButtonElement | undefined {
  return [...host.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === label);
}

function checkbox(): HTMLInputElement | null {
  return host.querySelector<HTMLInputElement>('input[type="checkbox"]');
}

function textarea(): HTMLTextAreaElement {
  return host.querySelector<HTMLTextAreaElement>(".comment-composer textarea")!;
}

async function setText(value: string) {
  const field = textarea();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("renders a late checked comment once in native order even if it is outside the visible comment window", async () => {
  const late = makeComment("cmt_late", "folio-chat:run_old:comment:cmt_late");
  late.createdAt = "2026-12-31T09:00:00.000Z";
  const controller = makeController({
    activeItems: [chatItem(4), chatItem(6, { role: "late", targetRunId: "run_old", commentId: late.id }), chatItem(7)],
    pairedCommentIds: new Set([late.id]),
  });
  await render(controller, { comments: [late, ...Array.from({ length: 21 }, (_, index) => makeComment(`cmt_${index}`))] });
  const log = host.querySelector('[role="log"]')!.textContent!;
  expect(host.querySelectorAll('[data-comment-id="cmt_late"]')).toHaveLength(1);
  expect(log.indexOf("Entry text 4")).toBeLessThan(log.indexOf("Comment cmt_late"));
  expect(log.indexOf("Comment cmt_late")).toBeLessThan(log.indexOf("Entry text 7"));
  expect(log).toContain("原目标：");
});

it("shows a skipped checked receipt honestly and displays read-only reconciliation of an unknown one", async () => {
  const skipped = makeComment("cmt_skip", "folio-chat:run_a:comment:cmt_skip");
  skipped.notifications = [{ ...skipped.notifications![0]!, status: "skipped", reason: "permissions" }];
  const unknown = makeComment("cmt_unknown", "folio-chat:run_a:comment:cmt_unknown", "unknown");
  await render(makeController({ reconciledReceipts: new Map([[
    chatDeliveryKey(unknown.notifications![0]!.delivery!), "confirmed_timeline",
  ]]) }), { comments: [skipped, unknown] });
  const skippedCard = host.querySelector('[data-comment-id="cmt_skip"]')!;
  const unknownCard = host.querySelector('[data-comment-id="cmt_unknown"]')!;
  expect(skippedCard.textContent).not.toContain("宿主机已受理");
  expect(unknownCard.textContent).toContain("已在对话历史中找到");
});

it("preserves explicit task note and mention routing on an interactive stage via target capsule", async () => {
  const controller = makeController();
  const rendered = await render(controller, { commentStageIds: ["stg_a"] });
  const capsule = host.querySelector<HTMLButtonElement>(".sheet-target-capsule")!;
  expect(capsule.dataset.target).toBe("agent");
  await act(async () => capsule.click());
  expect(capsule.dataset.target).toBe("note");
  await setText("Note for @");
  const stage = [...host.querySelectorAll<HTMLButtonElement>(".comment-stage-options button")].find((item) => item.textContent?.includes("Build"));
  expect(stage).toBeDefined();
  await act(async () => stage!.click());
  await clickButton("发送备忘");
  const payload = JSON.parse(String(rendered.api.mock.calls.at(-1)?.[1]?.body)) as Record<string, unknown>;
  expect(payload.notifyStageIds).toEqual(["stg_a"]);
  expect(payload.stageChat).toBeUndefined();
  expect(controller.sendChat).not.toHaveBeenCalled();
});

it("keeps exactly one checked representation in the native historical fold when it is expanded", async () => {
  const note = makeComment("cmt_late_fold", "folio-chat:run_old:comment:cmt_late_fold");
  const fold: SheetStageFold = {
    stageId: "stg_a", runId: "run_a", name: "Build", position: 1, status: "delivered", summary: "", time: "",
    hasBinding: true, loading: false, loaded: true, unavailableReason: null, needsEarlier: false, hasOlder: false,
    loadingEarlier: false, expanded: true, sameSession: false, onExpand: vi.fn(), onLoadEarlier: vi.fn(), unproven: [],
    entries: [{ key: "late", commentId: note.id, entry: entry(4), proof: { kind: "late-target", runId: "run_old", windowRunId: "run_a" } }],
  };
  await render(makeController({ activeRunId: null, folds: [fold], pairedCommentIds: new Set([note.id]) }), { comments: [note] });
  expect(host.querySelectorAll('[data-comment-id="cmt_late_fold"]')).toHaveLength(1);
  expect(host.querySelector('.sheet-fold-body [data-comment-id="cmt_late_fold"]')?.textContent).toContain("原目标：");
});

async function clickButton(label: string) {
  const target = button(label);
  expect(target, `button ${label}`).toBeTruthy();
  await act(async () => target!.click());
}

async function submitForm() {
  const form = host.querySelector<HTMLFormElement>("form.comment-composer")!;
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

describe("layer 2 sheet timeline UI", () => {
  it("keeps webhook stages on a single comment composer without dead chat controls", async () => {
    const controller = makeController({
      interactive: false, chatRoute: false, streamStatus: "unavailable", streamUnavailableReason: "unsupported",
      activeRunId: "run_webhook",
      folds: [{
        stageId: "stg_web", runId: "run_webhook", name: "Webhook", position: 0, status: "active", summary: "", time: "",
        entries: [], unproven: [], hasBinding: false, loading: false, loaded: true, unavailableReason: null,
        needsEarlier: false, hasOlder: false, loadingEarlier: false, expanded: false, sameSession: false,
        onExpand: vi.fn(), onLoadEarlier: vi.fn(),
      }],
    });
    const { api: fetch } = await render(controller, {
      stages: [{ id: "stg_web", kind: "agent", name: "Webhook", position: 0, status: "active" }],
      runs: [makeRun({ id: "run_webhook", taskStageId: "stg_web", driverType: "webhook", capabilities: { interactiveChat: false } })],
    });
    expect(host.textContent).toContain("Webhook 回调驱动");
    expect(checkbox()).toBeNull();
    const capsule = host.querySelector<HTMLButtonElement>(".sheet-target-capsule")!;
    expect(capsule.dataset.locked).toBe("true");
    expect(capsule.getAttribute("aria-disabled")).toBe("true");
    expect(host.querySelector(".sheet-target-lock-reason")?.textContent).toBe("Webhook 阶段");
    expect(button("发送备忘")).toBeTruthy();
    expect(button("发送")).toBeUndefined();
    expect(textarea().placeholder).toBe("记一条任务备忘（可 @阶段 提醒）…");
    await setText("webhook note");
    await submitForm();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled(), { timeout: 2000, interval: 5 });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("/api/tasks/tsk_1/comments");
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({ body: "webhook note", submissionId: expect.any(String) });
    expect(body.stageChat).toBeUndefined();
  });

  it("defaults to direct chat without checkboxes and toggles cleanly into task note mode without double-write", async () => {
    const sendChat = vi.fn<SheetTimelineController["sendChat"]>(async () => ({ kind: "accepted" }));
    const controller = makeController({ sendChat });
    const { api: fetch, onChanged } = await render(controller);
    expect(checkbox()).toBeNull();
    expect(host.querySelector(".sheet-composer-routing")).toBeNull();
    const capsule = () => host.querySelector<HTMLButtonElement>(".sheet-target-capsule")!;
    expect(capsule().dataset.target).toBe("agent");
    expect(button("发送")).toBeTruthy();
    expect(button("发送备忘")).toBeUndefined();
    expect(host.querySelector(".comment-composer select")).toBeNull();

    await setText("  hello from sheet  ");
    await submitForm();
    await vi.waitFor(() => expect(sendChat).toHaveBeenCalledWith("hello from sheet"), { timeout: 2000, interval: 5 });
    expect(fetch).not.toHaveBeenCalled();
    expect(textarea().value).toBe("");

    sendChat.mockResolvedValueOnce({ kind: "rejected", displayText: { "zh-CN": "当前运行已切换。", en: "The active run changed." } });
    await setText("keep draft");
    await submitForm();
    await vi.waitFor(() => expect(host.textContent).toContain("当前运行已切换。"), { timeout: 2000, interval: 5 });
    expect(textarea().value).toBe("keep draft");

    await act(async () => capsule().click());
    expect(capsule().dataset.target).toBe("note");
    expect(textarea().value).toBe("keep draft");
    expect(button("发送备忘")).toBeTruthy();
    await setText("task note record");
    await submitForm();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1), { timeout: 2000, interval: 5 });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("/api/tasks/tsk_1/comments");
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({ body: "task note record", submissionId: expect.any(String) });
    expect(body.stageChat).toBeUndefined();
    expect(body.notifyStageIds).toBeUndefined();
    expect(body.mentions).toBeUndefined();
    await vi.waitFor(() => expect(onChanged).toHaveBeenCalled(), { timeout: 2000, interval: 5 });
  });

  it("routes follow-up replies from a comment card as plain Folio notes without stageChat", async () => {
    const sendChat = vi.fn<SheetTimelineController["sendChat"]>(async () => ({ kind: "accepted" }));
    const controller = makeController({ sendChat });
    const { api: fetch, host: view } = await render(controller, { comments: [makeComment("cmt_plain")] });
    const ask = [...view.querySelectorAll<HTMLButtonElement>(".activity-entry button")].find((node) => node.textContent?.trim() === "提问");
    expect(ask).toBeTruthy();
    await act(async () => ask!.click());
    const capsule = view.querySelector<HTMLButtonElement>(".sheet-target-capsule")!;
    expect(capsule.dataset.locked).toBe("true");
    expect(view.querySelector(".sheet-target-lock-reason")?.textContent).toBe("跟帖回复");
    expect(view.querySelector('input[type="checkbox"]')).toBeNull();
    expect(button("发送备忘")).toBeTruthy();
    expect(button("发送")).toBeUndefined();
    await setText("follow up question");
    await submitForm();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1), { timeout: 2000, interval: 5 });
    const body = JSON.parse(String(fetch.mock.calls[0]![1]?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({ body: "follow up question", parentCommentId: "cmt_plain", submissionId: expect.any(String) });
    expect(body.stageChat).toBeUndefined();
    expect(sendChat).not.toHaveBeenCalled();
  });

  it("locks sending while an unknown receipt exists and offers manual read-only reconciliation only", async () => {
    const unknown = localItem();
    const reconcile = vi.fn();
    const controller = makeController({
      localItems: [unknown], unknownItems: [unknown], reconcile,
    });
    await render(controller);
    expect(host.querySelector(".sheet-unknown-notice")?.textContent ?? "").toContain("回执待核对");
    expect(host.querySelector(".sheet-unknown-notice")?.textContent ?? "").toContain("不会在重连或切换后自动重发");
    expect(button("发送")?.disabled).toBe(true);
    expect(host.querySelector(".sheet-chat-local")?.textContent ?? "").toContain("pending message");
    await clickButton("核对送达");
    const noticeButton = [...host.querySelectorAll<HTMLButtonElement>(".sheet-unknown-notice button")][0]!;
    await act(async () => noticeButton.click());
    expect(reconcile).toHaveBeenCalledWith(unknown);
    expect(host.querySelector<HTMLFormElement>("form.comment-composer")?.dispatchEvent(new Event("submit", { cancelable: true })));
  });

  it("shows reconciled receipts and unlocks once the host confirms queueing", async () => {
    const queued = localItem({ state: "confirmed_queued", reconcile: "confirmed_queued" });
    const sendChat = vi.fn(async () => ({ kind: "accepted" as const }));
    const controller = makeController({ localItems: [queued], unknownItems: [], sendChat });
    await render(controller);
    expect(host.querySelector(".sheet-unknown-notice")).toBeNull();
    expect(host.querySelector(".sheet-chat-local")?.textContent ?? "").toContain("宿主机已受理排队（尚未进入对话）");
    expect(button("发送")?.disabled).toBe(false);
  });

  it("renders folded stages, unproven and late-target records once, and keeps unpaired receipts visible", async () => {
    const onExpand = vi.fn();
    const fold: SheetStageFold = {
      stageId: "stg_old", runId: "run_old", name: "Old stage", position: 0, status: "delivered",
      summary: "Delivered old stage", time: "2026-12-31T10:02:00.000Z",
      entries: [{ key: "fold:run_old:1", entry: entry(1, { text: "old stage record" }), proof: { kind: "run", runId: "run_old", proof: "native-window" } }],
      unproven: [], hasBinding: true, loading: false, loaded: true, unavailableReason: null, needsEarlier: false, hasOlder: false,
      loadingEarlier: false, expanded: false, sameSession: true, onExpand, onLoadEarlier: vi.fn(),
    };
    const controller = makeController({
      activeItems: [
        chatItem(2),
        chatItem(3, { role: "unproven", targetRunId: null, windowRunId: null, unprovenReason: "anchor-missing", entry: entry(3, { kind: "user", clientMessageId: "member" }) }),
        chatItem(4, { role: "late", targetRunId: "run_old", windowRunId: "run_a", entry: entry(4, { kind: "user", clientMessageId: "folio-chat:run_old:late" }) }),
      ],
      localItems: [localItem({ state: "queued", text: "queued local message" })],
      linkedCommentIds: new Set(["cmt_1"]),
      folds: [fold],
    });
    const { host: view } = await render(controller, {
      comments: [makeComment("cmt_1", "folio-chat:run_old:comment:cmt_1")],
      runs: [makeRun({ id: "run_old", taskStageId: "stg_old", paseoAgentTitle: "Old agent" }), makeRun({ id: "run_a" })],
      stages: [
        { id: "stg_old", kind: "agent", name: "Old stage", position: 0, status: "delivered" },
        { id: "stg_a", kind: "agent", name: "Build", position: 1, status: "active" },
      ],
    });
    const foldButton = view.querySelector<HTMLButtonElement>('.stage-fold-btn')!;
    expect(foldButton.textContent ?? "").toContain("1·Old stage");
    expect(foldButton.textContent ?? "").toContain("Delivered old stage");
    expect(foldButton.getAttribute("aria-expanded")).toBe("false");
    await act(async () => foldButton.click());
    expect(onExpand).toHaveBeenCalledTimes(1);

    expect(view.textContent).toContain("实时流已连接");
    expect(view.textContent).toContain("Entry text 2");
    expect(view.querySelector('.sheet-chat-agent[data-role="active"]')?.textContent ?? "").toContain("Builder");
    expect(view.querySelector('.sheet-chat-entry[data-role="unproven"]')?.textContent ?? "").toContain("阶段归属未证实");
    expect(view.querySelector('.sheet-chat-entry[data-role="unproven"]')?.textContent ?? "").toContain("原生复用锚点缺失");
    expect(view.querySelector('.sheet-chat-entry[data-role="late"]')?.textContent ?? "").toContain("原目标：1·Old stage");
    expect(view.querySelectorAll('.sheet-chat-entry[data-role="late"]')).toHaveLength(1);
    expect(view.querySelector(".sheet-chat-local")?.textContent ?? "").toContain("queued local message");
    expect(view.querySelector(".sheet-chat-local")?.textContent ?? "").toContain("宿主机已受理入队");
    // An accepted send has a delivery ID before a corresponding conversation row exists.
    const commentCard = view.querySelector('.activity-entry[data-comment-id="cmt_1"]');
    expect(commentCard?.textContent ?? "").not.toContain("对话 + 评论 · 已合并");
    expect(commentCard?.textContent ?? "").toContain("Comment cmt_1");
    expect(commentCard?.textContent ?? "").toContain("宿主机已受理（不代表已显示或执行）");
  });

  it("labels paired work-turn receipts as timeline entries without claiming provider execution", async () => {
    const controller = makeController({ linkedCommentIds: new Set(["cmt_1"]), pairedCommentIds: new Set(["cmt_1"]) });
    const { host: view } = await render(controller, { comments: [makeComment("cmt_1", "folio-chat:run_a:comment:cmt_1")] });
    const card = view.querySelector('.activity-entry[data-comment-id="cmt_1"]');
    expect(card?.textContent ?? "").toContain("已进入对话时间轴（宿主已受理，不代表已执行）");
    expect(card?.textContent ?? "").toContain("对话 + 评论 · 已合并");
    expect(card?.textContent ?? "").not.toContain("宿主机已受理（不代表已显示或执行）");
  });

  it("expands a delivered stage to show its confirmed records and honest reuse notice", async () => {
    const fold: SheetStageFold = {
      stageId: "stg_old", runId: "run_old", name: "Old stage", position: 0, status: "delivered", summary: "Summary text",
      time: "2026-12-31T10:02:00.000Z",
      entries: [{ key: "fold:run_old:1", entry: entry(1, { text: "confirmed old record" }), proof: { kind: "run", runId: "run_old", proof: "native-window" } }],
      unproven: [], hasBinding: true, loading: false, loaded: true, unavailableReason: null, needsEarlier: true, hasOlder: true,
      loadingEarlier: false, expanded: true, sameSession: true, onExpand: vi.fn(), onLoadEarlier: vi.fn(),
    };
    const controller = makeController({ folds: [fold] });
    const { host: view } = await render(controller, {
      runs: [makeRun({ id: "run_old", taskStageId: "stg_old", paseoAgentTitle: "Old agent" }), makeRun({ id: "run_a" })],
      stages: [
        { id: "stg_old", kind: "agent", name: "Old stage", position: 0, status: "delivered" },
        { id: "stg_a", kind: "agent", name: "Build", position: 1, status: "active" },
      ],
    });
    expect(view.querySelector(".stage-fold")?.getAttribute("data-open")).toBe("true");
    expect(view.querySelector(".sheet-fold-body")?.textContent ?? "").toContain("阶段交付结语");
    expect(view.querySelector(".sheet-fold-body")?.textContent ?? "").toContain("confirmed old record");
    expect(view.querySelector(".sheet-fold-body")?.textContent ?? "").toContain("阶段归属锚点尚未载入");
    const loadEarlier = [...view.querySelectorAll<HTMLButtonElement>(".sheet-fold-earlier button")][0]!;
    await act(async () => loadEarlier.click());
    expect(fold.onLoadEarlier).toHaveBeenCalledTimes(1);
  });

  it("wires TaskDetail to the unified timeline tab with the active run's chat route", async () => {
    const created = "2026-12-31T10:00:00.000Z";
    const task: TaskDto = {
      id: "tsk_1", projectId: "prj_1", projectName: "Folio", title: "Sheet wiring", description: "",
      status: "in_progress", priority: "none", taskTypeId: null, taskType: null, ownerType: "human", ownerName: "Owner",
      ownerAgentKey: null, reviewerName: "", nextAction: "", acceptanceCriteria: "", createdAt: created, updatedAt: created,
      templateId: "tpl_1", archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false, reuseStageAgent: false,
      currentStageId: "stg_1", currentRunId: "run_1", workflowState: "running", completedAt: null, closedAt: null, closedBy: null,
      closeReason: null, externalRef: null, externalUrl: "", externalSourceId: null, maxRejects: 3, rejectLimitPrompt: "",
      autoRejectCount: 0, autoRejectSourceStageId: null, worktreeEnabled: null, worktreeBase: null,
    } as unknown as TaskDto;
    const stage: TaskStageDto = {
      id: "stg_1", taskId: "tsk_1", sourceStageId: null, position: 0, name: "Build", kind: "agent", promptTemplate: "",
      connectionId: "con_1", cwd: "/work/app", provider: "omp/viate/grok", modeId: null, thinkingOptionId: null,
      modelCandidates: [], isolateWorkspace: false, autoAdvance: true, delaySeconds: null, waitUntil: null, waitUntilTime: null,
      waitTimezone: null, defaultRejectPosition: null, allowAgentEditTask: false, allowAgentSpawnTasks: false,
      allowAgentEditFutureStages: false, hostWeight: null, resourceClaims: [], timeoutSeconds: null, timeoutEscalation: null,
      status: "active", createdAt: created, updatedAt: created,
    } as unknown as TaskStageDto;
    const run: StageRunDto = {
      id: "run_1", taskId: "tsk_1", taskStageId: "stg_1", attempt: 1, kind: "agent", status: "running", driverType: "paseo",
      capabilities: { interactiveChat: true, worktree: true, workspaceFiles: true, terminal: true, toolPermissions: true },
      connectionId: "con_1", paseoAgentId: "agt_1", paseoEndpointGeneration: 4, paseoAgentTitle: "Builder",
      provider: "omp/viate/grok", candidateIndex: 0, fallbackHistory: [], cwd: "/work/app", wakeAt: null, deliverySummary: null,
      deliveredBy: null, lastMessage: null, error: null, startedAt: created, finishedAt: null, updatedAt: created,
      spawnNonce: "nonce", unreconciled: false, autoRejectParked: false, paseoUnreachableAt: null, paseoUnreachableReason: null,
      paseoWorkspaceId: null, usage: null, timeoutEscalatedAt: null, timeoutSnoozedUntil: null, timeoutEscalationCount: 0,
    } as unknown as StageRunDto;
    const payload: DetailPayload = {
      task, acceptanceAction: null, artifacts: [], activity: [], associations: [], dispatches: [], stages: [stage],
      runs: [run], comments: [], attachments: [], links: [], currentWorkspace: null, costSummary: null, stageStopReason: null,
    };
    const timeline = {
      available: true,
      connectionId: "con_1", endpointGeneration: 4, agentId: "agt_1",
      epoch: "ep_1", window: { minSeq: 1, maxSeq: 1, nextSeq: 2 }, startCursor: { epoch: "ep_1", seq: 1 }, endCursor: { epoch: "ep_1", seq: 1 },
      hasOlder: false, hasNewer: false, gap: false, staleCursor: false, reset: false, retirements: [],
      entries: [{ seq: 1, startSeq: 1, sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }], turnId: "t1", kind: "assistant", text: "Live opening line", timestamp: created }],
    };
    const requests: string[] = [];
    api.request = (async (url: string) => {
      requests.push(url);
      if (url.includes("/timeline?")) return timeline;
      return payload;
    }) as typeof api.request;
    vi.stubGlobal("EventSource", class {
      url: string;
      constructor(url: string) { this.url = url; }
      addEventListener() { /* no frames in this wiring test */ }
      removeEventListener() { /* noop */ }
      close() { /* noop */ }
    });
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(
      <LanguageProvider>
        <TaskDetail
          taskId="tsk_1"
          projects={[]}
          connections={[]}
          revision={1}
          onChanged={() => undefined}
          onClose={() => undefined}
          onOpenTask={() => undefined}
        />
      </LanguageProvider>,
    ));
    await vi.waitFor(() => expect(container.querySelector(".comment-composer textarea")).not.toBeNull(), { timeout: 2000, interval: 10 });
    await vi.waitFor(() => expect(container.textContent ?? "").toContain("Live opening line"), { timeout: 2000, interval: 10 });
    expect(container.querySelector(".detail.sheet-paper")?.getAttribute("data-sheet-lens")).toBe("chat");
    expect(container.querySelector(".task-detail-tabs")).toBeNull();
    expect(container.querySelector('input[type="checkbox"]')).toBeNull();
    expect(container.querySelector(".ws-daily-bar .sheet-target-capsule")?.getAttribute("data-target")).toBe("agent");
    expect([...container.querySelectorAll("button")].find((node) => node.textContent?.trim() === "排队")).toBeTruthy();
    expect(container.querySelector('button[aria-label="停止运行"]')).not.toBeNull();
    expect(requests.some((url) => url === "/api/tasks/tsk_1/runs/run_1/timeline?direction=tail&limit=32&wholeTurns=true")).toBe(true);
    // True 3-row paper structure: fixed header, single .sheet-scroll, in-flow full-width .sheet-composer-dock.
    const paperRoot = container.querySelector(".detail.sheet-paper")!;
    expect(paperRoot).not.toBeNull();
    const directClasses = [...paperRoot.children].map((el) => el.className);
    expect(directClasses.some((name) => name.includes("task-detail-heading"))).toBe(true);
    expect(directClasses.some((name) => name.includes("sheet-scroll"))).toBe(true);
    expect(directClasses.some((name) => name.includes("sheet-composer-dock"))).toBe(true);
    expect(paperRoot.querySelector(":scope > .sheet-scroll .comment-composer")).toBeNull();
    expect(paperRoot.querySelector(':scope > .sheet-composer-dock form.comment-composer[data-sheet-compact="true"]')).not.toBeNull();
  });

  it("treats human_only and delay runs as non-interactive even when driver metadata defaults to paseo", () => {
    expect(interactiveCapable(makeRun({ id: "run_h", kind: "human_only", driverType: "paseo", capabilities: { interactiveChat: true } }))).toBe(false);
    expect(interactiveCapable(makeRun({ id: "run_d", kind: "delay", driverType: "paseo", capabilities: { interactiveChat: true } }))).toBe(false);
    expect(interactiveCapable(makeRun({ id: "run_w", kind: "agent", driverType: "webhook", capabilities: { interactiveChat: false } }))).toBe(false);
    expect(interactiveCapable(makeRun({ id: "run_p", kind: "agent", driverType: "paseo", capabilities: { interactiveChat: true } }))).toBe(true);
  });

  it.each(["human_only", "delay"] as const)("hides stream-unavailable and webhook banners on active %s stages", async (stageKind) => {
    const controller = makeController({
      interactive: false, chatRoute: false, streamStatus: "idle", activeRunId: "run_non_agent",
      folds: [{
        stageId: "stg_na", runId: "run_non_agent", name: stageKind, position: 0, status: "active", summary: "", time: "",
        entries: [], unproven: [], hasBinding: false, loading: false, loaded: true, unavailableReason: null,
        needsEarlier: false, hasOlder: false, loadingEarlier: false, expanded: false, sameSession: false,
        onExpand: vi.fn(), onLoadEarlier: vi.fn(),
      }],
    });
    await render(controller, {
      stages: [{ id: "stg_na", kind: stageKind === "delay" ? "human_only" : stageKind, name: stageKind, position: 0, status: "active" }],
      runs: [makeRun({ id: "run_non_agent", taskStageId: "stg_na", kind: stageKind, driverType: "paseo", capabilities: { interactiveChat: true }, paseoAgentId: null, connectionId: null, paseoEndpointGeneration: null })],
    });
    expect(host.querySelector(".active-stage-banner")).toBeNull();
    expect(host.textContent).not.toContain("Webhook 回调驱动");
    expect(host.textContent).not.toContain("等待端点绑定");
  });

  it("hides webhook banner when a non-interactive run is not a real webhook driver", async () => {
    const controller = makeController({
      interactive: false, chatRoute: false, streamStatus: "idle", activeRunId: "run_other",
      folds: [{
        stageId: "stg_other", runId: "run_other", name: "Agent", position: 0, status: "active", summary: "", time: "",
        entries: [], unproven: [], hasBinding: false, loading: false, loaded: true, unavailableReason: null,
        needsEarlier: false, hasOlder: false, loadingEarlier: false, expanded: false, sameSession: false,
        onExpand: vi.fn(), onLoadEarlier: vi.fn(),
      }],
    });
    await render(controller, {
      stages: [{ id: "stg_other", kind: "agent", name: "Agent", position: 0, status: "active" }],
      runs: [makeRun({ id: "run_other", taskStageId: "stg_other", kind: "agent", driverType: "paseo", capabilities: { interactiveChat: false } })],
    });
    expect(host.querySelector(".active-stage-banner")).toBeNull();
    expect(host.textContent).not.toContain("Webhook 回调驱动");
  });

  it("preserves draft text, cross-stage toggle, and follow-up actions when portaled into the paper composer dock", async () => {
    const dock = document.createElement("div");
    dock.className = "sheet-composer-dock";
    document.body.append(dock);
    try {
      const controller = makeController();
      host = document.createElement("div");
      document.body.append(host);
      localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(JSON.stringify({ comment: makeComment("cmt_new") }), { status: 201, headers: { "content-type": "application/json" } })));
      root = createRoot(host);
      await act(async () => root?.render(
        <LanguageProvider>
          <ActivityPanel
            taskId="tsk_1"
            comments={[makeComment("cmt_plain")]}
            stages={[{ id: "stg_a", kind: "agent", name: "Build", position: 0, status: "active" }]}
            runs={[makeRun({ id: "run_a", kind: "agent" })]}
            currentStageId="stg_a"
            onChanged={vi.fn()}
            unified={controller}
            composerPortal
            composerContainer={dock}
          />
        </LanguageProvider>,
      ));
      expect(host.querySelector(".comment-composer")).toBeNull();
      const field = dock.querySelector<HTMLTextAreaElement>('form.comment-composer[data-sheet-compact="true"] textarea')!;
      expect(field).not.toBeNull();
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, "Draft preserved");
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(field.value).toBe("Draft preserved");
      expect(dock.querySelector('input[type="checkbox"]')).toBeNull();
      const capsule = () => dock.querySelector<HTMLButtonElement>(".ws-daily-bar .sheet-target-capsule")!;
      expect(capsule().dataset.target).toBe("agent");
      await act(async () => capsule().click());
      expect(capsule().dataset.target).toBe("note");
      expect(field.value).toBe("Draft preserved");
      const ask = [...host.querySelectorAll<HTMLButtonElement>(".activity-entry button")].find((node) => node.textContent?.trim() === "提问")!;
      await act(async () => ask.click());
      expect(dock.querySelector(".comment-follow-banner")).not.toBeNull();
      expect(capsule().dataset.locked).toBe("true");
      expect(dock.textContent).toContain("Draft preserved");
    } finally {
      dock.remove();
    }
  });
});
