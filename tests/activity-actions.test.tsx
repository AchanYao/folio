// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { CommentDto, TaskStageDto } from "../shared/types.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { ActivityPanel } from "../client/src/views/detail/activity.js";

const taskId = "tsk_1";
const original = "**Original Markdown**";
const createdAt = "2026-06-01T10:00:00.000Z";
const comments: CommentDto[] = (["human", "agent", "system"] as const).map((actorType) => ({
  id: `cmt_${actorType}`, taskId, stageRunId: null, actorType, actorName: `${actorType} author`, body: original, createdAt,
}));
let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  vi.unstubAllGlobals();
});

type Stage = Pick<TaskStageDto, "id" | "kind" | "name" | "position">;
const stages: Stage[] = [
  { id: "earlier", position: 0, name: "Review", kind: "agent" },
  { id: "human", position: 1, name: "Human", kind: "human_only" },
  { id: "current", position: 2, name: "Review", kind: "agent" },
];

async function setup(language: "en" | "zh-CN" = "en", options: { stages?: Stage[]; readOnly?: boolean; comments?: CommentDto[] } = {}) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response("{}"));
  vi.stubGlobal("fetch", fetch);
  const onChanged = vi.fn();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root?.render(<LanguageProvider><ActivityPanel
    taskId={taskId} comments={options.comments ?? comments} stages={options.stages} readOnly={options.readOnly} onChanged={onChanged}
    activity={[{ id: "act_1", taskId, kind: "delivered", actorType: "agent", actorName: "flow actor", body: "A flow record", createdAt }]}
  /></LanguageProvider>));
  const [human, agent, system, flow] = [...document.querySelectorAll("article")];
  return { human, agent, system, flow, fetch, onChanged };
}

function button(root: ParentNode, name: string) {
  const match = [...root.querySelectorAll("button")].find((el) => (el.getAttribute("aria-label") ?? el.textContent) === name);
  if (!match) throw new Error(`Missing button: ${name}`);
  return match;
}

async function click(el: HTMLButtonElement) {
  await act(async () => el.click());
}

function dialog() {
  const modal = document.querySelector('[role="dialog"]');
  if (!modal) throw new Error("Missing delete dialog");
  return modal;
}

async function changeDraft(textarea: HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(textarea, value);
    textarea.setSelectionRange(value.length, value.length);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function composer() { return document.querySelector<HTMLTextAreaElement>('fieldset > form textarea')!; }
function options() { return [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')]; }
async function key(textarea: HTMLTextAreaElement, value: string) {
  await act(async () => textarea.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true })));
}

it.each([["en", "Post comment"], ["zh-CN", "发送评论"]] as const)("chooses a distinct same-name stage with the keyboard (%s)", async (language, post) => {
  const { fetch } = await setup(language, { stages });
  const textarea = composer();
  await act(async () => textarea.focus());
  await changeDraft(textarea, "Please verify @");
  expect(options().map((option) => option.textContent)).toEqual(["#1Review", "#3Review"]);
  await key(textarea, "ArrowDown");
  await key(textarea, "Enter");
  expect(options()).toHaveLength(0);
  await click(button(document, post));
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ body: "Please verify", notifyStageId: "current", submissionId: expect.any(String) });
});

it("keeps unselected or cleared targets out of the request, including in read-only tasks", async () => {
  const { fetch } = await setup("en", { stages });
  const textarea = composer();
  await act(async () => textarea.focus());
  await changeDraft(textarea, "Please verify @");
  await click(options()[0]!);
  await click(button(document, "Remove stage notification"));
  await changeDraft(textarea, "Please verify @Review");
  await key(textarea, "Escape");
  expect(options()).toHaveLength(0);
  await click(button(document, "Post comment"));
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ body: "Please verify @Review" });
});

it.each([false, true])("keeps @ silent with no eligible stages or a closed task (closed: %s)", async (readOnly) => {
  const { fetch } = await setup("en", { stages: readOnly ? stages : [stages[1]!], readOnly });
  const textarea = composer();
  await act(async () => textarea.focus());
  await changeDraft(textarea, "Note @");
  expect(options()).toHaveLength(0);
  await click(button(document, "Post comment"));
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ body: "Note @" });
});

it.each([
  ["en", { status: "sent" }, "Sent to the Agent session"],
  ["en", { status: "pending", phase: "checking" }, "Checking Agent status"],
  ["zh-CN", { status: "pending", phase: "sending" }, "正在发送至 Agent 会话"],
  ["en", { status: "unknown", reason: "unconfirmed" }, "Check in Paseo"],
  ["zh-CN", { status: "skipped", reason: "archived" }, "Agent 已归档"],
  ["zh-CN", { status: "failed", reason: "rejected" }, "宿主机拒绝"],
] as const)("renders the stored delivery outcome in the timeline (%s, %j)", async (language, result, text) => {
  await setup(language, { comments: [{ ...comments[0]!, notification: { stageId: "earlier", stageName: "Review", stagePosition: 0, ...result } }] });
  expect(document.querySelector("article")?.textContent).toContain(text);
  expect(document.querySelector("article")?.textContent).toContain("Review");
});

it.each([
  ["en", "Edit comment", "Delete comment", "Confirm deletion", "Cancel", "This cannot be undone."],
  ["zh-CN", "编辑评论", "删除评论", "确认删除", "取消", "此操作无法撤销。"],
] as const)("shows separate, localized header actions only for comments (%s)", async (language, edit, remove, confirm, cancel, warning) => {
  const { human, agent, system, flow, fetch } = await setup(language);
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
