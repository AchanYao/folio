// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { CommentDto } from "../shared/dto/collaboration.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { ActivityPanel } from "../client/src/views/detail/activity.js";

const taskId = "tsk_1";
let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

let seq = 0;
function comment(overrides: Partial<CommentDto> & { id?: string; body?: string } = {}): CommentDto {
  seq += 1;
  const id = overrides.id ?? `cmt_${seq}`;
  const body = overrides.body ?? "正文";
  return {
    id, taskId, seq, ref: `#C${seq}`, stageRunId: null, actorType: "human", actorName: "Owner",
    body, createdAt: "2026-06-01T10:00:00.000Z", kind: "note", status: null, scope: "task", scopeStageId: null,
    summary: body.slice(0, 200), items: [], parentCommentId: null, targetItemId: null,
    resolvedBy: null, resolvedAt: null, resolvedByCommentId: null, supersededByCommentId: null,
    ...overrides,
  };
}

async function setup(comments: CommentDto[], options: { readOnly?: boolean } = {}) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({}));
  vi.stubGlobal("fetch", fetch);
  const onChanged = vi.fn();
  const host = document.createElement("div");
  host.className = "content";
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<LanguageProvider><ActivityPanel
    taskId={taskId} comments={comments} activity={[]} stages={[
      { id: "stg_1", name: "实现", kind: "agent", position: 0 },
      { id: "stg_2", name: "复核", kind: "agent", position: 1 },
    ]} commentStageIds={["stg_1"]} readOnly={options.readOnly} onChanged={onChanged}
  /></LanguageProvider>));
  return { host, fetch, onChanged };
}

async function click(el: Element | null | undefined) {
  if (!el) throw new Error("Missing element");
  await act(async () => (el as HTMLElement).click());
}

async function changeTextarea(textarea: HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function buttonByText(scope: ParentNode, text: string) {
  return [...scope.querySelectorAll("button")].find((button) => button.textContent === text || button.getAttribute("aria-label") === text);
}

it("renders semantic cards with refs and badges, collapses long or closed comments and expands on demand", async () => {
  const longBody = "这是一段很长的评论正文。".repeat(30);
  const short = comment({ id: "c_short", body: "短评论全文直接展示" });
  const long = comment({ id: "c_long", body: longBody, summary: "长评结论", createdAt: "2026-06-01T10:01:00.000Z" });
  const addressed = comment({
    id: "c_done", body: "已完成的提问", kind: "question", status: "addressed", summary: "已解决结论",
    createdAt: "2026-06-01T10:02:00.000Z",
  });
  const decision = comment({
    id: "c_dec", body: "决定采用方案 A", kind: "decision", summary: "决定摘要", scope: "stage", scopeStageId: "stg_1",
    createdAt: "2026-06-01T10:03:00.000Z",
  });
  const superseded = comment({
    id: "c_old", body: "旧决定", kind: "decision", status: "superseded", summary: "旧决定摘要",
    createdAt: "2026-06-01T11:00:00.000Z",
  });
  await setup([short, long, addressed, decision, superseded]);
  expect(document.querySelector(".activity-open-queue")).toBeNull();

  const shortCard = document.querySelector<HTMLElement>('[data-comment-id="c_short"]')!;
  expect(shortCard.textContent).toContain("短评论全文直接展示");
  expect(shortCard.querySelector(".comment-collapse")).toBeNull();
  expect(shortCard.querySelector(".comment-ref")?.textContent).toMatch(/^#C\d+$/);

  const longCard = document.querySelector<HTMLElement>('[data-comment-id="c_long"]')!;
  expect(longCard.textContent).toContain("长评结论");
  expect(longCard.textContent).not.toContain(longBody);
  await click(longCard.querySelector(".comment-collapse summary"));
  expect(longCard.textContent).toContain(longBody);
  await click(longCard.querySelector(".comment-collapse summary"));
  expect(longCard.textContent).not.toContain(longBody);

  const addressedCard = document.querySelector<HTMLElement>('[data-comment-id="c_done"]')!;
  expect(addressedCard.textContent).toContain("已解决结论");
  expect(addressedCard.textContent).not.toContain("已完成的提问正文");
  expect(addressedCard.querySelector('[data-tone="success"]')?.textContent).toBe("已解决");

  const decisionCard = document.querySelector<HTMLElement>('[data-comment-id="c_dec"]')!;
  expect(decisionCard.querySelector('[data-tone="primary"]')?.textContent).toBe("决定");
  expect(decisionCard.textContent).toContain("阶段：实现");

  const oldCard = document.querySelector<HTMLElement>('[data-comment-id="c_old"]')!;
  expect([...oldCard.querySelectorAll('[data-tone="neutral"]')].some((el) => el.textContent === "已替代")).toBe(true);
});

it("shows an aggregate open bar that locates hidden comments and items across the window", async () => {
  const comments: CommentDto[] = [];
  for (let index = 0; index < 25; index += 1) {
    comments.push(comment({
      id: `c_${index}`, seq: index + 1, ref: `#C${index + 1}`, body: `记录 ${index}`,
      createdAt: new Date(Date.UTC(2026, 5, 1, 10, 0, index)).toISOString(),
      ...(index === 0 ? { kind: "question" as const, status: "open" as const, summary: "最早未闭环" } : {}),
    }));
  }
  comments[24] = comment({
    id: "c_24", seq: 25, ref: "#C25", body: "有两条目", kind: "review", summary: "条目评论",
    createdAt: new Date(Date.UTC(2026, 5, 1, 10, 0, 24)).toISOString(),
    items: [
      { id: "1", text: "开放条目", kind: "question", status: "open", resolvedBy: null, resolvedAt: null, resolvedByCommentId: null },
      { id: "2", text: "已解决条目", kind: "note", status: "addressed", resolvedBy: "Owner", resolvedAt: null, resolvedByCommentId: null },
    ],
  });
  const { host } = await setup(comments);
  expect(document.querySelectorAll("article.activity-entry")).toHaveLength(20);
  expect(document.querySelector('[data-comment-id="c_0"]')).toBeNull();

  const queue = document.querySelector<HTMLElement>(".activity-open-queue")!;
  expect(queue).not.toBeNull();
  expect(queue.querySelector(".comment-open-count")?.textContent).toBe("2");
  await click(queue.querySelector("summary"));
  const entries = [...queue.querySelectorAll<HTMLButtonElement>(".open-queue-item")];
  expect(entries.map((entry) => entry.textContent)).toEqual([
    expect.stringContaining("最早未闭环"),
    expect.stringContaining("开放条目"),
  ]);
  const scrolled: HTMLElement[] = [];
  const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) { scrolled.push(this as HTMLElement); });

  await click(entries[0]);
  expect(host.querySelector('[data-comment-id="c_0"]')).not.toBeNull();
  expect(document.querySelectorAll("article.activity-entry")).toHaveLength(25);
  expect(scrolled.at(-1)?.dataset.commentId).toBe("c_0");
  expect(document.querySelector('[data-comment-id="c_0"]')?.getAttribute("data-highlight")).toBe("true");

  await click(entries[1]);
  const item = document.querySelector<HTMLElement>('[data-comment-item="c_24:1"]');
  expect(item).not.toBeNull();
  expect(scrolled.at(-1)).toBe(item);
  expect(item?.getAttribute("data-highlight")).toBe("true");
  scroll.mockRestore();
});

it("starts follow-ups from comments/items, posts structured payloads and patches resolution state", async () => {
  const parent = comment({
    id: "c_parent", seq: 1, ref: "#C1", body: "存在两个问题", kind: "change_request", status: "open",
    summary: "两个问题开头的结论", createdAt: "2026-06-01T10:00:00.000Z",
    items: [
      { id: "1", text: "问题一", kind: "question", status: "open", resolvedBy: null, resolvedAt: null, resolvedByCommentId: null },
      { id: "2", text: "问题二", kind: "change_request", status: "open", resolvedBy: null, resolvedAt: null, resolvedByCommentId: null },
    ],
  });
  const decision = comment({
    id: "c_dec", seq: 2, ref: "#C2", body: "旧决定正文", kind: "decision", summary: "旧决定",
    createdAt: "2026-06-01T10:01:00.000Z",
  });
  const orphanFollow = comment({
    id: "c_orphan", seq: 3, ref: "#C3", body: "跟进已删除评论", parentCommentId: "cmt_missing", targetItemId: "1",
    createdAt: "2026-06-01T10:02:00.000Z",
  });
  const { fetch, onChanged } = await setup([parent, decision, orphanFollow]);
  expect(document.querySelector('[data-comment-id="c_orphan"]')?.textContent).toContain("跟进的原评论已删除");

  const parentCard = document.querySelector<HTMLElement>('[data-comment-id="c_parent"]')!;
  const itemOne = parentCard.querySelector<HTMLElement>('[data-comment-item="c_parent:1"]')!;
  await click(buttonByText(itemOne, "要求修改"));
  expect(document.querySelector(".comment-follow-banner")?.textContent).toContain("正在跟进 #C1.1");
  expect(document.querySelector<HTMLSelectElement>('.comment-intent-field select')?.value).toBe("change_request");

  const textarea = document.querySelector<HTMLTextAreaElement>("fieldset > form textarea")!;
  await changeTextarea(textarea, "请修改问题一");
  fetch.mockResolvedValueOnce(Response.json({ comment: { id: "c_new", notifications: [] } }));
  await click(buttonByText(document, "发送评论"));
  const sent = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
  expect(sent).toMatchObject({
    body: "请修改问题一", kind: "change_request", parentCommentId: "c_parent", targetItemId: "1", submissionId: expect.any(String),
  });
  expect(document.querySelector(".comment-follow-banner")).toBeNull();
  await vi.waitFor(() => expect(onChanged).toHaveBeenCalled());

  fetch.mockResolvedValue(Response.json({ comment: parent }));
  await click(buttonByText(itemOne, "核销"));
  expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({ itemUpdates: [{ itemId: "1", status: "addressed" }] });

  const decisionCard = document.querySelector<HTMLElement>('[data-comment-id="c_dec"]')!;
  await click(buttonByText(decisionCard, "标为已替代"));
  expect(JSON.parse(String(fetch.mock.calls[2]?.[1]?.body))).toEqual({ status: "superseded" });

  const addressedParent = { ...parent, status: "addressed" as const };
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  const reopened = await setup([addressedParent, decision], { readOnly: false });
  const doneCard = document.querySelector<HTMLElement>('[data-comment-id="c_parent"]')!;
  await click(buttonByText(doneCard, "重开"));
  expect(JSON.parse(String(reopened.fetch.mock.calls[0]?.[1]?.body))).toEqual({ status: "open" });

  // Follow-up anchor jumps back to the target item and highlights it.
  const scrolled: HTMLElement[] = [];
  const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) { scrolled.push(this as HTMLElement); });
  const follow = comment({
    id: "c_follow", seq: 4, ref: "#C4", body: "这是跟进", parentCommentId: "c_parent", targetItemId: "2",
    createdAt: "2026-06-01T10:03:00.000Z",
  });
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  await setup([addressedParent, follow]);
  const anchor = document.querySelector<HTMLButtonElement>(".comment-follow-anchor")!;
  expect(anchor.textContent).toBe("跟进 #C1.2");
  await click(anchor);
  expect(scrolled.at(-1)).toBe(document.querySelector('[data-comment-item="c_parent:2"]'));
  expect(document.querySelector('[data-comment-item="c_parent:2"]')?.getAttribute("data-highlight")).toBe("true");
  scroll.mockRestore();
});
