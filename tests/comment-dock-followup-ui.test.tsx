// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import type { CommentDto } from "../shared/dto/collaboration.js";
import type { TaskStageDto } from "../shared/dto/workflow.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { ActivityPanel } from "../client/src/views/detail/activity.js";
import { loadClientStylesCss } from "./css-helpers.js";

const taskId = "tsk_dock";
let root: Root | undefined;

type Stage = Pick<TaskStageDto, "id" | "kind" | "name" | "position"> & { status?: TaskStageDto["status"] };

const stages: Stage[] = [
  { id: "stg_1", name: "实现", kind: "agent", position: 0, status: "active" },
  { id: "stg_2", name: "复核", kind: "agent", position: 1, status: "pending" },
];

let seqCounter = 0;
function makeComment(overrides: Partial<CommentDto> = {}): CommentDto {
  seqCounter += 1;
  const seq = overrides.seq ?? seqCounter;
  const id = overrides.id ?? `cmt_${seq}`;
  const body = overrides.body ?? `评论正文 ${seq}`;
  return {
    id,
    taskId,
    seq,
    ref: `#C${seq}`,
    stageRunId: null,
    actorType: "agent",
    actorName: "Agent",
    body,
    createdAt: new Date(Date.UTC(2026, 5, 1, 10, 0, seq)).toISOString(),
    kind: "note",
    status: null,
    scope: "task",
    scopeStageId: null,
    summary: body.slice(0, 120),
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

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  seqCounter = 0;
  document.body.replaceChildren();
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mount(comments: CommentDto[], props: {
  language?: "zh-CN" | "en";
  currentStageId?: string | null;
  externalFocusTick?: number;
  hostClass?: string;
} = {}) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, props.language ?? "zh-CN");
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({}));
  vi.stubGlobal("fetch", fetch);
  const host = document.createElement("div");
  host.className = props.hostClass ?? "content";
  document.body.append(host);
  root = createRoot(host);
  const render = async (nextComments: CommentDto[], extra: Partial<typeof props> = {}) => {
    await act(async () => root?.render(
      <LanguageProvider>
        <ActivityPanel
          taskId={taskId}
          comments={nextComments}
          stages={stages}
          commentStageIds={["stg_1", "stg_2"]}
          currentStageId={extra.currentStageId ?? props.currentStageId ?? "stg_1"}
          externalFocusTick={extra.externalFocusTick ?? props.externalFocusTick ?? 0}
          onChanged={() => undefined}
        />
      </LanguageProvider>,
    ));
  };
  await render(comments);
  return { host, fetch, render };
}

function composerForm() {
  return document.querySelector<HTMLFormElement>("fieldset > form.comment-composer")!;
}

function composerTextarea() {
  return document.querySelector<HTMLTextAreaElement>("fieldset > form.comment-composer textarea")!;
}

function buttonByText(scope: ParentNode, text: string) {
  return [...scope.querySelectorAll("button")].find((btn) => btn.textContent?.includes(text) || btn.getAttribute("aria-label") === text);
}

async function click(el: Element | null | undefined) {
  if (!el) throw new Error("Missing element to click");
  await act(async () => (el as HTMLElement).click());
}

async function changeTextarea(textarea: HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(textarea, value);
    textarea.setSelectionRange(value.length, value.length);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function markdownTextNode(commentId: string): Text {
  const markdown = document.querySelector<HTMLElement>(`[data-comment-id="${commentId}"] .activity-markdown`)!;
  const walker = document.createTreeWalker(markdown, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if ((node.textContent ?? "").trim()) return node as Text;
  }
  throw new Error(`Missing text node in ${commentId}`);
}

function stubSelection(node: Node, text: string, rect: Partial<DOMRect> = {}) {
  const state = { active: true, text };
  const fullRect = {
    top: 120, bottom: 140, left: 40, right: 260, width: 220, height: 20, x: 40, y: 120, toJSON: () => ({}),
    ...rect,
  };
  const range = {
    startContainer: node,
    endContainer: node,
    startOffset: 0,
    endOffset: text.length,
    commonAncestorContainer: node.parentNode,
    getBoundingClientRect: () => fullRect,
    getClientRects: () => [fullRect],
    toString: () => state.text,
  };
  const selection = {
    get isCollapsed() { return !state.active; },
    get rangeCount() { return state.active ? 1 : 0; },
    getRangeAt: () => range,
    toString: () => (state.active ? state.text : ""),
    removeAllRanges: vi.fn(() => { state.active = false; }),
  };
  vi.spyOn(window, "getSelection").mockReturnValue(selection as unknown as Selection);
  return { state, selection, fullRect };
}

it("stays undocked while browsing and scrolls on normal external focus", async () => {
  const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => undefined);
  const { render } = await mount([makeComment({ id: "c1", seq: 1 })]);
  const fieldset = document.querySelector<HTMLFieldSetElement>("fieldset.activity-panel")!;
  expect(fieldset.dataset.docked).toBeUndefined();
  expect(composerForm().dataset.docked).toBeUndefined();

  await render([makeComment({ id: "c1", seq: 1 })], { externalFocusTick: 1 });
  expect(scroll).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
  expect(scroll.mock.instances.at(-1)).toBe(composerTextarea());
});

it("docks on follow without scrolling textarea to bottom, keeps persistent highlight, and jumps back with flash highlight", async () => {
  const target = makeComment({
    id: "c1",
    seq: 1,
    scopeStageId: "stg_1",
    body: "第一段长文本",
    items: [
      { id: "1", text: "检查暗色对比度", kind: "question", status: "open", resolvedBy: null, resolvedAt: null, resolvedByCommentId: null },
    ],
  });
  await mount([target, makeComment({ id: "c2", seq: 2 })]);
  const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => undefined);
  const focus = vi.spyOn(HTMLTextAreaElement.prototype, "focus");

  const card = document.querySelector<HTMLElement>('[data-comment-id="c1"]')!;
  await click(buttonByText(card.querySelector(".comment-footer-actions")!, "提问"));

  const fieldset = document.querySelector<HTMLFieldSetElement>("fieldset.activity-panel")!;
  expect(fieldset.dataset.docked).toBe("true");
  expect(composerForm().dataset.docked).toBe("true");
  expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  expect(scroll).not.toHaveBeenCalled();
  expect(card.dataset.following).toBe("true");
  expect(card.querySelector(".comment-following-flag")?.textContent).toContain("跟进中");

  // Jump back from the follow banner uses safe-band positioning (not native scrollIntoView) and transient data-highlight.
  const jumpBtn = document.querySelector<HTMLButtonElement>(".comment-follow-banner .comment-follow-jump")!;
  expect(jumpBtn).not.toBeNull();
  expect(jumpBtn.textContent).toContain("正在跟进 #C1");
  await click(jumpBtn);
  expect(scroll).not.toHaveBeenCalled();
  expect(card.dataset.highlight).toBe("true");

  // Following a child item moves data-following to the item row instead of the card.
  const itemRow = card.querySelector<HTMLElement>('[data-comment-item="c1:1"]')!;
  await click(buttonByText(itemRow, "要求修改"));
  expect(card.dataset.following).toBeUndefined();
  expect(itemRow.dataset.following).toBe("true");
  expect(itemRow.querySelector(".comment-following-flag")?.textContent).toContain("跟进中");
  expect(document.querySelector(".comment-follow-banner .comment-follow-jump")?.textContent).toContain("#C1.1");

  // Compact hint is visible in docked actions; full field-hint is omitted while docked.
  expect(composerForm().querySelector(".field-hint")).toBeNull();
  expect(composerForm().querySelector(".comment-composer-shortcut")?.textContent).toBe("@ 通知阶段 · ⌘↵ 发送");

  // Cancel restores undocked state and clears persistent highlight.
  await click(buttonByText(document.querySelector(".comment-follow-banner")!, "取消跟进"));
  expect(fieldset.dataset.docked).toBeUndefined();
  expect(composerForm().dataset.docked).toBeUndefined();
  expect(itemRow.dataset.following).toBeUndefined();
  expect(composerForm().querySelector(".field-hint")).not.toBeNull();
});

it("appends consecutive quotes on the same comment without overwriting the first or duplicating @stage mention", async () => {
  const c1 = makeComment({ id: "c1", seq: 1, scopeStageId: "stg_1", body: "第一段原文内容。第二段原文内容。" });
  const c2 = makeComment({ id: "c2", seq: 2, scopeStageId: "stg_2", body: "另一条评论。" });
  await mount([c1, c2]);

  const textNode = markdownTextNode("c1");
  stubSelection(textNode, "第一段原文");
  await act(async () => { document.dispatchEvent(new Event("selectionchange")); });
  await click(buttonByText(document.querySelector(".comment-selection-bar")!, "提问"));
  expect(composerTextarea().value).toBe("> 第一段原文\n\n@#1 实现 ");

  // Second selection on the same comment without manually editing the draft.
  stubSelection(textNode, "第二段原文");
  await act(async () => { document.dispatchEvent(new Event("selectionchange")); });
  await click(buttonByText(document.querySelector(".comment-selection-bar")!, "要求修改"));
  expect(composerTextarea().value).toContain("> 第一段原文");
  expect(composerTextarea().value).toContain("> 第二段原文");
  expect(composerTextarea().value.endsWith("> 第二段原文\n\n")).toBe(true);
  expect(composerTextarea().value.match(/@#1 实现/g)).toHaveLength(1);
  expect([...document.querySelectorAll<HTMLElement>(".comment-mention-overlay [data-stage-id]")].map((n) => n.dataset.stageId))
    .toEqual(["stg_1"]);
  expect(document.querySelector<HTMLSelectElement>(".comment-intent-field select")?.value).toBe("change_request");

  // Typing immediately after the 2nd quote places the reply on a new paragraph, NOT inside the blockquote.
  const afterSecondQuote = composerTextarea().value;
  await changeTextarea(composerTextarea(), `${afterSecondQuote}补充说明`);
  expect(composerTextarea().value).toContain("> 第二段原文\n\n补充说明");
  await click(buttonByText(document.querySelector('[data-comment-id="c2"]')!, "提问"));
  expect(composerTextarea().value).toContain("> 第一段原文");
  expect(composerTextarea().value).toContain("> 第二段原文\n\n补充说明");
  await click(buttonByText(document.querySelector(".comment-follow-banner")!, "取消跟进"));
  expect(composerTextarea().value).toContain("补充说明");
});

it("keeps scroll position and prevents 20-item window eviction after submitting a docked follow-up", async () => {
  const bulk = Array.from({ length: 25 }, (_, i) => makeComment({ id: `c_${i}`, seq: i + 1, body: `记录 ${i + 1}` }));
  const { fetch, render } = await mount(bulk);
  const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => undefined);

  // Initially shows 20 rows: c_5..c_24 (5 hidden).
  expect(document.querySelectorAll("article.activity-entry")).toHaveLength(20);
  expect(document.querySelector('[data-comment-id="c_5"]')).not.toBeNull();
  expect(document.querySelector('[data-comment-id="c_4"]')).toBeNull();

  // Follow the oldest visible comment (c_5) and submit.
  const c5 = document.querySelector<HTMLElement>('[data-comment-id="c_5"]')!;
  await click(buttonByText(c5.querySelector(".comment-footer-actions")!, "提问"));
  await changeTextarea(composerTextarea(), "针对边界旧评的追问");
  fetch.mockResolvedValueOnce(Response.json({ comment: { id: "c_25", notifications: [] } }));
  await click(buttonByText(document, "发送评论"));

  // Must NOT call scrollIntoView to yank back to bottom.
  expect(scroll).not.toHaveBeenCalled();
  // Before refresh arrives, earlier comment c_4 must NOT flash in.
  expect(document.querySelector('[data-comment-id="c_4"]')).toBeNull();

  // After refresh adds the 26th comment, c_5 must STAY in DOM (not evicted by 20-item slice).
  const created = makeComment({ id: "c_25", seq: 26, body: "针对边界旧评的追问", parentCommentId: "c_5" });
  await render([...bulk, created]);
  expect(document.querySelector('[data-comment-id="c_5"]')).not.toBeNull();
  expect(document.querySelector('[data-comment-id="c_25"]')).not.toBeNull();
  expect(document.querySelectorAll("article.activity-entry")).toHaveLength(21);
  expect(scroll).not.toHaveBeenCalled();
});

it("clamps selection bar for tall selections, deducts sticky chrome and docked composer, and hides behind modals", async () => {
  const c1 = makeComment({ id: "c1", seq: 1, body: "超长选中文本内容。" });
  const { host } = await mount([c1]);
  vi.spyOn(host, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(host, "clientHeight", "get").mockReturnValue(400);
  vi.spyOn(host, "getBoundingClientRect").mockReturnValue({
    top: 60, bottom: 460, left: 0, right: 800, width: 800, height: 400, x: 0, y: 60, toJSON: () => ({}),
  });

  const chrome = document.createElement("div");
  chrome.className = "inbox-chrome";
  chrome.style.position = "sticky";
  vi.spyOn(chrome, "getBoundingClientRect").mockReturnValue({
    top: 60, bottom: 110, left: 0, right: 800, width: 800, height: 50, x: 0, y: 60, toJSON: () => ({}),
  });
  host.prepend(chrome);

  // Follow first so docked composer exists in the DOM.
  await click(buttonByText(document.querySelector('[data-comment-id="c1"] .comment-footer-actions')!, "提问"));
  const dock = composerForm();
  vi.spyOn(dock, "getBoundingClientRect").mockReturnValue({
    top: 300, bottom: 460, left: 0, right: 800, width: 800, height: 160, x: 0, y: 300, toJSON: () => ({}),
  });

  // Tall selection overlapping both top chrome (110) and docked composer (300).
  const textNode = markdownTextNode("c1");
  stubSelection(textNode, "超长选中文本", { top: 80, bottom: 380, left: 100, right: 300, width: 200, height: 300 });
  const barRectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("comment-selection-bar")) {
      return { top: 0, bottom: 36, left: 0, right: 160, width: 160, height: 36, x: 0, y: 0, toJSON: () => ({}) };
    }
    if (this === host) return { top: 60, bottom: 460, left: 0, right: 800, width: 800, height: 400, x: 0, y: 60, toJSON: () => ({}) };
    if (this === chrome) return { top: 60, bottom: 110, left: 0, right: 800, width: 800, height: 50, x: 0, y: 60, toJSON: () => ({}) };
    if (this === dock) return { top: 300, bottom: 460, left: 0, right: 800, width: 800, height: 160, x: 0, y: 300, toJSON: () => ({}) };
    return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
  });

  await act(async () => { document.dispatchEvent(new Event("selectionchange")); });
  const bar = document.querySelector<HTMLElement>(".comment-selection-bar")!;
  expect(bar).not.toBeNull();
  const topPx = parseFloat(bar.style.top);
  expect(topPx).toBeGreaterThanOrEqual(114);
  expect(topPx + 36).toBeLessThanOrEqual(296);

  // Modal dialog hides the floating selection bar.
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  document.body.append(dialog);
  await act(async () => { document.dispatchEvent(new Event("selectionchange")); });
  expect(document.querySelector(".comment-selection-bar")).toBeNull();
  barRectSpy.mockRestore();
});

it("enforces Option A tokens, stacking order, overflow safety, and viewport offsets in CSS", () => {
  const detail = readFileSync("client/src/styles/detail.css", "utf8");
  const inbox = readFileSync("client/src/styles/inbox.css", "utf8");
  const responsive = readFileSync("client/src/styles/responsive.css", "utf8");
  const loaded = loadClientStylesCss();

  // No hard-coded hex/rgb/rgba colors added in changed stylesheets.
  for (const [name, content] of [["detail.css", detail], ["inbox.css", inbox], ["responsive.css", responsive]] as const) {
    expect(content, name).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(/);
  }

  expect(detail).toMatch(/\.activity-panel\[data-docked="true"\][^}]*display:\s*flex/);
  expect(detail).toMatch(/\.comment-composer\[data-docked="true"\][^}]*z-index:\s*8\b/);
  expect(detail).toMatch(/\.comment-composer\[data-docked="true"\][^}]*border-top:\s*2px solid hsl\(var\(--primary\)\)/);
  expect(detail).toMatch(/\.comment-composer\[data-docked="true"\][^}]*background:\s*hsl\(var\(--dialog-surface\)\)/);
  // Docked composer must never clip upward @stage menu.
  const dockedBlock = detail.match(/\.comment-composer\[data-docked="true"\]\s*\{[^}]*\}/)?.[0] ?? "";
  expect(dockedBlock).not.toMatch(/overflow\s*:\s*(hidden|auto|scroll|clip)/);

  expect(detail).toMatch(/\.content \.comment-composer\[data-docked="true"\]\s*\{\s*bottom:\s*var\(--comment-dock-bottom,\s*-16px\)/);
  expect(detail).toMatch(/\.comment-composer\[data-docked="true"\]\[data-short-vv="true"\] \.comment-draft-bar\s*\{[^}]*flex-wrap:\s*nowrap/);
  expect(detail).toMatch(/\.comment-composer\[data-docked="true"\]\[data-short-vv="true"\] \.comment-draft-bar\s*\{[^}]*overflow-x:\s*auto/);
  expect(detail).toMatch(/\.comment-composer\[data-docked="true"\]\[data-short-vv="true"\] \.comment-draft-bar\s*\{[^}]*max-height:\s*36px/);
  expect(detail).toMatch(/\.comment-selection-bar\s*\{[^}]*z-index:\s*55\b/);
  expect(detail).toMatch(/\.comment-stage-options\[data-floating="true"\][^}]*position:\s*fixed/);
  expect(detail).toMatch(/\.comment-stage-options\[data-floating="true"\][^}]*z-index:\s*49\b/);
  expect(detail).toMatch(/\.comment-composer-tray-portal\s*\{[^}]*z-index:\s*48\b/);
  expect(detail).toMatch(/@media \(max-width: 960px\), \(any-pointer: coarse\)\s*\{\s*\.comment-stage-options > \[role="option"\]\s*\{\s*min-height:\s*44px/);
  expect(detail).toMatch(/\.comment-composer\[data-docked="true"\] \.comment-draft-bar\s*\{[^}]*overflow-y:\s*auto/);
  expect(inbox).toMatch(/\.inbox-chrome\s*\{[^}]*z-index:\s*10\b/);
  expect(inbox).toMatch(/\.inbox-embed\[data-inbox-narrow="true"\][^}]*bottom:\s*var\(--comment-dock-bottom,\s*var\(--inbox-dock-height,\s*0px\)\)/);
  expect(inbox).toMatch(/data-short-vv="true"[\s\S]*?\.inbox-decision-dock\s*\{\s*display:\s*none;/);
  expect(responsive).toMatch(/calc\(var\(--nav-h\)\s*-\s*76px\)/);
  expect(loaded).toContain("data-following");
});

it("deducts fixed narrow inbox decision dock from selection bar visible bounds", async () => {
  const c1 = makeComment({ id: "c1", seq: 1, body: "跨屏选中文本用于检查决策栏避让。" });
  const { host } = await mount([c1], { hostClass: "inbox-detail" });
  const embed = document.createElement("div");
  embed.className = "inbox-embed";
  embed.dataset.inboxNarrow = "true";
  const decision = document.createElement("div");
  decision.className = "inbox-decision-dock";
  decision.style.position = "fixed";
  host.append(decision);

  vi.spyOn(host, "clientWidth", "get").mockReturnValue(430);
  vi.spyOn(host, "clientHeight", "get").mockReturnValue(844);
  const textNode = markdownTextNode("c1");
  stubSelection(textNode, "跨屏选中文本", { top: 100, bottom: 780, left: 20, right: 320, width: 300, height: 680 });
  const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("comment-selection-bar")) {
      return { top: 0, bottom: 54, left: 0, right: 160, width: 160, height: 54, x: 0, y: 0, toJSON: () => ({}) };
    }
    if (this === host) return { top: 0, bottom: 844, left: 0, right: 430, width: 430, height: 844, x: 0, y: 0, toJSON: () => ({}) };
    if (this === decision) return { top: 644, bottom: 844, left: 0, right: 430, width: 430, height: 200, x: 0, y: 644, toJSON: () => ({}) };
    return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
  });

  await act(async () => { document.dispatchEvent(new Event("selectionchange")); });
  const bar = document.querySelector<HTMLElement>(".comment-selection-bar")!;
  expect(bar).not.toBeNull();
  const barTop = parseFloat(bar.style.top);
  expect(barTop + 54).toBeLessThanOrEqual(644 - 4);
  rectSpy.mockRestore();
});

it("keeps followed old comments pinned during pending POST, 19->21 arrival, and clears stale normal reveal", async () => {
  // Part A: 20-row window, pending POST while background refresh adds comment #26.
  const bulk = Array.from({ length: 25 }, (_, i) => makeComment({ id: `c_${i}`, seq: i + 1, body: `记录 ${i + 1}` }));
  const { fetch, render } = await mount(bulk);
  const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => undefined);

  const c5 = document.querySelector<HTMLElement>('[data-comment-id="c_5"]')!;
  await click(buttonByText(c5.querySelector(".comment-footer-actions")!, "提问"));
  await changeTextarea(composerTextarea(), "并发刷新期间保位");

  let resolvePost: ((response: Response) => void) | undefined;
  fetch.mockImplementationOnce(() => new Promise<Response>((resolve) => { resolvePost = resolve; }));
  await click(buttonByText(document, "发送评论"));

  // Background refresh arrives BEFORE POST settles.
  const concurrent = makeComment({ id: "c_25_other", seq: 26, body: "其他会话新评" });
  await render([...bulk, concurrent]);
  expect(document.querySelector('[data-comment-id="c_5"]')).not.toBeNull();

  // POST completes afterwards.
  await act(async () => { resolvePost?.(Response.json({ comment: { id: "c_26_self", notifications: [] } })); });
  const selfPosted = makeComment({ id: "c_26_self", seq: 27, body: "并发刷新期间保位", parentCommentId: "c_5" });
  await render([...bulk, concurrent, selfPosted]);
  expect(document.querySelector('[data-comment-id="c_5"]')).not.toBeNull();
  expect(scroll).not.toHaveBeenCalled();

  // Part B: 19 comments initially, follow #C1, 2 new comments arrive -> #C1 stays in DOM.
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  const nineteen = Array.from({ length: 19 }, (_, i) => makeComment({ id: `n_${i}`, seq: i + 1, body: `记录 ${i + 1}` }));
  const second = await mount(nineteen);
  await click(buttonByText(document.querySelector('[data-comment-id="n_0"] .comment-footer-actions')!, "提问"));
  await second.render([
    ...nineteen,
    makeComment({ id: "n_19", seq: 20, body: "并发新评 1" }),
    makeComment({ id: "n_20", seq: 21, body: "并发新评 2" }),
  ]);
  expect(document.querySelector('[data-comment-id="n_0"]')).not.toBeNull();

  // Part C: stale ordinary-post revealTarget is cleared when entering follow mode.
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  const third = await mount([makeComment({ id: "s_1", seq: 1, body: "第一条" })]);
  scroll.mockClear();
  third.fetch.mockResolvedValueOnce(Response.json({ comment: { id: "s_delayed", notifications: [] } }));
  await changeTextarea(composerTextarea(), "普通评论延迟回包");
  await click(buttonByText(document, "发送评论"));
  // Enter follow mode before s_delayed shows up in snapshot.
  await click(buttonByText(document.querySelector('[data-comment-id="s_1"] .comment-footer-actions')!, "提问"));
  await third.render([
    makeComment({ id: "s_1", seq: 1, body: "第一条" }),
    makeComment({ id: "s_delayed", seq: 2, body: "普通评论延迟回包" }),
  ]);
  expect(scroll).not.toHaveBeenCalled();
});

it("portals @stage menu into an unobstructed band on short viewports and tracks visualViewport resize", async () => {
  const listeners = new Map<string, Set<() => void>>();
  const vv = {
    width: 430,
    height: 438,
    offsetTop: 0,
    offsetLeft: 0,
    addEventListener: (event: string, cb: () => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(cb);
    },
    removeEventListener: (event: string, cb: () => void) => listeners.get(event)?.delete(cb),
  };
  vi.stubGlobal("visualViewport", vv);
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(812);
  vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(430);

  const { host } = await mount([makeComment({ id: "c1", seq: 1, body: "短屏测试" })]);
  const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === host) return { top: 0, bottom: 812, left: 0, right: 430, width: 430, height: 812, x: 0, y: 0, toJSON: () => ({}) };
    if (this.classList.contains("comment-composer")) {
      return { top: 55, bottom: 238, left: 0, right: 430, width: 430, height: 183, x: 0, y: 55, toJSON: () => ({}) };
    }
    if (this.tagName === "TEXTAREA") {
      return { top: 100, bottom: 162, left: 12, right: 418, width: 406, height: 62, x: 12, y: 100, toJSON: () => ({}) };
    }
    return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
  });

  await click(buttonByText(document.querySelector('[data-comment-id="c1"] .comment-footer-actions')!, "提问"));
  expect(composerForm().dataset.shortVv).toBe("true");
  expect(composerForm().style.getPropertyValue("--comment-dock-vv-h")).toBe("438px");
  expect(composerForm().style.getPropertyValue("--comment-dock-bottom")).toBe("374px");

  await changeTextarea(composerTextarea(), `${composerTextarea().value} @`);
  const menu = document.querySelector<HTMLElement>(".comment-stage-options")!;
  expect(menu).not.toBeNull();
  expect(menu.parentElement).toBe(document.body);
  expect(menu.dataset.floating).toBe("true");
  expect(parseFloat(menu.style.top)).toBeGreaterThanOrEqual(162);

  // Expanding visualViewport back to full height clears short-vv flag.
  vv.height = 812;
  await act(async () => { listeners.get("resize")?.forEach((cb) => cb()); });
  expect(composerForm().dataset.shortVv).toBeUndefined();
  expect(composerForm().style.getPropertyValue("--comment-dock-vv-h")).toBe("812px");
  rectSpy.mockRestore();
});

it("disables selection bar while submitting and keeps pinned window across loadEarlier during active follow", async () => {
  const bulk = Array.from({ length: 45 }, (_, i) => makeComment({ id: `p_${i}`, seq: i + 1, body: `记录 ${i + 1}` }));
  const { fetch, render } = await mount(bulk);

  // Follow p_25 (oldest visible in initial 20-row slice p_25..p_44).
  await click(buttonByText(document.querySelector('[data-comment-id="p_25"] .comment-footer-actions')!, "提问"));
  expect(document.querySelector('[data-comment-id="p_25"]')).not.toBeNull();

  // Click load earlier while following -> should reveal p_5..p_44 AND stay pinned to p_5 even when new comments arrive.
  await click(buttonByText(document, "加载更早"));
  expect(document.querySelector('[data-comment-id="p_5"]')).not.toBeNull();
  await render([...bulk, makeComment({ id: "p_45", seq: 46, body: "新评 1" }), makeComment({ id: "p_46", seq: 47, body: "新评 2" })]);
  expect(document.querySelector('[data-comment-id="p_5"]')).not.toBeNull();

  // Pending POST hides/disables selection bar so a new draft cannot be started while submitting.
  const textNode = markdownTextNode("p_25");
  stubSelection(textNode, "记录");
  await act(async () => { document.dispatchEvent(new Event("selectionchange")); });
  expect(document.querySelector(".comment-selection-bar")).not.toBeNull();

  let resolvePost: ((response: Response) => void) | undefined;
  fetch.mockImplementationOnce(() => new Promise<Response>((resolve) => { resolvePost = resolve; }));
  await changeTextarea(composerTextarea(), "等待提交");
  await click(buttonByText(document, "发送评论"));
  expect(document.querySelector(".comment-selection-bar")).toBeNull();
  await act(async () => { resolvePost?.(Response.json({ comment: { id: "p_47", notifications: [] } })); });
});

it("portals the open media tray into [safeTop+6, dockTop-6] on short viewports", async () => {
  const vv = {
    width: 430,
    height: 438,
    offsetTop: 0,
    offsetLeft: 0,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  vi.stubGlobal("visualViewport", vv);
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(438);
  vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(430);

  const { host } = await mount([makeComment({ id: "c1", seq: 1, body: "短屏托盘测试" })]);
  const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === host) return { top: 0, bottom: 438, left: 0, right: 430, width: 430, height: 438, x: 0, y: 0, toJSON: () => ({}) };
    if (this.classList.contains("comment-composer")) {
      return { top: 231, bottom: 438, left: 0, right: 430, width: 430, height: 207, x: 0, y: 231, toJSON: () => ({}) };
    }
    return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
  });

  await click(buttonByText(document.querySelector('[data-comment-id="c1"] .comment-footer-actions')!, "提问"));
  await click(buttonByText(composerForm(), "附件/产物"));
  const portal = document.querySelector<HTMLElement>('.comment-composer-tray-portal[data-floating-tray="true"]')!;
  expect(portal).not.toBeNull();
  expect(portal.parentElement).toBe(document.body);
  expect(portal.style.zIndex).toBe("48");
  expect(portal.style.bottom).toBe(`${438 - (231 - 6)}px`);
  expect(parseFloat(portal.style.maxHeight)).toBeLessThanOrEqual(231 - 6 - 6);
  rectSpy.mockRestore();
});

it("uses clamped floating tray above 520px when inline budget is insufficient, closes tray on @ or jump-back, and scopes narrow-inbox portals", async () => {
  const vv = {
    width: 430,
    height: 521,
    offsetTop: 0,
    offsetLeft: 0,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  vi.stubGlobal("visualViewport", vv);
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(521);
  vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(430);

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({})));

  const workspace = document.createElement("div");
  workspace.className = "inbox-workspace";
  workspace.dataset.open = "true";
  const detail = document.createElement("div");
  detail.className = "inbox-detail";
  const chrome = document.createElement("div");
  chrome.className = "inbox-chrome";
  chrome.style.position = "sticky";
  const decision = document.createElement("div");
  decision.className = "inbox-decision-dock";
  decision.style.position = "fixed";
  detail.append(chrome, decision);
  const host = document.createElement("div");
  detail.append(host);
  workspace.append(detail);
  document.body.append(workspace);

  root = createRoot(host);
  await act(async () => root?.render(
    <LanguageProvider>
      <ActivityPanel
        taskId={taskId}
        comments={[makeComment({ id: "c1", seq: 1, body: "521px 临界测试" })]}
        stages={stages}
        commentStageIds={["stg_1", "stg_2"]}
        currentStageId="stg_1"
        onChanged={() => undefined}
      />
    </LanguageProvider>,
  ));

  vi.spyOn(detail, "clientWidth", "get").mockReturnValue(430);
  vi.spyOn(detail, "clientHeight", "get").mockReturnValue(521);
  const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === detail) return { top: 0, bottom: 521, left: 0, right: 430, width: 430, height: 521, x: 0, y: 0, toJSON: () => ({}) };
    if (this === chrome) return { top: 0, bottom: 61, left: 0, right: 430, width: 430, height: 61, x: 0, y: 0, toJSON: () => ({}) };
    if (this === decision) return { top: 385, bottom: 521, left: 0, right: 430, width: 430, height: 136, x: 0, y: 385, toJSON: () => ({}) };
    if (this.classList.contains("comment-composer")) {
      return { top: 117, bottom: 385, left: 0, right: 430, width: 430, height: 268, x: 0, y: 117, toJSON: () => ({}) };
    }
    return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
  });

  await click(buttonByText(document.querySelector('[data-comment-id="c1"] .comment-footer-actions')!, "提问"));
  await click(buttonByText(composerForm(), "附件/产物"));
  const portal = detail.querySelector<HTMLElement>('.comment-composer-tray-portal[data-floating-tray="true"]')!;
  expect(portal).not.toBeNull();
  expect(portal.parentElement).toBe(detail);
  expect(portal.style.zIndex).toBe("20");
  // No hardcoded 48px floor: exact band is (117 - 6) - (61 + 6) = 44px.
  expect(parseFloat(portal.style.maxHeight)).toBe(44);

  // Clicking jump-back closes the open tray so target is never hidden behind it.
  await click(document.querySelector(".comment-follow-jump"));
  expect(document.querySelector(".comment-composer-tray-portal")).toBeNull();

  // Re-open tray, then type @ -> tray closes and @stage menu renders cleanly inside narrow inbox.
  await click(buttonByText(composerForm(), "引用"));
  expect(detail.querySelector(".comment-composer-tray-portal")).not.toBeNull();
  await changeTextarea(composerTextarea(), `${composerTextarea().value} @`);
  expect(document.querySelector(".comment-composer-tray-portal")).toBeNull();
  const menu = document.querySelector<HTMLElement>(".comment-stage-options")!;
  expect(menu).not.toBeNull();
  expect(menu.parentElement).toBe(detail);
  expect(menu.style.zIndex).toBe("25");
  rectSpy.mockRestore();
});

it("avoids swallowing progressive visualViewport shrinks in 10px steps and hides follow flag in readOnly", async () => {
  const listeners = new Map<string, Set<() => void>>();
  const vv = {
    width: 430,
    height: 844,
    offsetTop: 0,
    offsetLeft: 0,
    addEventListener: (event: string, cb: () => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(cb);
    },
    removeEventListener: (event: string, cb: () => void) => listeners.get(event)?.delete(cb),
  };
  vi.stubGlobal("visualViewport", vv);
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(844);
  vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(430);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(0); return 1; });

  const c1 = makeComment({
    id: "c1",
    seq: 1,
    body: "逐步收缩测试",
    items: [{ id: "1", text: "子条目锚点", kind: "question", status: "open", resolvedBy: null, resolvedAt: null, resolvedByCommentId: null }],
  });
  const { host, render } = await mount([c1]);
  let scrollTop = 0;
  Object.defineProperty(host, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (v: number) => { scrollTop = v; },
  });
  vi.spyOn(host, "clientWidth", "get").mockReturnValue(430);
  vi.spyOn(host, "clientHeight", "get").mockReturnValue(844);
  const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === host) return { top: 0, bottom: 844, left: 0, right: 430, width: 430, height: 844, x: 0, y: 0, toJSON: () => ({}) };
    if (this.classList.contains("comment-composer")) {
      const top = vv.height - 162;
      return { top, bottom: vv.height, left: 0, right: 430, width: 430, height: 162, x: 0, y: top, toJSON: () => ({}) };
    }
    if (this.dataset?.commentItem === "c1:1") {
      const top = 400 - scrollTop;
      return { top, bottom: top + 60, left: 0, right: 430, width: 430, height: 60, x: 0, y: top, toJSON: () => ({}) };
    }
    return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
  });

  await click(buttonByText(document.querySelector('[data-comment-item="c1:1"]')!, "提问"));
  expect(scrollTop).toBe(0);

  // Shrink 10px at a time from 844 -> 434 (cumulative > 20px).
  for (let h = 834; h >= 434; h -= 10) {
    vv.height = h;
    await act(async () => { listeners.get("resize")?.forEach((cb) => cb()); });
  }
  const itemBottomAfter = 400 - scrollTop + 60;
  expect(itemBottomAfter).toBeLessThanOrEqual(434 - 162);

  // Switching to readOnly hides stale data-following marker.
  await act(async () => root?.render(
    <LanguageProvider>
      <ActivityPanel taskId={taskId} comments={[c1]} stages={stages} readOnly onChanged={() => undefined} />
    </LanguageProvider>,
  ));
  expect(document.querySelector('[data-comment-item="c1:1"]')?.getAttribute("data-following")).toBeNull();
  void render;
  rectSpy.mockRestore();
});
