// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { CommentDto, CommentMention } from "../shared/dto/collaboration.js";
import type { TaskStageDto } from "../shared/dto/workflow.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { ActivityPanel } from "../client/src/views/detail/activity.js";

const taskId = "tsk_1";
const original = "**Original Markdown**";
const createdAt = "2026-06-01T10:00:00.000Z";
const comments: CommentDto[] = (["human", "agent", "system"] as const).map((actorType, index) => ({
  id: `cmt_${actorType}`, taskId, seq: index + 1, ref: `#C${index + 1}`, stageRunId: null, actorType, actorName: `${actorType} author`, body: original, createdAt,
  kind: "note", status: null, scope: "task", scopeStageId: null, summary: original, items: [], parentCommentId: null, targetItemId: null,
  resolvedBy: null, resolvedAt: null, resolvedByCommentId: null, supersededByCommentId: null,
}));
let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Stage = Pick<TaskStageDto, "id" | "kind" | "name" | "position">;
const stages: Stage[] = [
  { id: "earlier", position: 0, name: "Review", kind: "agent" },
  { id: "human", position: 1, name: "Human", kind: "human_only" },
  { id: "current", position: 2, name: "Review", kind: "agent" },
  { id: "unbound", position: 3, name: "Unbound", kind: "agent" },
];

async function setup(language: "en" | "zh-CN" = "en", options: {
  stages?: Stage[];
  readOnly?: boolean;
  comments?: CommentDto[];
  commentStageIds?: string[];
  activity?: boolean;
} = {}) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response("{}"));
  vi.stubGlobal("fetch", fetch);
  const onChanged = vi.fn();
  const host = document.createElement("div");
  host.className = "content";
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<LanguageProvider><ActivityPanel
    taskId={taskId} comments={options.comments ?? comments} stages={options.stages ?? stages}
    commentStageIds={options.commentStageIds} readOnly={options.readOnly} onChanged={onChanged}
    activity={options.activity === false ? [] : [{ id: "act_1", taskId, kind: "delivered", actorType: "agent", actorName: "flow actor", body: "A flow record", createdAt }]}
  /></LanguageProvider>));
  const [human, agent, system] = [...document.querySelectorAll<HTMLElement>("article.activity-entry")];
  return { human: human!, agent: agent!, system: system!, fetch, onChanged };
}

function button(root: ParentNode, name: string) {
  const match = [...root.querySelectorAll("button")].find((el) => (el.getAttribute("aria-label") ?? el.textContent) === name);
  if (!match) throw new Error(`Missing button: ${name}`);
  return match;
}

async function click(el: HTMLElement) {
  await act(async () => el.click());
}

function dialog() {
  const modal = document.querySelector('[role="dialog"]');
  if (!modal) throw new Error("Missing delete dialog");
  return modal;
}

async function changeDraft(textarea: HTMLTextAreaElement, value: string, caret = value.length) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(textarea, value);
    textarea.setSelectionRange(caret, caret);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function composer() { return document.querySelector<HTMLTextAreaElement>("fieldset > form textarea")!; }
function stageOptions() { return [...document.querySelectorAll<HTMLButtonElement>('[role="option"][data-stage-id]')]; }
function allOption() { return document.querySelector<HTMLButtonElement>('[role="option"][data-action="all"]'); }
function composedMentions() { return [...document.querySelectorAll<HTMLElement>(".comment-mention-overlay [data-stage-id]")]; }
function feed() { return document.querySelector<HTMLElement>(".activity")!; }
async function selectRange(textarea: HTMLTextAreaElement, start: number, end: number) {
  await act(async () => textarea.setSelectionRange(start, end));
}
async function key(textarea: HTMLTextAreaElement, value: string, init: KeyboardEventInit & { isComposing?: boolean } = {}) {
  const event = new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true, ...init });
  if (init.isComposing) Object.defineProperty(event, "isComposing", { value: true });
  await act(async () => textarea.dispatchEvent(event));
  return event;
}

it.each([["en", "Post comment"], ["zh-CN", "发送评论"]] as const)("inserts an inline mention for the keyboard-selected same-name stage (%s)", async (language, post) => {
  const { fetch } = await setup(language, { commentStageIds: ["earlier", "current"] });
  const textarea = composer();
  await act(async () => textarea.focus());
  await changeDraft(textarea, "Please verify @");
  expect(stageOptions().map((option) => option.textContent)).toEqual(["#1Review", "#3Review"]);
  expect(allOption()).not.toBeNull();
  await key(textarea, "ArrowDown");
  await key(textarea, "Enter");
  expect(stageOptions()).toHaveLength(0);
  expect(textarea.value).toBe("Please verify @#3 Review");
  expect(composedMentions().map((mention) => [mention.dataset.stageId, mention.dataset.start, mention.dataset.end, mention.textContent]))
    .toEqual([["current", "14", "24", "@#3 Review"]]);
  expect(document.querySelector(".comment-targets")).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  await click(button(document, post));
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
    body: "Please verify @#3 Review",
    notifyStageIds: ["current"],
    mentions: [{ stageId: "current", label: "@#3 Review", start: 14, end: 24 }],
    submissionId: expect.any(String),
  });
});

it("inserts every eligible Agent stage inline and removes one mention atomically at the caret", async () => {
  const { fetch } = await setup("en", { commentStageIds: ["earlier", "current"] });
  const textarea = composer();
  await act(async () => textarea.focus());
  await changeDraft(textarea, "Roll out @");
  expect(stageOptions().map((option) => option.dataset.stageId)).toEqual(["earlier", "current"]);
  await click(allOption()!);
  expect(textarea.value).toBe("Roll out @#1 Review @#3 Review");
  expect(composedMentions().map((mention) => [mention.dataset.stageId, mention.dataset.start, mention.dataset.end]))
    .toEqual([["earlier", "9", "19"], ["current", "20", "30"]]);

  await selectRange(textarea, 19, 19);
  await key(textarea, "Backspace");
  expect(textarea.value).toBe("Roll out @#3 Review");
  expect(composedMentions().map((mention) => [mention.dataset.stageId, mention.dataset.start, mention.dataset.end]))
    .toEqual([["current", "9", "19"]]);
  await click(button(document, "Post comment"));
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
    body: "Roll out @#3 Review",
    notifyStageIds: ["current"],
    mentions: [{ stageId: "current", label: "@#3 Review", start: 9, end: 19 }],
    submissionId: expect.any(String),
  });
});

it("shifts mention offsets for edits before the label and drops a label edited through", async () => {
  await setup("en", { commentStageIds: ["earlier"] });
  const textarea = composer();
  await act(async () => textarea.focus());
  await changeDraft(textarea, "Note @");
  await click(stageOptions()[0]!);
  expect(textarea.value).toBe("Note @#1 Review");
  expect(composedMentions()[0]?.dataset.start).toBe("5");

  await changeDraft(textarea, "Very Note @#1 Review");
  expect(composedMentions().map((mention) => [mention.dataset.start, mention.dataset.end])).toEqual([["10", "20"]]);

  await changeDraft(textarea, "Note @#1 Review");
  expect(composedMentions().map((mention) => [mention.dataset.start, mention.dataset.end])).toEqual([["5", "15"]]);

  await changeDraft(textarea, "Note @#1");
  expect(textarea.value).toBe("Note ");
  expect(composedMentions()).toHaveLength(0);
});

it.each([
  ["word deletion", "Review @#1  @#3 Review done", 11, "Review  @#3 Review done", 7],
  ["selection replacement", "Review @#1 ReX @#3 Review done", 14, "Review X @#3 Review done", 8],
] as const)("keeps only the untouched target after native %s", async (_kind, changed, caret, expected, finalCaret) => {
  const { fetch } = await setup("en", { commentStageIds: ["earlier", "current"] });
  const field = composer();
  await changeDraft(field, "Review @ done", 8);
  await click(allOption()!);
  await changeDraft(field, changed, caret);
  expect(field.value).toBe(expected);
  expect(field.selectionStart).toBe(finalCaret);
  expect(composedMentions().map((node) => node.dataset.stageId)).toEqual(["current"]);
  await click(button(document, "Post comment"));
  const start = expected.indexOf("@#3");
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
    body: expected, notifyStageIds: ["current"], submissionId: expect.any(String),
    mentions: [{ stageId: "current", label: "@#3 Review", start, end: start + 10 }],
  });
});

it("cuts the entire selected mention as plain text and leaves another target intact", async () => {
  await setup("en", { commentStageIds: ["earlier", "current"] });
  const field = composer();
  await changeDraft(field, "Review @ done", 8);
  await click(allOption()!);
  await selectRange(field, 14, 17);
  const clipboard = new DataTransfer();
  const cut = new ClipboardEvent("cut", { clipboardData: clipboard, bubbles: true, cancelable: true });
  await act(async () => field.dispatchEvent(cut));
  expect(clipboard.getData("text/plain")).toBe("@#1 Review");
  expect(field.value).toBe("Review  @#3 Review done");
  expect(composedMentions().map((node) => node.dataset.stageId)).toEqual(["current"]);
});

it("keeps replacement text that shares the first character of an atomic label", async () => {
  await setup("en", { commentStageIds: ["earlier", "current"] });
  const field = composer();
  await changeDraft(field, "Review @ done", 8);
  await click(allOption()!);
  await selectRange(field, 14, 17);
  await act(async () => field.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertText", data: "@", bubbles: true, cancelable: true })));
  expect([field.selectionStart, field.selectionEnd]).toEqual([7, 17]);
  await changeDraft(field, "Review @ @#3 Review done", 8);
  expect(field.value).toBe("Review @ @#3 Review done");
  expect(composedMentions().map((node) => node.dataset.stageId)).toEqual(["current"]);
});

it("keeps the selected mention when a manual @ is typed and removed at its start", async () => {
  const { fetch } = await setup("en", { commentStageIds: ["earlier", "current"] });
  const field = composer();
  await changeDraft(field, "Note @");
  await click(stageOptions()[0]!);
  await selectRange(field, 5, 5);
  await changeDraft(field, "Note @@#1 Review", 6);
  expect(composedMentions()[0]?.dataset.start).toBe("6");
  await changeDraft(field, "Note @#1 Review", 5);
  await click(button(document, "Post comment"));
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
    body: "Note @#1 Review", notifyStageIds: ["earlier"], submissionId: expect.any(String),
    mentions: [{ stageId: "earlier", label: "@#1 Review", start: 5, end: 15 }],
  });
});

it("deletes an entire mention on a native mobile-style beforeinput deletion", async () => {
  await setup("en", { commentStageIds: ["earlier"] });
  const field = composer();
  await changeDraft(field, "Note @");
  await click(stageOptions()[0]!);
  await selectRange(field, field.value.length, field.value.length);
  const deletion = new InputEvent("beforeinput", { inputType: "deleteContentBackward", bubbles: true, cancelable: true });
  await act(async () => field.dispatchEvent(deletion));
  expect(deletion.defaultPrevented).toBe(true);
  expect(field.value).toBe("Note");
  expect(composedMentions()).toHaveLength(0);
});

it("trims the submitted body and rebases mention offsets onto it", async () => {
  const { fetch } = await setup("en", { commentStageIds: ["earlier"] });
  const textarea = composer();
  await act(async () => textarea.focus());
  await changeDraft(textarea, "  Note @");
  await click(stageOptions()[0]!);
  await changeDraft(textarea, `  ${textarea.value}`);
  await changeDraft(textarea, `${textarea.value}  `);
  expect(composedMentions().map((mention) => [mention.dataset.start, mention.dataset.end])).toEqual([["9", "19"]]);
  await click(button(document, "Post comment"));
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
    body: "Note @#1 Review",
    notifyStageIds: ["earlier"],
    mentions: [{ stageId: "earlier", label: "@#1 Review", start: 5, end: 15 }],
    submissionId: expect.any(String),
  });
});

it("never turns hand-typed mention text into a notification", async () => {
  const { fetch } = await setup("en", { commentStageIds: ["earlier"] });
  const textarea = composer();
  await act(async () => textarea.focus());
  await changeDraft(textarea, "Ping @#1 Review manually");
  expect(stageOptions()).toHaveLength(0);
  expect(composedMentions()).toHaveLength(0);
  await click(button(document, "Post comment"));
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ body: "Ping @#1 Review manually", submissionId: expect.any(String) });
});

it("renders stored mention ranges in the saved comment", async () => {
  const mentions: CommentMention[] = [{ stageId: "earlier", label: "@#1 Review", start: 3, end: 13 }];
  await setup("en", { comments: [{ ...comments[0]!, body: "Hi @#1 Review", mentions }] });
  const highlighted = [...document.querySelectorAll<HTMLElement>(".activity-markdown [data-stage-id]")];
  expect(highlighted.map((mention) => [mention.dataset.stageId, mention.dataset.start, mention.dataset.end, mention.textContent]))
    .toEqual([["earlier", "3", "13", "@#1 Review"]]);
});

it("keeps @ silent with no eligible stages and hides the composer on a closed task", async () => {
  const open = await setup("en", { stages: [stages[1]!] });
  const textarea = composer();
  await act(async () => textarea.focus());
  await changeDraft(textarea, "Note @");
  expect(stageOptions()).toHaveLength(0);
  expect(allOption()).toBeNull();
  await click(button(document, "Post comment"));
  expect(JSON.parse(String(open.fetch.mock.calls[0]?.[1]?.body))).toEqual({ body: "Note @", submissionId: expect.any(String) });

  await act(async () => root?.unmount());
  document.body.replaceChildren();
  await setup("en", { readOnly: true, commentStageIds: ["earlier", "current"] });
  expect(document.querySelector("fieldset.activity-panel")?.getAttribute("data-read-only")).toBe("true");
  expect(document.querySelector(".comment-composer")).toBeNull();
  expect(document.querySelector("fieldset > form textarea")).toBeNull();
  expect(document.querySelectorAll(".activity button[aria-label='Edit comment'], .activity button[aria-label='Delete comment']")).toHaveLength(0);
  expect(document.querySelector(".activity")?.textContent).toContain("human author");
  expect(document.querySelector(".activity")?.textContent).toContain("Original Markdown");
});

it.each([
  ["en", { status: "sent" }, "Sent to the Agent session"],
  ["en", { status: "pending", phase: "checking" }, "Checking Agent status"],
  ["zh-CN", { status: "pending", phase: "sending" }, "正在发送至 Agent 会话"],
  ["en", { status: "unknown", reason: "unconfirmed" }, "Check in Paseo"],
  ["zh-CN", { status: "skipped", reason: "archived" }, "Agent 已归档"],
  ["zh-CN", { status: "failed", reason: "rejected" }, "宿主机拒绝"],
] as const)("renders the stored delivery outcome in the timeline (%s, %j)", async (language, result, text) => {
  await setup(language, { comments: [{ ...comments[0]!, notifications: [{ stageId: "earlier", stageName: "Review", stagePosition: 0, ...result }] }] });
  expect(document.querySelector("article.activity-entry")?.textContent).toContain(text);
  expect(document.querySelector("article.activity-entry")?.textContent).toContain("Review");
});

it("renders one receipt row per notified stage", async () => {
  await setup("en", {
    comments: [{
      ...comments[0]!,
      notifications: [
        { stageId: "earlier", stageName: "Review", stagePosition: 0, status: "sent" },
        { stageId: "current", stageName: "Review", stagePosition: 2, status: "skipped", reason: "archived" },
      ],
    }],
  });
  const rows = [...document.querySelectorAll<HTMLElement>(".comment-notification")];
  expect(rows.map((row) => [row.dataset.stageId, row.dataset.status])).toEqual([["earlier", "sent"], ["current", "skipped"]]);
  expect(rows.map((row) => row.textContent)).toEqual([
    "#1 Review · Sent to the Agent session",
    "#3 Review · Not sent: the Agent is archived.",
  ]);
});

it("groups consecutive comments by the same author inside a short window in one left-aligned timeline", async () => {
  const at = (minutes: number) => new Date(Date.UTC(2026, 5, 1, 10, minutes)).toISOString();
  const grouped: CommentDto[] = [
    { ...comments[0]!, id: "c1", body: "first", createdAt: at(0) },
    { ...comments[0]!, id: "c2", body: "second", createdAt: at(1) },
    { ...comments[0]!, id: "c3", body: "much later", createdAt: at(12) },
    { ...comments[1]!, id: "c4", body: "agent reply", createdAt: at(13) },
    { ...comments[2]!, id: "c5", body: "system reply", createdAt: at(13) },
  ];
  await setup("en", { comments: grouped, activity: false });
  const groups = [...document.querySelectorAll<HTMLElement>(".activity-group")];
  expect(groups).toHaveLength(4);
  expect(groups.map((group) => group.dataset.actorKind)).toEqual(["human", "human", "agent", "system"]);
  expect(groups.every((group) => group.dataset.align === undefined)).toBe(true);
  expect(groups.map((group) => group.querySelectorAll("article.activity-entry").length)).toEqual([2, 1, 1, 1]);
  expect(document.querySelectorAll(".comment-meta")).toHaveLength(4);
  expect(document.querySelectorAll('article.activity-entry[data-first-in-group="true"]')).toHaveLength(4);
  expect(document.querySelectorAll('article.activity-entry[data-first-in-group="false"]')).toHaveLength(1);
  const entries = [...document.querySelectorAll<HTMLElement>("article.activity-entry")].map((entry) => entry.dataset.commentId);
  expect(entries).toEqual(["c1", "c2", "c3", "c4", "c5"]);
  const text = feed().textContent ?? "";
  expect(text.match(/human author/g)).toHaveLength(2);
  expect(text.match(/agent author/g)).toHaveLength(1);
  expect(text.match(/system author/g)).toHaveLength(1);
  expect(text).toContain("first");
  expect(text).toContain("second");
});

it("keeps workflow rows as lightweight left-aligned entries outside comment groups", async () => {
  await setup("en", { comments: [comments[0]!] });
  const flow = document.querySelector<HTMLElement>(".activity-flow")!;
  expect(flow.dataset.align).toBeUndefined();
  expect(flow.dataset.actorKind).toBe("agent");
  expect(flow.textContent).toContain("flow actor · Workflow");
  expect(flow.querySelector("article, .activity-entry")).toBeNull();
  expect(flow.closest(".activity-group")).toBeNull();
});

it("sends plain comments with a stable submission id and never adds stage ids", async () => {
  const { fetch } = await setup("en", { commentStageIds: ["earlier", "current"] });
  fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "network down" } }), { status: 500 }));
  const textarea = composer();
  await act(async () => textarea.focus());
  await changeDraft(textarea, "Plain note");
  await click(button(document, "Post comment"));
  await vi.waitFor(() => expect(document.querySelector(".note.bad")?.textContent).toContain("network down"));
  const first = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
  expect(first).toEqual({ body: "Plain note", submissionId: expect.any(String) });
  expect(first).not.toHaveProperty("notifyStageIds");

  await click(button(document, "Post comment"));
  const second = JSON.parse(String(fetch.mock.calls[1]?.[1]?.body));
  expect(second).toEqual({ body: "Plain note", submissionId: first.submissionId });

  await changeDraft(textarea, "Plain note edited");
  await click(button(document, "Post comment"));
  const third = JSON.parse(String(fetch.mock.calls[2]?.[1]?.body));
  expect(third.body).toBe("Plain note edited");
  expect(third.submissionId).not.toBe(first.submissionId);
});

it("sends through the keyboard but leaves Shift+Enter and IME composition alone", async () => {
  const { fetch } = await setup("en", { commentStageIds: ["earlier"] });
  const textarea = composer();
  await act(async () => textarea.focus());
  await changeDraft(textarea, "Line");

  const shifted = await key(textarea, "Enter", { shiftKey: true });
  expect(shifted.defaultPrevented).toBe(false);
  expect(fetch).not.toHaveBeenCalled();

  await key(textarea, "Enter", { isComposing: true });
  expect(fetch).not.toHaveBeenCalled();

  const enter = await key(textarea, "Enter");
  expect(enter.defaultPrevented).toBe(true);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ body: "Line", submissionId: expect.any(String) });
});

it("keeps the workflow-only filter and draft when posting fails", async () => {
  const { fetch, onChanged } = await setup();
  await click(button(document, "Workflow activity"));
  fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "Post failed" } }), { status: 500 }));
  await changeDraft(composer(), "Keep this draft");
  await click(button(document, "Post comment"));
  expect(button(document, "Workflow activity").getAttribute("aria-pressed")).toBe("true");
  expect(feed().textContent).toContain("A flow record");
  expect(feed().textContent).not.toContain("Original Markdown");
  expect(composer().value).toBe("Keep this draft");
  expect(document.querySelector(".note.bad")?.textContent).toContain("Post failed");
  expect(onChanged).not.toHaveBeenCalled();
});

it("keeps the timeline in the outer scroll flow and reveals sent comments", async () => {
  const height = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(1200);
  const bulk = Array.from({ length: 60 }, (_, index) => ({ ...comments[0]!, id: `bulk_${index}`, createdAt: new Date(Date.UTC(2026, 5, 1, 10, 0, index)).toISOString() }));
  const { fetch } = await setup("en", { comments: bulk });
  height.mockRestore();
  const outer = document.querySelector<HTMLElement>(".content")!;
  expect(outer.scrollTop).toBe(0);
  expect(feed().scrollTop).toBe(0);
  outer.scrollTop = 40;
  expect(feed().getAttribute("tabindex")).toBeNull();
  expect(composer().closest(".activity")).toBeNull();

  const revealed: HTMLElement[] = [];
  const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) { revealed[0] = this as HTMLElement; });
  fetch.mockResolvedValueOnce(Response.json({ comment: { id: "cmt_new" } }));
  const textarea = composer();
  await act(async () => textarea.focus());
  await changeDraft(textarea, "Newest");
  await click(button(document, "Post comment"));
  const posted = { ...bulk[0]!, id: "cmt_new", body: "Newest", createdAt: new Date(Date.UTC(2026, 5, 1, 11)).toISOString() };
  await act(async () => root?.render(<LanguageProvider><ActivityPanel
    taskId={taskId} comments={[...bulk, posted]} activity={[]} onChanged={() => undefined}
  /></LanguageProvider>));
  await vi.waitFor(() => expect(scroll).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" }));
  expect(revealed[0]?.dataset.commentId).toBe("cmt_new");
  expect(feed().scrollTop).toBe(0);
  scroll.mockRestore();
});

it("centers the revealed comment when posting from the workflow-only filter", async () => {
  await setup("en");
  await click(button(document, "Workflow activity"));
  const revealed: HTMLElement[] = [];
  const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) { revealed[0] = this as HTMLElement; });
  const fetch = globalThis.fetch as ReturnType<typeof vi.fn>;
  fetch.mockResolvedValueOnce(Response.json({ comment: { id: "cmt_human" } }));
  await changeDraft(composer(), "From flow");
  await click(button(document, "Post comment"));
  await vi.waitFor(() => expect(scroll).toHaveBeenCalledWith({ block: "center", inline: "nearest" }));
  expect(button(document, "All").getAttribute("aria-pressed")).toBe("true");
  expect(revealed[0]?.dataset.commentId).toBe("cmt_human");
  scroll.mockRestore();
});

it.each([
  ["en", "Edit comment", "Delete comment", "Confirm deletion", "Cancel", "This cannot be undone."],
  ["zh-CN", "编辑评论", "删除评论", "确认删除", "取消", "此操作无法撤销。"],
] as const)("shows separate, localized header actions only for comments (%s)", async (language, edit, remove, confirm, cancel, warning) => {
  const { human, agent, system, fetch } = await setup(language);
  const flow = document.querySelector<HTMLElement>(".activity-flow")!;
  for (const row of [human, agent, system]) {
    const head = row.querySelector("header")!;
    const group = head.querySelector('[role="group"]')!;
    expect(head.compareDocumentPosition(row.querySelector("strong")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(group.textContent).not.toContain("author");
    for (const name of [edit, remove]) {
      const action = button(group, name);
      expect(action.getAttribute("aria-label")).toBe(name);
      expect(action.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
      await act(async () => action.focus());
      expect(document.querySelector(".comment-action-hint")?.textContent).toBe(name);
      await act(async () => action.blur());
    }
  }
  expect(flow.querySelector("button")).toBeNull();
  await click(button(agent, remove));
  expect(fetch).not.toHaveBeenCalled();
  expect(dialog().querySelector("h2")?.textContent).toBe(remove);
  expect(dialog().textContent).toContain(warning);
  expect(dialog().textContent).toContain("agent author");
  expect(button(dialog(), confirm).disabled).toBe(false);
  expect(document.activeElement).toBe(button(dialog(), cancel));
});

it("preserves the active Markdown draft while cancelling another comment's deletion, and saves only the edited comment", async () => {
  const { human, agent, fetch, onChanged } = await setup();
  await click(button(human, "Edit comment"));
  expect(human.querySelector("header button")).toBeNull();
  const draft = human.querySelector("textarea")!;
  expect(draft.value).toBe(original);
  await changeDraft(draft, "**Unsaved draft**");
  const trigger = button(agent, "Delete comment");
  await click(trigger);
  await click(button(dialog(), "Cancel"));
  await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(draft.value).toBe("**Unsaved draft**");
  await click(button(human, "Cancel"));
  expect(fetch).not.toHaveBeenCalled();
  expect(human.querySelector("strong")?.textContent).toBe("Original Markdown");
  await click(button(human, "Edit comment"));
  await changeDraft(human.querySelector("textarea")!, "Abandoned draft");
  await click(button(agent, "Edit comment"));
  expect(human.querySelector("textarea")).toBeNull();
  const otherDraft = agent.querySelector("textarea")!;
  expect(otherDraft.value).toBe(original);
  await changeDraft(otherDraft, "**Saved Markdown**");
  await click(button(agent, "Save"));
  expect(fetch).toHaveBeenCalledExactlyOnceWith(`/api/tasks/${taskId}/comments/cmt_agent`, expect.objectContaining({
    method: "PATCH", body: JSON.stringify({ body: "**Saved Markdown**" }),
  }));
  expect(onChanged).toHaveBeenCalledOnce();
  expect(agent.querySelector("textarea")).toBeNull();
  expect(button(agent, "Edit comment")).not.toBeNull();
});

it("blocks duplicate deletes, keeps a failed confirmation usable, and refreshes only after success", async () => {
  const { agent, fetch, onChanged } = await setup();
  let finish!: (response: Response) => void;
  fetch.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  await click(button(agent, "Delete comment"));
  const confirm = button(dialog(), "Confirm deletion");
  await act(async () => { confirm.click(); confirm.click(); });
  expect(confirm.disabled).toBe(true);
  expect(fetch).toHaveBeenCalledExactlyOnceWith(`/api/tasks/${taskId}/comments/cmt_agent`, expect.objectContaining({ method: "DELETE" }));
  expect(onChanged).not.toHaveBeenCalled();
  await act(async () => finish(new Response(JSON.stringify({ error: { message: "Deletion rejected" } }), { status: 500 })));
  expect(dialog().querySelector('[role="alert"]')?.textContent).toBe("Deletion rejected");
  expect(agent.isConnected).toBe(true);
  expect(button(dialog(), "Cancel").disabled).toBe(false);
  await click(button(dialog(), "Confirm deletion"));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenLastCalledWith(`/api/tasks/${taskId}/comments/cmt_agent`, expect.objectContaining({ method: "DELETE" }));
  expect(onChanged).toHaveBeenCalledOnce();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
