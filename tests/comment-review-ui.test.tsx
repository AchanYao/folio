// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { CommentDto } from "../shared/dto/collaboration.js";
import type { TaskStageDto } from "../shared/dto/workflow.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { ActivityPanel } from "../client/src/views/detail/activity.js";

const taskId = "tsk_1";
let root: Root | undefined;

type Stage = Pick<TaskStageDto, "id" | "kind" | "name" | "position"> & { status?: TaskStageDto["status"] };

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

const stages: Stage[] = [
  { id: "stg_1", name: "实现", kind: "agent", position: 0, status: "active" },
  { id: "stg_2", name: "复核", kind: "agent", position: 1, status: "pending" },
  { id: "stg_human", name: "人工确认", kind: "human_only", position: 2, status: "pending" },
];

async function setup(comments: CommentDto[], options: {
  readOnly?: boolean;
  commentStageIds?: string[];
  currentStageId?: string | null;
  runs?: Array<{ id: string; taskStageId: string }>;
  stages?: Stage[];
} = {}) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({}));
  vi.stubGlobal("fetch", fetch);
  const host = document.createElement("div");
  host.className = "content";
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<LanguageProvider><ActivityPanel
    taskId={taskId} comments={comments} stages={options.stages ?? stages}
    commentStageIds={options.commentStageIds ?? ["stg_1", "stg_2"]}
    runs={options.runs ?? []} currentStageId={options.currentStageId ?? null}
    readOnly={options.readOnly} onChanged={() => undefined}
  /></LanguageProvider>));
  return { host, fetch };
}

async function click(el: Element | null | undefined) {
  if (!el) throw new Error("Missing element");
  await act(async () => (el as HTMLElement).click());
}

async function changeTextarea(textarea: HTMLTextAreaElement, value: string, caret = value.length) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(textarea, value);
    textarea.setSelectionRange(caret, caret);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function buttonByText(scope: ParentNode, text: string) {
  return [...scope.querySelectorAll("button")].find((button) => button.textContent === text || button.getAttribute("aria-label") === text);
}

function composer() {
  return document.querySelector<HTMLTextAreaElement>("fieldset > form textarea")!;
}

function selectionStub(node: Node, text = "选中文本") {
  const state = { active: true, text };
  const rect = { top: 20, bottom: 36, left: 10, right: 110, width: 100, height: 16, x: 10, y: 20, toJSON: () => ({}) };
  const range = {
    startContainer: node, endContainer: node, commonAncestorContainer: node.parentNode,
    getBoundingClientRect: () => rect,
    getClientRects: () => [rect],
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
  return { state, selection, range };
}

function markdownTextNode(commentId: string): Text {
  const markdown = document.querySelector<HTMLElement>(`[data-comment-id="${commentId}"] .activity-markdown`)!;
  const walker = document.createTreeWalker(markdown, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if ((node.textContent ?? "").trim()) return node as Text;
  }
  throw new Error("Missing markdown text node");
}

async function fireSelection() {
  await act(async () => { document.dispatchEvent(new Event("selectionchange")); });
}

it("shows section jump tags on long comments, highlights signal sections, and jumps from collapsed state", async () => {
  const long = "长".repeat(300);
  const body = [
    "## 结论", long,
    "### 不做项", long,
    "## 风险", long,
  ].join("\n");
  await setup([comment({ id: "c_long", body, summary: "长评结论摘要" })]);
  const card = document.querySelector<HTMLElement>('[data-comment-id="c_long"]')!;
  expect(card.querySelector(".comment-collapse")).not.toBeNull();
  expect(card.textContent).not.toContain(long);
  const outline = card.querySelector<HTMLElement>(".comment-outline")!;
  expect(outline).not.toBeNull();
  expect(outline.tagName).toBe("NAV");
  expect(outline.querySelector(".comment-outline-prefix")?.textContent).toBe("目录");
  expect(card.querySelector(".comment-collapse .comment-outline")).toBeNull();
  const items = [...outline.querySelectorAll<HTMLButtonElement>(".comment-outline-item")];
  expect(items.every((item) => !item.classList.contains("ui-button"))).toBe(true);
  expect(items.map((item) => item.textContent)).toEqual(["结论", "不做项", "风险"]);
  expect(items.map((item) => item.dataset.signal ?? "")).toEqual(["", "true", "true"]);

  const scrolled: HTMLElement[] = [];
  const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) { scrolled.push(this as HTMLElement); });
  await click(items[1]);
  expect(card.textContent).toContain(long);
  const heading = card.querySelector<HTMLElement>('[data-comment-section="1"]')!;
  expect(heading).not.toBeNull();
  expect(heading.textContent).toBe("不做项");
  expect(heading.dataset.commentSignal).toBe("true");
  expect(heading.dataset.highlight).toBe("true");
  expect(card.getAttribute("data-highlight")).toBeNull();
  expect(scrolled.at(-1)).toBe(heading);
  const disclosureBody = card.querySelector<HTMLElement>(".comment-collapse .ui-disclosure-body")!;
  expect(disclosureBody.querySelector(".comment-outline")).not.toBeNull();
  expect(disclosureBody.querySelector(".comment-outline")!.compareDocumentPosition(disclosureBody.querySelector(".activity-markdown")!)
    & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  scroll.mockRestore();
});

it("caps visible outline items at eight, reveals the rest in place, and keeps expanded state after jumping", async () => {
  const long = "长".repeat(300);
  const body = Array.from({ length: 10 }, (_, index) => `## 章节 ${index}\n${long}`).join("\n");
  await setup([comment({ id: "c_many", body, summary: "多章节摘要" })]);
  const card = document.querySelector<HTMLElement>('[data-comment-id="c_many"]')!;
  const collapsedOutline = card.querySelector<HTMLElement>(".comment-outline")!;
  expect(collapsedOutline.querySelectorAll(".comment-outline-item[data-section]")).toHaveLength(8);
  const more = collapsedOutline.querySelector<HTMLButtonElement>(".comment-outline-more")!;
  expect(more.textContent).toBe("+2");
  await click(more);
  const expandedItems = [...collapsedOutline.querySelectorAll<HTMLButtonElement>(".comment-outline-item[data-section]")];
  expect(expandedItems).toHaveLength(10);
  expect(collapsedOutline.querySelector(".comment-outline-more")).toBeNull();

  const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => undefined);
  await click(expandedItems[9]);
  const bodyOutline = card.querySelector<HTMLElement>(".comment-collapse .ui-disclosure-body .comment-outline")!;
  expect(bodyOutline.querySelectorAll(".comment-outline-item[data-section]")).toHaveLength(10);
  expect(bodyOutline.querySelector(".comment-outline-more")).toBeNull();
  expect(card.querySelector<HTMLElement>('[data-comment-section="9"]')?.dataset.highlight).toBe("true");
  expect(card.getAttribute("data-highlight")).toBeNull();
  scroll.mockRestore();
});

it("hides the outline on settled collapsed comments and restores it when expanded", async () => {
  const long = "长".repeat(300);
  const body = ["## 背景", long, "## 结论", long].join("\n");
  await setup([
    comment({ id: "c_settled_addr", kind: "question", status: "addressed", body, summary: "已解决长评" }),
    comment({ id: "c_settled_sup", kind: "decision", status: "superseded", body, summary: "已替代决定" }),
  ]);
  for (const id of ["c_settled_addr", "c_settled_sup"]) {
    const card = document.querySelector<HTMLElement>(`[data-comment-id="${id}"]`)!;
    expect(card.querySelector(".comment-outline")).toBeNull();
    await click(card.querySelector(".comment-collapse summary"));
    const outline = card.querySelector<HTMLElement>(".comment-collapse .ui-disclosure-body .comment-outline")!;
    expect(outline).not.toBeNull();
    expect(outline.querySelector(".comment-outline-prefix")?.textContent).toBe("目录");
    expect([...outline.querySelectorAll(".comment-outline-item[data-section]")].map((el) => el.textContent)).toEqual(["背景", "结论"]);
  }
});

it("aligns headings with identifiers, inline code, and tildes across outline labels, signals, jumps and highlights", async () => {
  const long = "长".repeat(300);
  const body = [
    "## 修复 inject_folio_mcp 行为", long,
    "## `add_comment` 说明", long,
    "## 风险：human_only 校验", long,
    "## ~500 行改动说明", long,
  ].join("\n");
  await setup([comment({ id: "c_tricky", body, summary: "含标识符标题的摘要" })]);
  const card = document.querySelector<HTMLElement>('[data-comment-id="c_tricky"]')!;
  const outline = card.querySelector<HTMLElement>(".comment-outline")!;
  const items = [...outline.querySelectorAll<HTMLButtonElement>(".comment-outline-item")];
  expect(items.map((item) => item.textContent)).toEqual([
    "修复 inject_folio_mcp 行为", "add_comment 说明", "风险：human_only 校验", "~500 行改动说明",
  ]);
  expect(items.map((item) => item.dataset.signal ?? "")).toEqual(["", "", "true", ""]);

  const scrolled: HTMLElement[] = [];
  const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) { scrolled.push(this as HTMLElement); });
  await click(items[2]);
  const headings = [...card.querySelectorAll<HTMLElement>("[data-comment-section]")];
  expect(headings.map((heading) => [heading.dataset.commentSection, heading.textContent])).toEqual([
    ["0", "修复 inject_folio_mcp 行为"],
    ["1", "add_comment 说明"],
    ["2", "风险：human_only 校验"],
    ["3", "~500 行改动说明"],
  ]);
  const risky = card.querySelector<HTMLElement>('[data-comment-section="2"]')!;
  expect(risky.dataset.commentSignal).toBe("true");
  expect(risky.dataset.highlight).toBe("true");
  expect(card.querySelector('[data-comment-section="0"]')?.getAttribute("data-comment-signal")).toBeNull();
  expect(scrolled.at(-1)).toBe(risky);
  scroll.mockRestore();
});

it("follows a text selection with a quote, auto-fills the stage mention, focuses the composer and never blocks copy", async () => {
  const target = comment({
    id: "c_sel", seq: 1, ref: "#C1", body: "这是需要追问的正文段落。", scopeStageId: "stg_1",
    stageRunId: "run_2", createdAt: "2026-06-01T10:01:00.000Z",
  });
  await setup([target], { runs: [{ id: "run_2", taskStageId: "stg_2" }] });
  const textNode = markdownTextNode("c_sel");
  const { selection, state } = selectionStub(textNode);
  await fireSelection();

  const bar = document.querySelector<HTMLElement>(".comment-selection-bar")!;
  expect(bar).not.toBeNull();
  expect([...bar.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["提问", "要求修改"]);

  const copy = new Event("copy", { bubbles: true, cancelable: true });
  await act(async () => { textNode.parentElement!.dispatchEvent(copy); });
  expect(copy.defaultPrevented).toBe(false);

  await click(buttonByText(bar, "要求修改"));
  const textarea = composer();
  expect(textarea.value).toBe("> 选中文本\n\n@#2 复核 ");
  expect(document.querySelector<HTMLSelectElement>(".comment-intent-field select")?.value).toBe("change_request");
  expect(document.querySelector(".comment-follow-banner")?.textContent).toContain("正在跟进 #C1");
  expect(document.activeElement).toBe(textarea);
  expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([textarea.value.length, textarea.value.length]);
  expect([...document.querySelectorAll<HTMLElement>(".comment-mention-overlay [data-stage-id]")].map((node) => node.dataset.stageId))
    .toEqual(["stg_2"]);
  expect(selection.removeAllRanges).toHaveBeenCalled();
  expect(document.querySelector(".comment-selection-bar")).toBeNull();

  // The bar disappears on blank clicks, Escape, and when the selection collapses.
  state.active = true;
  await fireSelection();
  expect(document.querySelector(".comment-selection-bar")).not.toBeNull();
  await act(async () => { document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
  expect(document.querySelector(".comment-selection-bar")).toBeNull();

  await fireSelection();
  expect(document.querySelector(".comment-selection-bar")).not.toBeNull();
  await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(document.querySelector(".comment-selection-bar")).toBeNull();

  await fireSelection();
  state.active = false;
  await fireSelection();
  expect(document.querySelector(".comment-selection-bar")).toBeNull();
});

it("keeps existing draft text and mentions while appending the quote, and does not add a duplicate stage mention", async () => {
  const target = comment({ id: "c_keep", seq: 1, ref: "#C1", body: "可划词的正文", scopeStageId: "stg_1", createdAt: "2026-06-01T10:01:00.000Z" });
  await setup([target]);
  const textarea = composer();
  await changeTextarea(textarea, "已有正文");
  const textNode = markdownTextNode("c_keep");
  selectionStub(textNode);
  await fireSelection();
  await click(buttonByText(document.querySelector(".comment-selection-bar")!, "提问"));
  expect(textarea.value).toBe("已有正文\n\n> 选中文本\n\n@#1 实现 ");
  expect([...document.querySelectorAll<HTMLElement>(".comment-mention-overlay [data-stage-id]")].map((node) => node.dataset.stageId))
    .toEqual(["stg_1"]);

  // Selecting a mention manually then following without a quote must not duplicate it.
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  await setup([target]);
  const fresh = composer();
  await act(async () => fresh.focus());
  await changeTextarea(fresh, "Ping @");
  const option = document.querySelector<HTMLButtonElement>('[role="option"][data-stage-id="stg_1"]')!;
  await click(option);
  expect(fresh.value).toBe("Ping @#1 实现");
  await click(buttonByText(document.querySelector('[data-comment-id="c_keep"]')!, "要求修改"));
  expect(fresh.value).toBe("Ping @#1 实现");
  expect([...document.querySelectorAll<HTMLElement>(".comment-mention-overlay [data-stage-id]")].map((node) => node.dataset.stageId))
    .toEqual(["stg_1"]);
});

it("replaces unmodified auto-prefill when following another comment, clears it on cancel, and keeps user edits", async () => {
  const first = comment({ id: "c_first", seq: 1, ref: "#C1", body: "第一条", scopeStageId: "stg_1", createdAt: "2026-06-01T10:01:00.000Z" });
  const second = comment({ id: "c_second", seq: 2, ref: "#C2", body: "第二条", scopeStageId: "stg_2", createdAt: "2026-06-01T10:02:00.000Z" });
  await setup([first, second]);
  const textarea = composer();
  await click(buttonByText(document.querySelector('[data-comment-id="c_first"]')!, "提问"));
  expect(textarea.value).toBe("@#1 实现 ");
  expect(document.activeElement).toBe(textarea);

  await click(buttonByText(document.querySelector('[data-comment-id="c_second"]')!, "要求修改"));
  expect(textarea.value).toBe("@#2 复核 ");
  expect([...document.querySelectorAll<HTMLElement>(".comment-mention-overlay [data-stage-id]")].map((node) => node.dataset.stageId))
    .toEqual(["stg_2"]);

  await click(buttonByText(document.querySelector(".comment-follow-banner")!, "取消跟进"));
  expect(textarea.value).toBe("");
  expect(document.querySelectorAll(".comment-mention-overlay [data-stage-id]")).toHaveLength(0);

  await changeTextarea(textarea, "保留我的草稿");
  await click(buttonByText(document.querySelector('[data-comment-id="c_first"]')!, "提问"));
  expect(textarea.value).toBe("保留我的草稿\n\n@#1 实现 ");
  await click(buttonByText(document.querySelector(".comment-follow-banner")!, "取消跟进"));
  expect(textarea.value).toBe("保留我的草稿\n\n@#1 实现 ");
});

it("falls back to the current active eligible stage and never prefills an ineligible stage", async () => {
  const noScope = comment({ id: "c_plain", seq: 1, ref: "#C1", body: "普通评论", createdAt: "2026-06-01T10:01:00.000Z" });
  await setup([noScope], { currentStageId: "stg_2", commentStageIds: ["stg_1", "stg_2"] });
  const textarea = composer();
  await click(buttonByText(document.querySelector('[data-comment-id="c_plain"]')!, "提问"));
  expect(textarea.value).toBe("@#2 复核 ");

  await act(async () => root?.unmount());
  document.body.replaceChildren();
  const humanScoped = comment({
    id: "c_human", seq: 2, ref: "#C2", body: "人工阶段评论", scope: "stage", scopeStageId: "stg_human",
    createdAt: "2026-06-01T10:02:00.000Z",
  });
  await setup([humanScoped], { currentStageId: "stg_human", commentStageIds: [] });
  const empty = composer();
  await click(buttonByText(document.querySelector('[data-comment-id="c_human"]')!, "提问"));
  expect(empty.value).toBe("");
  expect(document.querySelectorAll(".comment-mention-overlay [data-stage-id]")).toHaveLength(0);
});

it("auto-prefills the original stage during delay/human_only for attributed admin comments and leaves unbound comments empty", async () => {
  const attributed = comment({
    id: "c_attr",
    seq: 1,
    ref: "#C1",
    actorType: "agent",
    actorName: "Admin-CLI",
    body: "审查发现需要调整的一处细节。",
    scope: "stage",
    scopeStageId: "stg_2",
    stageRunId: "run_2",
    items: [{ id: "1", text: "补齐回归断言", kind: "question", status: "open", resolvedBy: null, resolvedAt: null, resolvedByCommentId: null }],
    createdAt: "2026-06-01T10:01:00.000Z",
  });
  const unbound = comment({
    id: "c_unbound",
    seq: 2,
    ref: "#C2",
    actorType: "agent",
    actorName: "External-CLI",
    body: "历史或外部未绑定评论。",
    scope: "task",
    scopeStageId: null,
    stageRunId: null,
    createdAt: "2026-06-01T10:02:00.000Z",
  });

  for (const currentStageId of ["stg_delay", "stg_human"]) {
    const waitingStages: Stage[] = [
      { id: "stg_1", name: "实现", kind: "agent", position: 0, status: "delivered" },
      { id: "stg_2", name: "复核", kind: "agent", position: 1, status: "delivered" },
      { id: "stg_delay", name: "观察窗", kind: "delay", position: 2, status: currentStageId === "stg_delay" ? "active" : "delivered" },
      { id: "stg_human", name: "人工确认", kind: "human_only", position: 3, status: currentStageId === "stg_human" ? "active" : "pending" },
    ];
    await act(async () => root?.unmount());
    document.body.replaceChildren();
    await setup([attributed, unbound], {
      stages: waitingStages,
      currentStageId,
      commentStageIds: ["stg_1", "stg_2"],
      runs: [{ id: "run_2", taskStageId: "stg_2" }],
    });
    const attrCard = document.querySelector<HTMLElement>('[data-comment-id="c_attr"]')!;
    const textarea = composer();

    // Question action
    await click(buttonByText(attrCard, "提问"));
    expect(textarea.value).toBe("@#2 复核 ");

    // Change request action
    await click(buttonByText(attrCard, "要求修改"));
    expect(textarea.value).toBe("@#2 复核 ");
    expect(document.querySelector<HTMLSelectElement>(".comment-intent-field select")?.value).toBe("change_request");

    // Item follow action
    const itemFollow = buttonByText(attrCard.querySelector(".comment-item-actions")!, "提问");
    expect(itemFollow).toBeTruthy();
    await click(itemFollow);
    expect(textarea.value).toBe("@#2 复核 ");
    expect(document.querySelector(".comment-follow-banner")?.textContent).toContain("#C1.1");

    // Text selection follow action
    const textNode = markdownTextNode("c_attr");
    selectionStub(textNode, "需要调整");
    await fireSelection();
    await click(buttonByText(document.querySelector(".comment-selection-bar")!, "要求修改"));
    expect(textarea.value).toBe("> 需要调整\n\n@#2 复核 ");

    // Cancel and follow unbound comment: must NOT prefill during delay/human_only
    await click(buttonByText(document.querySelector(".comment-follow-banner")!, "取消跟进"));
    expect(textarea.value).toBe("");
    await click(buttonByText(document.querySelector('[data-comment-id="c_unbound"]')!, "提问"));
    expect(textarea.value).toBe("");
    expect(document.querySelectorAll(".comment-mention-overlay [data-stage-id]")).toHaveLength(0);
  }
});