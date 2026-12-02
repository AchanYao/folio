// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { CommentDto } from "../shared/types.js";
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

async function setup(language: "en" | "zh-CN" = "en") {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response("{}"));
  vi.stubGlobal("fetch", fetch);
  const onChanged = vi.fn();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root?.render(<LanguageProvider><ActivityPanel
    taskId={taskId} comments={comments} onChanged={onChanged}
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
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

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
