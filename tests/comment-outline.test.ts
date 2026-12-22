import { describe, expect, it } from "vitest";
import {
  buildFollowDraft, extractCommentOutline, formatCommentQuote, isLongComment, resolveFollowStage, shouldShowCommentOutline,
} from "../client/src/views/detail/comment-outline.js";

const longProse = "这是一段用于满足长评判断的正文内容，反复出现以便超过阈值。".repeat(12);

describe("comment outline extraction", () => {
  it("extracts top-level ATX headings in document order and skips code/quote blocks", () => {
    const body = [
      "# 结论", longProse,
      "```md", "# 代码里的假标题", "## 也是假标题", "```",
      "~~~", "# 波浪围栏里的假标题", "~~~",
      "    # 缩进代码里的假标题",
      "> # 引用块里的假标题",
      "## 不做", longProse,
      "### **风险** 与 `限制`", longProse,
      "#### 待确认 ##",
      "## 风险", longProse,
    ].join("\n");
    const outline = extractCommentOutline(body);
    expect(outline.map(({ index, level, text, highSignal }) => ({ index, level, text, highSignal }))).toEqual([
      { index: 0, level: 1, text: "结论", highSignal: false },
      { index: 1, level: 2, text: "不做", highSignal: true },
      { index: 2, level: 3, text: "风险 与 限制", highSignal: true },
      { index: 3, level: 4, text: "待确认", highSignal: true },
      { index: 4, level: 2, text: "风险", highSignal: true },
    ]);
  });

  it.each([
    "不做", "拆出", "风险", "限制", "待确认", "待决", "未测", "跳过", "阻塞", "取舍", "冲突", "红线", "遗留", "注意", "警告", "暂不",
    "Non-Goal", "Out of Scope", "RISK", "Limit", "Limitation", "TBD", "Pending", "Untested", "Skipped", "Blocker", "Blocked",
    "Trade-off", "Tradeoff", "Caveat", "Warning", "Conflict", "Deferred",
  ])("recognizes the high-signal heading term %s", (term) => {
    expect(extractCommentOutline(`## 关于 ${term} 的说明\n${longProse}\n## 其他\n${longProse}`)[0]?.highSignal).toBe(true);
  });

  it("shows the outline only for long comments with two headings or one high-signal heading", () => {
    expect(isLongComment(longProse)).toBe(true);
    expect(shouldShowCommentOutline(`## 一\n${longProse}\n## 二\n${longProse}`)).toBe(true);
    expect(shouldShowCommentOutline(`## 风险\n${longProse}`)).toBe(true);
    expect(shouldShowCommentOutline(`## 结论\n${longProse}`)).toBe(false);
    expect(shouldShowCommentOutline(`## 一\n## 二`)).toBe(false);
    expect(shouldShowCommentOutline(`## 风险`)).toBe(false);
  });

  it("keeps identifiers, inline code, single tildes, and literal escapes in heading labels", () => {
    const body = [
      "## 修复 inject_folio_mcp 行为",
      "## `add_comment` 说明",
      "## 风险：human_only 校验",
      "## 含 **粗体** 与 [链接](https://example.com)",
      "## ~500 行改动说明",
      "## ~~废弃~~ 与 _强调_ 与 \\*字面星号\\*",
      "## 保留 a_b_c 与 __粗体__",
    ].join("\n");
    const outline = extractCommentOutline(body);
    expect(outline.map(({ index, level, text, highSignal, line }) => ({ index, level, text, highSignal, line }))).toEqual([
      { index: 0, level: 2, text: "修复 inject_folio_mcp 行为", highSignal: false, line: 1 },
      { index: 1, level: 2, text: "add_comment 说明", highSignal: false, line: 2 },
      { index: 2, level: 2, text: "风险：human_only 校验", highSignal: true, line: 3 },
      { index: 3, level: 2, text: "含 粗体 与 链接", highSignal: false, line: 4 },
      { index: 4, level: 2, text: "~500 行改动说明", highSignal: false, line: 5 },
      { index: 5, level: 2, text: "废弃 与 强调 与 *字面星号*", highSignal: false, line: 6 },
      { index: 6, level: 2, text: "保留 a_b_c 与 粗体", highSignal: false, line: 7 },
    ]);
  });
});

describe("comment quote formatting", () => {
  it("normalizes newlines, prefixes every line, and truncates long selections", () => {
    expect(formatCommentQuote("  第一行\r\n\r\n  第二行  \r\n")).toBe("> 第一行\n> \n> 第二行");
    const long = "长".repeat(1000);
    const quote = formatCommentQuote(long);
    expect(quote.startsWith("> ")).toBe(true);
    expect(quote.endsWith("…")).toBe(true);
    expect(quote.length).toBeLessThanOrEqual(803);
    expect(formatCommentQuote("   ")).toBe("");
  });
});

describe("follow stage resolution", () => {
  const stages = [
    { id: "s1", position: 0, name: "实现", status: "active" as const },
    { id: "s2", position: 1, name: "复核", status: "pending" as const },
    { id: "s3", position: 2, name: "验收", status: "pending" as const },
  ];
  const runs = [{ id: "run_2", taskStageId: "s2" }];

  it("prefers the followed comment's run stage, then scope stage, then current/active stage", () => {
    expect(resolveFollowStage({ stageRunId: "run_2", scopeStageId: "s1" }, runs, "s3", stages)?.id).toBe("s2");
    expect(resolveFollowStage({ stageRunId: "run_missing", scopeStageId: "s1" }, runs, "s3", stages)?.id).toBe("s1");
    expect(resolveFollowStage({ stageRunId: null, scopeStageId: "s_missing" }, runs, "s3", stages)?.id).toBe("s3");
    expect(resolveFollowStage({ stageRunId: null, scopeStageId: null }, runs, "s_missing", stages)?.id).toBe("s1");
    expect(resolveFollowStage({ stageRunId: "run_2", scopeStageId: null }, runs, "s3", [stages[0]!])?.id).toBe("s1");
    expect(resolveFollowStage({ stageRunId: null, scopeStageId: "s1" }, runs, null, [])).toBeNull();
  });

  it("locates the original agent stage during delay or human_only phases and leaves unbound comments empty", () => {
    const workflow = [
      { id: "s_impl", position: 0, name: "实现", status: "delivered" as const },
      { id: "s_review", position: 1, name: "独立审查", status: "delivered" as const },
      { id: "s_delay", position: 2, name: "观察窗", status: "active" as const },
      { id: "s_human", position: 3, name: "人工确认", status: "pending" as const },
    ];
    const eligible = workflow.slice(0, 2); // Only agent stages are eligible
    const workflowRuns = [{ id: "run_review", taskStageId: "s_review" }];
    // Admin-passthrough comment keeps its run/stage even while current stage is delay or human_only
    expect(resolveFollowStage({ stageRunId: "run_review", scopeStageId: "s_review" }, workflowRuns, "s_delay", eligible)?.id).toBe("s_review");
    expect(resolveFollowStage({ stageRunId: "run_review", scopeStageId: null }, workflowRuns, "s_human", eligible)?.id).toBe("s_review");
    // Unbound external/legacy comment does not mis-prefill during delay or human_only
    expect(resolveFollowStage({ stageRunId: null, scopeStageId: null }, workflowRuns, "s_delay", eligible)).toBeNull();
    expect(resolveFollowStage({ stageRunId: null, scopeStageId: null }, workflowRuns, "s_human", eligible)).toBeNull();
  });

  it("builds a quoted prefill with a trailing mention, and keeps existing text and mentions", () => {
    const stage = { id: "s2", position: 1, name: "复核" };
    expect(buildFollowDraft({ body: "", mentions: [], quote: "> 选中", stage })).toEqual({
      body: "> 选中\n\n@#2 复核 ",
      mentions: [{ stageId: "s2", label: "@#2 复核", start: 6, end: 12 }],
    });
    expect(buildFollowDraft({ body: "", mentions: [], quote: null, stage })).toEqual({
      body: "@#2 复核 ",
      mentions: [{ stageId: "s2", label: "@#2 复核", start: 0, end: 6 }],
    });
    expect(buildFollowDraft({ body: "", mentions: [], quote: null, stage: null })).toEqual({ body: "", mentions: [] });

    const existing = {
      body: "已有正文 @#1 实现",
      mentions: [{ stageId: "s1", label: "@#1 实现", start: 5, end: 14 }],
    };
    expect(buildFollowDraft({ ...existing, quote: "> 引用", stage })).toEqual({
      body: "已有正文 @#1 实现\n\n> 引用",
      mentions: existing.mentions,
    });
    expect(buildFollowDraft({ body: "已有正文", mentions: [], quote: null, stage })).toEqual({
      body: "已有正文\n\n@#2 复核 ",
      mentions: [{ stageId: "s2", label: "@#2 复核", start: 6, end: 12 }],
    });
  });
});