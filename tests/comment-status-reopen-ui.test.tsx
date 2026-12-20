// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { CommentDto } from "../shared/dto/collaboration.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { ActivityPanel } from "../client/src/views/detail/activity.js";

const taskId = "tsk_reopen";
let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeComment(overrides: Partial<CommentDto> & { id: string; seq: number }): CommentDto {
  return {
    taskId, ref: `#C${overrides.seq}`, stageRunId: null, actorType: "agent", actorName: "Agent",
    body: "内容", createdAt: "2026-12-19T10:00:00.000Z", kind: "note", status: null, scope: "task",
    scopeStageId: null, summary: "摘要", items: [], parentCommentId: null, targetItemId: null,
    resolvedBy: null, resolvedAt: null, resolvedByCommentId: null, supersededByCommentId: null,
    ...overrides,
  };
}

async function mount(comments: CommentDto[]) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({}));
  vi.stubGlobal("fetch", fetch);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<LanguageProvider><ActivityPanel
    taskId={taskId} comments={comments} stages={[]} commentStageIds={[]} onChanged={vi.fn()}
  /></LanguageProvider>));
  return fetch;
}

async function clickReopen(commentId: string, expandFirst = false) {
  const card = document.querySelector<HTMLElement>(`[data-comment-id="${commentId}"]`)!;
  if (expandFirst) {
    await act(async () => card.querySelector<HTMLElement>(".comment-collapse summary")?.click());
  }
  const btn = [...card.querySelectorAll("button")].find((el) => el.textContent === "重开");
  if (!btn) throw new Error(`Missing reopen button on ${commentId}`);
  await act(async () => btn.click());
}

it("reopens legacy non-todo comments to null and follow-up comments to open (both collapsed and expanded footers)", async () => {
  const comments = [
    makeComment({ id: "c_rev_done", seq: 1, kind: "review", status: "addressed", summary: "历史审查" }),
    makeComment({ id: "c_dec_done", seq: 2, kind: "decision", status: "addressed", summary: "历史决定" }),
    makeComment({ id: "c_note_done", seq: 3, kind: "note", status: "addressed", summary: "历史说明" }),
    makeComment({ id: "c_q_done", seq: 4, kind: "question", status: "addressed", summary: "已答提问" }),
    makeComment({ id: "c_cr_done", seq: 5, kind: "change_request", status: "addressed", summary: "已解决变更" }),
  ];

  const fetch = await mount(comments);
  await clickReopen("c_rev_done", false);
  await clickReopen("c_dec_done", false);
  await clickReopen("c_note_done", true);
  await clickReopen("c_q_done", false);
  await clickReopen("c_cr_done", true);

  const payloads = fetch.mock.calls.map((call) => JSON.parse(String(call[1]?.body)));
  expect(payloads).toEqual([
    { status: null },
    { status: null },
    { status: null },
    { status: "open" },
    { status: "open" },
  ]);
});
