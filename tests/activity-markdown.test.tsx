// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { formatWhen } from "../client/src/lib/format.js";
import { ActivityPanel } from "../client/src/views/detail/activity.js";
import { ActivityMarkdown } from "../client/src/views/detail/activity-markdown.js";

const commentAt = "2026-06-01T10:00:00.000Z";
const flowAt = "2026-06-01T11:00:00.000Z";
type Mention = { stageId: string; label: string; start: number; end: number };
let view: Root | undefined;

afterEach(async () => {
  await act(async () => view?.unmount());
  view = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("renders aligned pipe tables with inline Markdown in both history bodies", async () => {
  const body = [
    "Name | Status | Reference",
    ":--- | :---: | ---:",
    "**Build** | *Done* | [Report](https://example.test/)",
    "`a\\|b` | a\\|b | `` `quote` ``",
    "Only one |",
    "One | Two | Three | Discarded",
  ].join("\n");
  const rows = await render(body, body);
  for (const row of rows) {
    expect(row.querySelectorAll("table")).toHaveLength(1);
    const table = row.querySelector("table")!;
    const headers = [...table.querySelectorAll<HTMLTableCellElement>("thead > tr > th")];
    expect(headers.map((th) => th.textContent)).toEqual(["Name", "Status", "Reference"]);
    expect(headers.map((th) => th.style.textAlign)).toEqual(["left", "center", "right"]);
    expect([...table.querySelectorAll<HTMLTableRowElement>("tbody > tr")].map((tr) => [...tr.cells].map((td) => td.textContent))).toEqual([
      ["Build", "Done", "Report"], ["a|b", "a|b", "`quote`"], ["Only one", "", ""], ["One", "Two", "Three"],
    ]);
    expect(table.querySelector("td > strong")?.textContent).toBe("Build");
    expect(table.querySelector("td > em")?.textContent).toBe("Done");
    expect([...table.querySelectorAll("td > code")].map((code) => code.textContent)).toEqual(["a|b", "`quote`"]);
    expect(table.querySelector("td > a")?.getAttribute("href")).toBe("https://example.test/");
  }
});

it("renders two tables in a stored comment without changing its original or metadata", async () => {
  const body = [
    "### 开发返工 · 待审", "", "原始记录", "第二行", "",
    "| 打回项 | 红测与修复 |", "| --- | --- |",
    `| **工作区** | 保留 \`undefined\` 与显式 \`null\`。${"较长的说明文本。".repeat(15)} |`,
    "| 状态 | 保留原会话 |", "",
    "- 复验", "  - 重启", "", "```text", "keep original", "```", "",
    "| 后缀 | 前置状态 / 操作 | 预期 |", "| --- | --- | --- |",
    "| `closed` | 检查当前行动 | 待补交付 |", "| `outage` | 检查按钮 | 禁用 |", "",
    "预览进程已停。",
  ].join("\n");
  const [comment] = await render(body);
  expect([...comment.querySelectorAll("table thead")].map((head) => [...head.querySelectorAll("th")].map((th) => th.textContent))).toEqual([
    ["打回项", "红测与修复"], ["后缀", "前置状态 / 操作", "预期"],
  ]);
  expect(comment.querySelector("h6")?.textContent).toBe("开发返工 · 待审");
  expect(comment.querySelectorAll("p > br")).toHaveLength(1);
  expect(comment.querySelector("ul ul li")?.textContent).toBe("重启");
  expect(comment.querySelector("pre > code")?.textContent).toBe("keep original\n");
  expect(comment.querySelector(".activity-markdown > p:last-child")?.textContent).toBe("预览进程已停。");
  const meta = `审阅者 · 人工 · ${formatWhen(commentAt)}`;
  expect(comment.querySelector(".comment-meta")?.textContent).toBe(meta);

  await act(async () => comment.querySelector<HTMLButtonElement>('[aria-label="编辑评论"]')!.click());
  expect(comment.querySelector("textarea")?.value).toBe(body);
  expect(comment.querySelector("table")).toBeNull();
  expect(comment.querySelector(".comment-meta")?.textContent).toBe(meta);
  await act(async () => [...comment.querySelectorAll("button")].find((button) => button.textContent === "取消")!.click());
  expect(comment.querySelectorAll("table")).toHaveLength(2);

  await act(async () => comment.querySelector<HTMLButtonElement>('[aria-label="删除评论"]')!.click());
  const dialog = document.querySelector('[role="dialog"]')!;
  expect([...dialog.querySelectorAll(".comment-meta")].map((el) => el.textContent)).toEqual(["审阅者", `${body.slice(0, 160)}…`]);
  expect(dialog.querySelector("table")).toBeNull();
});

it("does not parse table-like code, invalid separators or other GFM syntax", async () => {
  const pipeText = ["| A | B |", "| --- | --- |", "| one | two |"];
  const body = [
    "```", ...pipeText, "```", "", "~~~", ...pipeText, "~~~", "",
    ...pipeText.map((line) => `    ${line}`), "",
    "A | B", "--- | not a separator", "", "C | D", "",
    "https://example.test/ ~~keep~~ [^note]", "", "- [x] keep", "", "[^note]: literal",
  ].join("\n");
  const [comment] = await render(body);
  expect(comment.querySelector("table, a, del, input, sup")).toBeNull();
  expect([...comment.querySelectorAll("pre > code")].map((el) => el.textContent)).toEqual(Array(3).fill(`${pipeText.join("\n")}\n`));
  // CommonMark treats the footnote-shaped definition as a link reference; its relative href is rejected.
  expect([...comment.querySelectorAll(".activity-markdown > p")].map((el) => el.textContent)).toEqual([
    "A | B\n--- | not a separator", "C | D", "https://example.test/ ~~keep~~ ^note",
  ]);
  expect(comment.querySelector("li")?.textContent).toBe("[x] keep");
});

it("keeps HTML, unsafe links, images and bare URLs inert inside table cells", async () => {
  vi.stubGlobal("URL", Object.defineProperty(class extends URL {}, "canParse", { value: undefined }));
  const literal = "<script>alert(1)</script> <img src=x onerror=alert(1)> <b>HTML</b> <iframe>";
  const body = [
    "| Topic | Value |", "| --- | --- |",
    `| HTML | ${literal} |`,
    "| Links | [TLS](https://example.test/) [HTTP](http://example.test/) [Mail](mailto:review@example.test) https://example.test/bare |",
    "| Disallowed | [Script](javascript:alert(1)) [Mixed](JaVaScRiPt:alert(1)) [Entity](jav&#x61;script:alert(1)) [Space](java&#x09;script:alert(1)) [Data](data:text/plain,test) [File](file:///tmp/file) [VB](vbscript:msgbox(1)) [Relative](/somewhere) [Protocol relative](//example.test) [Malformed](https://) ![Image](https://example.test/image.png) |",
  ].join("\n");
  const rows = await render(body, body);
  for (const row of rows) {
    expect(row.querySelector("table")).not.toBeNull();
    expect(row.querySelector("script, img, b, iframe")).toBeNull();
    expect([...row.querySelectorAll("td:nth-child(2)")].map((el) => el.textContent)).toEqual([
      literal, "TLS HTTP Mail https://example.test/bare", "Script Mixed Entity Space Data File VB Relative Protocol relative Malformed Image",
    ]);
    expect([...row.querySelectorAll<HTMLAnchorElement>("td a")].map((el) => [el.getAttribute("href"), el.target, el.rel])).toEqual([
      ["https://example.test/", "_blank", "noreferrer noopener"],
      ["http://example.test/", "_blank", "noreferrer noopener"],
      ["mailto:review@example.test", "_blank", "noreferrer noopener"],
    ]);
  }
});

async function render(comment: string, flow = "打回到验收：请补证据") {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  view = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => view?.render(<ActivityPanel
    taskId="tsk_1"
    comments={[{
      id: "cmt_1", taskId: "tsk_1", seq: 1, ref: "#C1", stageRunId: null, actorType: "human", actorName: "审阅者", body: comment, createdAt: commentAt,
      kind: "note", status: null, scope: "task", scopeStageId: null, summary: comment.slice(0, 200), items: [], parentCommentId: null, targetItemId: null,
      resolvedBy: null, resolvedAt: null, resolvedByCommentId: null, supersededByCommentId: null,
    }]}
    activity={[{ id: "act_1", taskId: "tsk_1", kind: "delivered", actorType: "agent", actorName: "实现代理", body: flow, createdAt: flowAt }]}
    onChanged={() => undefined}
  />));
  const toggle = document.querySelector<HTMLElement>("article.activity-entry .comment-collapse summary");
  if (toggle) await act(async () => toggle.click());
  return [...document.querySelectorAll("article")];
}

it("renders the same Markdown structure in comments and flow records without changing metadata", async () => {
  const markdown = [
    "# 结论", "## 验证", "### 三级", "#### 四级", "##### 五级", "###### 六级", "",
    "- **通过**", "  * _窄屏_", "", "+ __桌面__", "", "3. *先核对*", "4. 再交付", "",
    "记录 tsk_example123、run_sample-456 与 `npm run check`",
    "查看 [报告](https://example.test/report) 或 <http://example.test/> 或 [联系](mailto:review@example.test)", "",
    "```ts", "if (ok) {", "  done('**literal**');", "}", "```", "",
    "~~~", "  keep indentation", "~~~",
  ].join("\n");
  const rows = await render(markdown, `实现已交付。\n\n${markdown}`);
  expect(rows.map((row) => row.querySelector(".tiny")?.textContent)).toEqual([
    `审阅者 · 人工 · ${formatWhen(commentAt)}`,
    `实现代理 · 流程 · ${formatWhen(flowAt)}`,
  ]);
  for (const row of rows) {
    expect(row.querySelector("h1, h2")).toBeNull();
    expect([...row.querySelectorAll("h3, h4, h5, h6")].map((el) => el.textContent)).toEqual(["结论", "验证", "三级", "四级", "五级", "六级"]);
    expect([...row.querySelectorAll("ul > li > ul > li")].map((el) => el.textContent)).toEqual(["窄屏"]);
    expect(row.querySelectorAll("li")).toHaveLength(5);
    expect(row.querySelector("ol")?.getAttribute("start")).toBe("3");
    expect([...row.querySelectorAll("strong")].map((el) => el.textContent)).toEqual(["通过", "桌面"]);
    expect([...row.querySelectorAll("em")].map((el) => el.textContent)).toEqual(["窄屏", "先核对"]);
    expect(row.querySelector("p > code")?.textContent).toBe("npm run check");
    expect([...row.querySelectorAll("pre > code")].map((el) => el.textContent)).toEqual([
      "if (ok) {\n  done('**literal**');\n}\n", "  keep indentation\n",
    ]);
    expect([...row.querySelectorAll("a")].map((el) => [el.getAttribute("href"), el.target, el.rel])).toEqual([
      ["https://example.test/report", "_blank", "noreferrer noopener"],
      ["http://example.test/", "_blank", "noreferrer noopener"],
      ["mailto:review@example.test", "_blank", "noreferrer noopener"],
    ]);
    expect(row.textContent).toContain("记录 tsk_example123、run_sample-456 与 npm run check");
  }
});

it("keeps both history bodies readable and validates links without URL.canParse", async () => {
  // The URL constructor is available in the build target even without this newer static method.
  vi.stubGlobal("URL", Object.defineProperty(class extends URL {}, "canParse", { value: undefined }));
  const body = "# 验证结果\n\n[报告](https://example.test/report) [旧站](http://example.test/) [联系](mailto:review@example.test) [错误](https://) [相对](//example.test)";
  const rows = await render(body, body);
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(row.querySelector("h4")?.textContent).toBe("验证结果");
    expect([...row.querySelectorAll("a")].map((el) => [el.textContent, el.getAttribute("href")])).toEqual([
      ["报告", "https://example.test/report"],
      ["旧站", "http://example.test/"],
      ["联系", "mailto:review@example.test"],
    ]);
    expect(row.querySelector("p")?.textContent).toBe("报告 旧站 联系 错误 相对");
  }
});

it("preserves plain lines and paragraphs, and presents the stored original when editing", async () => {
  const body = "## 旧评论\n\n第一行\n第二行\n\n第三行";
  const [comment, flow] = await render(body, "实现已交付。\n第二行");
  expect([...comment.querySelectorAll("p")].map((el) => el.textContent)).toEqual(["第一行\n第二行", "第三行"]);
  expect(comment.querySelectorAll("p > br")).toHaveLength(1);
  expect(flow.querySelector("p")?.textContent).toBe("实现已交付。\n第二行");
  expect(flow.querySelectorAll("p > br")).toHaveLength(1);
  const edit = comment.querySelector<HTMLButtonElement>('button[aria-label="编辑评论"]');
  await act(async () => edit?.click());
  expect(comment.querySelector("textarea")?.value).toBe(body);
});

it("displays raw HTML literally and keeps disallowed links and images inert", async () => {
  const html = ["<script>alert(1)</script>", "<img src=x onerror=alert(1)>", "<b>HTML</b>", "<iframe>"];
  const markdown = [
    "[危险](javascript:alert(1))", "[混合大小写](JaVaScRiPt:alert(1))", "[实体](jav&#x61;script:alert(1))",
    "[空白](java&#x09;script:alert(1))", "[数据](data:text/plain,test)", "[本机](file:///tmp/file)",
    "[脚本](vbscript:msgbox(1))", "[相对](/somewhere)", "[协议相对](//example.test)",
    "![图片](https://example.test/image.png)", "![危险图片](javascript:alert(1))", "",
    ...html.flatMap((line) => [line, ""]),
  ].join("\n");
  const rows = await render(markdown, markdown);
  for (const row of rows) {
    expect(row.querySelector("a[href], img, script, b, iframe")).toBeNull();
    expect(row.querySelector("p")?.textContent?.split("\n")).toEqual([
      "危险", "混合大小写", "实体", "空白", "数据", "本机", "脚本", "相对", "协议相对", "图片", "危险图片",
    ]);
    for (const line of html) expect(row.textContent).toContain(line);
  }
});

it("keeps raw HTML blocks on separate lines without splitting inline HTML", async () => {
  const literalImage = '<img src="https://example.test/pixel.png">';
  const literalScript = "<script>\n  alert(1)\n</script>";
  const inline = "原文 <b>标签</b> 留在句内。";
  const body = [literalImage, literalScript, inline].join("\n\n");
  const rows = await render(body, body);
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    const blocks = [...(row.querySelector(".activity-markdown")?.children ?? [])];
    expect(blocks.map((el) => el.textContent)).toEqual([literalImage, literalScript, inline]);
    expect(blocks.every((el) => ["DIV", "P"].includes(el.tagName))).toBe(true);
    expect(row.querySelector("img, script, b")).toBeNull();
  }
});

it("highlights only the persisted mention occurrence, not identical handwritten text", async () => {
  const label = "@#2 开发";
  const body = `手打 ${label} 保持普通\n\n选中 ${label} 再高亮`;
  const selected = mention(body, label, 1, "stg_dev");
  const root = await renderMarkdown(body, [selected]);
  const spans = [...root.querySelectorAll<HTMLElement>(".comment-mention")];
  expect(spans).toHaveLength(1);
  expect(spans[0]!.textContent).toBe(label);
  expect(spans[0]!.getAttribute("data-stage-id")).toBe("stg_dev");
  expect(spans[0]!.getAttribute("data-start")).toBe(String(selected.start));
  expect(spans[0]!.getAttribute("data-end")).toBe(String(selected.end));
  expect([...root.querySelectorAll("p")].map((paragraph) => paragraph.textContent)).toEqual([
    `手打 ${label} 保持普通`,
    `选中 ${label} 再高亮`,
  ]);
});

it("renders Markdown and HTML-looking mention labels literally inside lists and tables", async () => {
  const fancy = "@#2 [*] <tag> | **bold**";
  const cell = "@#1 审阅 | 完成";
  const body = [
    `- **主要** ${fancy} 收尾`,
    "",
    "| 项目 | 值 |",
    "| --- | --- |",
    `| 名称 | ${cell} |`,
  ].join("\n");
  const root = await renderMarkdown(body, [mention(body, fancy, 0, "stg_fancy"), mention(body, cell, 0, "stg_cell")]);
  const spans = [...root.querySelectorAll<HTMLElement>(".comment-mention")];
  expect(spans.map((span) => span.textContent)).toEqual([fancy, cell]);
  expect([...spans[0]!.children]).toHaveLength(0);
  expect(spans[0]!.querySelector("strong, em, a, code, b, img, script")).toBeNull();
  expect(root.querySelector("ul > li > strong")?.textContent).toBe("主要");
  expect(root.querySelector("li")?.textContent).toBe(`主要 ${fancy} 收尾`);
  const table = root.querySelector("table")!;
  expect([...table.querySelectorAll("thead > tr > th")].map((th) => th.textContent)).toEqual(["项目", "值"]);
  expect([...table.querySelectorAll<HTMLTableRowElement>("tbody > tr")].map((tr) => [...tr.cells].map((td) => td.textContent))).toEqual([
    ["名称", cell],
  ]);
  expect(table.querySelector("td .comment-mention")?.textContent).toBe(cell);
});

it("leaves mentions inside inline and fenced code as literal text", async () => {
  const label = "@#2 开发";
  const body = [
    `行内 \`${label}\` 保持`,
    "",
    "```text",
    label,
    "```",
    "",
    `段落 ${label} 高亮`,
  ].join("\n");
  const root = await renderMarkdown(body, [mention(body, label, 0), mention(body, label, 1), mention(body, label, 2)]);
  expect(root.querySelectorAll(".comment-mention")).toHaveLength(1);
  expect(root.querySelector(".comment-mention")?.textContent).toBe(label);
  expect(root.querySelector("p > code")?.textContent).toBe(label);
  expect(root.querySelector("pre > code")?.textContent).toBe(`${label}\n`);
  expect(root.querySelector("code .comment-mention, pre .comment-mention")).toBeNull();
});

it("does not highlight mentions inside links, autolink URLs, or email addresses", async () => {
  const inlineLabel = "@#2 开发";
  const urlLabel = "@#2";
  const emailLabel = "@example.test";
  const body = [
    `[链接 ${inlineLabel}](https://example.test/)`,
    "",
    `<https://example.test/${urlLabel}>`,
    "",
    `dev${emailLabel}`,
    "",
    `普通 ${inlineLabel} 高亮`,
  ].join("\n");
  const root = await renderMarkdown(body, [
    mention(body, inlineLabel, 0, "stg_link"),
    mention(body, urlLabel, 1, "stg_url"),
    mention(body, emailLabel, 0, "stg_mail"),
    mention(body, inlineLabel, 1, "stg_text"),
  ]);
  const spans = [...root.querySelectorAll<HTMLElement>(".comment-mention")];
  expect(spans).toHaveLength(1);
  expect(spans[0]!.textContent).toBe(inlineLabel);
  expect(spans[0]!.getAttribute("data-stage-id")).toBe("stg_text");
  expect(root.querySelector("a .comment-mention")).toBeNull();
  expect([...root.querySelectorAll<HTMLAnchorElement>("a")].map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
    [`链接 ${inlineLabel}`, "https://example.test/"],
    [`https://example.test/${urlLabel}`, `https://example.test/${urlLabel}`],
  ]);
  expect([...root.querySelectorAll("p")].map((paragraph) => paragraph.textContent)).toEqual([
    `链接 ${inlineLabel}`,
    `https://example.test/${urlLabel}`,
    `dev${emailLabel}`,
    `普通 ${inlineLabel} 高亮`,
  ]);
});

it("keeps mentions inside raw HTML literal and only highlights ordinary text", async () => {
  const label = "@#2 开发";
  const block = `<div data-note="${label}">${label}</div>`;
  const inline = `行内 <b>${label}</b> 保留`;
  const body = [block, "", inline, "", `段落 ${label} 高亮`].join("\n");
  const root = await renderMarkdown(body, [
    mention(body, label, 0),
    mention(body, label, 1),
    mention(body, label, 2),
    mention(body, label, 3),
  ]);
  expect(root.querySelectorAll(".comment-mention")).toHaveLength(1);
  expect(root.querySelector(".activity-markdown-html")?.textContent).toBe(block);
  expect(root.querySelector(".activity-markdown-html .comment-mention")).toBeNull();
  expect(root.querySelector("b, div[data-note], script, img")).toBeNull();
  expect([...root.children].map((element) => element.textContent)).toEqual([block, inline, `段落 ${label} 高亮`]);
});

it("keeps headings, lists, bold, nested lists, tables and line breaks around mentions", async () => {
  const label = "@#1 审阅";
  const body = [
    `## 标题 ${label}`,
    "",
    `第一行 ${label}`,
    "第二行",
    "",
    `- **加粗** ${label}`,
    `  - 嵌套 ${label}`,
    "",
    "| 列 | 值 |",
    "| --- | --- |",
    `| 状态 | ${label} |`,
  ].join("\n");
  const root = await renderMarkdown(body, Array.from({ length: 5 }, (_, index) => mention(body, label, index)));
  expect(root.querySelector("h5")?.textContent).toBe(`标题 ${label}`);
  expect(root.querySelectorAll("p > br")).toHaveLength(1);
  expect(root.querySelector("ul > li > strong")?.textContent).toBe("加粗");
  expect(root.querySelector("ul ul li")?.textContent).toBe(`嵌套 ${label}`);
  expect(root.querySelector("table thead th")?.textContent).toBe("列");
  expect(root.querySelector("table tbody td:last-child .comment-mention")?.textContent).toBe(label);
  expect(root.querySelectorAll(".comment-mention")).toHaveLength(5);
});

it("uses UTF-16 offsets and ignores stale or malformed mention metadata", async () => {
  const first = "@#1 审阅";
  const second = "@#2 开发";
  const body = `😀 前缀 ${first} 与 ${second}`;
  const validFirst = mention(body, first, 0, "stg_1");
  const validSecond = mention(body, second, 0, "stg_2");
  const stale: Mention = { stageId: "stg_stale", label: first, start: 0, end: first.length };
  const overflow: Mention = { stageId: "stg_overflow", label: second, start: body.length + 5, end: body.length + 20 };
  const root = await renderMarkdown(body, [stale, validFirst, overflow, validSecond]);
  const spans = [...root.querySelectorAll<HTMLElement>(".comment-mention")];
  expect(spans.map((span) => span.textContent)).toEqual([first, second]);
  expect(spans.map((span) => span.getAttribute("data-start"))).toEqual([
    String(validFirst.start),
    String(validSecond.start),
  ]);
  expect(root.textContent).toBe(`😀 前缀 ${first} 与 ${second}`);
});

it("nests a mention inside Markdown emphasis without breaking it", async () => {
  const label = "@#2 开发";
  const body = `**${label}** 与 *普通*`;
  const root = await renderMarkdown(body, [mention(body, label)]);
  expect(root.querySelector("strong > .comment-mention")?.textContent).toBe(label);
  expect(root.querySelector("em")?.textContent).toBe("普通");
});

it("does not collide with marker-like text already in the body", async () => {
  const label = "@#2 开发";
  const body = `\uE0000: \uE0001: 已有 ${label} 内容`;
  const root = await renderMarkdown(body, [mention(body, label)]);
  expect(root.textContent).toBe(body);
  expect(root.querySelectorAll(".comment-mention")).toHaveLength(1);
  expect(root.querySelector(".comment-mention")?.textContent).toBe(label);
});

function mention(body: string, label: string, occurrence = 0, stageId = "stg_1"): Mention {
  let start = -1;
  for (let index = 0; index <= occurrence; index++) {
    start = body.indexOf(label, start + 1);
    if (start < 0) throw new Error(`Missing occurrence ${occurrence} of ${label}`);
  }
  return { stageId, label, start, end: start + label.length };
}

async function renderMarkdown(body: string, mentions?: Mention[]) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  view = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => view?.render(<ActivityMarkdown body={body} mentions={mentions} />));
  return document.querySelector<HTMLElement>(".activity-markdown")!;
}
