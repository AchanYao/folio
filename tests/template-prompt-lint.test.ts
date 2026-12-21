import { describe, expect, it } from "vitest";
import {
  analyzeTemplatePrompts,
  MAX_DUPLICATES_PER_SCOPE,
  MAX_MATCHES_PER_DUPLICATE,
  MAX_STAGE_PROMPT_CHARS,
  MIN_PROMPT_SEGMENT_CHARS,
} from "@shared/template-prompt-lint.js";

const BLOCK_A = "请在修改前先确认仓库根目录的规范文档与现有测试基线，不要引入无关的重构或未确认的新依赖项。";
const BLOCK_B = "运行定向单元测试并记录命令与关键输出摘要，确保变更边界清晰且没有遗留调试日志或临时文件。";
const BLOCK_C = "交付前检查工作区是否干净，只提交当前任务范围内的文件，并在任务评论里写明验证步骤和结果。";
const BLOCK_D = "若发现现有接口契约与验收标准冲突，请先暂停修改并在评论中列出证据与可选解决方案供确认。";

describe("analyzeTemplatePrompts", () => {
  it("reports clean templates with hasIssues=false and ignores short sentences and blank prompts", () => {
    const result = analyzeTemplatePrompts(
      {
        id: "tpl_clean",
        name: "Clean",
        stages: [
          { position: 0, name: "Plan", promptTemplate: "" },
          { position: 1, name: "Build", promptTemplate: "   \n\n  " },
          { position: 2, name: "Review", promptTemplate: "# 检查\n- 保持改动最小\n- 运行测试" },
        ],
      },
      [
        {
          id: "tpl_other",
          name: "Other",
          stages: [{ position: 0, name: "Review", promptTemplate: "# 检查\n- 保持改动最小\n- 运行测试" }],
        },
      ],
    );

    expect(result.thresholds).toEqual({
      minSegmentChars: MIN_PROMPT_SEGMENT_CHARS,
      maxStagePromptChars: MAX_STAGE_PROMPT_CHARS,
    });
    expect(result.summary).toEqual({
      hasIssues: false,
      intraDuplicateCount: 0,
      crossDuplicateCount: 0,
      longStageCount: 0,
      totalIssues: 0,
    });
    expect(result.intraTemplateDuplicates).toEqual([]);
    expect(result.crossTemplateDuplicates).toEqual([]);
    expect(result.longStages).toEqual([]);
  });

  it("detects intra-template duplicates within a single stage and across multiple stages", () => {
    const result = analyzeTemplatePrompts(
      {
        id: "tpl_intra",
        name: "Intra",
        stages: [
          {
            position: 0,
            name: "Dev",
            promptTemplate: `- ${BLOCK_A}\n\n- ${BLOCK_A}`,
          },
          {
            position: 1,
            name: "Verify",
            promptTemplate: `1. ${BLOCK_B}`,
          },
          {
            position: 2,
            name: "Ship",
            promptTemplate: `* ${BLOCK_B}`,
          },
        ],
      },
      [],
    );

    expect(result.summary).toEqual({
      hasIssues: true,
      intraDuplicateCount: 2,
      crossDuplicateCount: 0,
      longStageCount: 0,
      totalIssues: 2,
    });

    const devDup = result.intraTemplateDuplicates.find((item) => item.excerpt.includes("请在修改前"));
    expect(devDup).toMatchObject({
      count: 2,
      locations: [
        { stagePosition: 0, stageName: "Dev", startLine: 1, endLine: 1 },
        { stagePosition: 0, stageName: "Dev", startLine: 3, endLine: 3 },
      ],
      omittedLocations: 0,
    });

    const crossStageDup = result.intraTemplateDuplicates.find((item) => item.excerpt.includes("运行定向单元测试"));
    expect(crossStageDup).toMatchObject({
      count: 2,
      locations: [
        { stagePosition: 1, stageName: "Verify", startLine: 1, endLine: 1 },
        { stagePosition: 2, stageName: "Ship", startLine: 1, endLine: 1 },
      ],
    });
  });

  it("merges consecutive single-newline markdown list items for cross-template reuse and excludes self", () => {
    const sharedList = [
      "## 通用要求",
      `- ${BLOCK_A}`,
      `- ${BLOCK_B}`,
      `- ${BLOCK_C}`,
      `- ${BLOCK_D}`,
    ].join("\n");

    const current = {
      id: "tpl_self",
      name: "Self",
      stages: [{ position: 0, name: "Impl", promptTemplate: `开头说明\n${sharedList}` }],
    };

    const result = analyzeTemplatePrompts(current, [
      // Self copy must be ignored when id matches
      current,
      {
        id: "tpl_other_1",
        name: "Other 1",
        stages: [{ position: 2, name: "Execute", promptTemplate: sharedList }],
      },
      {
        id: "tpl_other_2",
        name: "Other 2",
        stages: [{ position: 1, name: "Run", promptTemplate: sharedList }],
      },
    ]);

    expect(result.summary).toEqual({
      hasIssues: true,
      intraDuplicateCount: 0,
      crossDuplicateCount: 1,
      longStageCount: 0,
      totalIssues: 1,
    });
    const dup = result.crossTemplateDuplicates[0]!;
    // templateCount includes this template itself (self + 2 external = 3).
    expect(dup.templateCount).toBe(3);
    expect(dup.count).toBe(3);
    expect(dup.locations).toEqual([{ stagePosition: 0, stageName: "Impl", startLine: 3, endLine: 6 }]);
    expect(dup.matches).toEqual([
      { templateId: "tpl_other_1", templateName: "Other 1", stagePosition: 2, stageName: "Execute", startLine: 2, endLine: 5 },
      { templateId: "tpl_other_2", templateName: "Other 2", stagePosition: 1, stageName: "Run", startLine: 2, endLine: 5 },
    ]);
  });

  it("compares against all templates when draft id is null", () => {
    const result = analyzeTemplatePrompts(
      {
        id: null,
        name: "Copy Draft",
        stages: [{ position: 0, name: "Draft Stage", promptTemplate: BLOCK_A }],
      },
      [
        {
          id: "tpl_orig",
          name: "Original",
          stages: [{ position: 0, name: "Orig Stage", promptTemplate: BLOCK_A }],
        },
      ],
    );

    expect(result.summary.crossDuplicateCount).toBe(1);
    expect(result.crossTemplateDuplicates[0]?.templateCount).toBe(2);
    expect(result.crossTemplateDuplicates[0]?.matches[0]).toMatchObject({
      templateId: "tpl_orig",
      templateName: "Original",
    });
  });

  it("does not merge consecutive segments separated by a short heading or line", () => {
    const tpl1 = `${BLOCK_A}\n\n# 短标题\n\n${BLOCK_B}`;
    const tpl2 = `${BLOCK_A}\n\n${BLOCK_B}`;

    const result = analyzeTemplatePrompts(
      { id: "tpl_1", name: "T1", stages: [{ position: 0, name: "S1", promptTemplate: tpl1 }] },
      [{ id: "tpl_2", name: "T2", stages: [{ position: 0, name: "S1", promptTemplate: tpl2 }] }],
    );

    expect(result.summary.crossDuplicateCount).toBe(2);
  });

  it("handles fenced code blocks as single segments and ignores inline horizontal spacing differences", () => {
    const codeA = "```bash\nnpm   run check:arch\nnpm run typecheck\nnpm run test -- tests/foo.test.ts\n```";
    const codeB = "```bash\nnpm run check:arch\nnpm run typecheck\nnpm   run test -- tests/foo.test.ts\n```";

    const result = analyzeTemplatePrompts(
      { id: "tpl_a", name: "A", stages: [{ position: 0, name: "S1", promptTemplate: codeA }] },
      [{ id: "tpl_b", name: "B", stages: [{ position: 0, name: "S2", promptTemplate: codeB }] }],
    );

    expect(result.summary.crossDuplicateCount).toBe(1);
    expect(result.crossTemplateDuplicates[0]?.locations[0]).toEqual({
      stagePosition: 0,
      stageName: "S1",
      startLine: 1,
      endLine: 5,
    });
  });

  it("enforces the exact 3000 character long-stage threshold", () => {
    const exact = "a".repeat(MAX_STAGE_PROMPT_CHARS);
    const over = `  ${"b".repeat(MAX_STAGE_PROMPT_CHARS + 1)}  `;

    const result = analyzeTemplatePrompts(
      {
        id: "tpl_len",
        name: "Len",
        stages: [
          { position: 0, name: "Exact", promptTemplate: exact },
          { position: 1, name: "Over", promptTemplate: over },
        ],
      },
      [],
    );

    expect(result.summary.hasIssues).toBe(true);
    expect(result.thresholds.maxStagePromptChars).toBe(MAX_STAGE_PROMPT_CHARS);
    expect(result.summary.longStageCount).toBe(1);
    expect(result.summary.totalIssues).toBe(1);
    expect(result.longStages).toEqual([
      {
        stagePosition: 1,
        stageName: "Over",
        charCount: MAX_STAGE_PROMPT_CHARS + 1,
        threshold: MAX_STAGE_PROMPT_CHARS,
      },
    ]);
  });

  it("truncates duplicates and match lists with exact omitted counts and stable sorting", () => {
    const blocks = Array.from({ length: MAX_DUPLICATES_PER_SCOPE + 4 }, (_, index) =>
      `这是用于验证截断与稳定排序的第 ${String(index + 1).padStart(2, "0")} 段重复提示词内容，确保每段长度均超过最小阈值四十字符。`,
    );

    const others = Array.from({ length: MAX_MATCHES_PER_DUPLICATE + 3 }, (_, tplIdx) => ({
      id: `tpl_ext_${String(tplIdx + 1).padStart(2, "0")}`,
      name: `Ext ${tplIdx + 1}`,
      stages: [{ position: 0, name: "S", promptTemplate: blocks.join("\n\n") }],
    }));

    const result = analyzeTemplatePrompts(
      {
        id: "tpl_cap",
        name: "Cap",
        stages: [{ position: 0, name: "S", promptTemplate: blocks.join("\n\n") }],
      },
      others,
    );

    expect(result.summary.crossDuplicateCount).toBe(1);
    expect(result.crossTemplateDuplicates[0]?.matches).toHaveLength(MAX_MATCHES_PER_DUPLICATE);
    expect(result.crossTemplateDuplicates[0]?.omittedMatches).toBe(3);

    // Distinct non-consecutive blocks separated by unique lines to prevent merging.
    const spaced = blocks.map((b, i) => `独特分隔句-${i}\n\n${b}`).join("\n\n");
    const capped = analyzeTemplatePrompts(
      {
        id: "tpl_cap2",
        name: "Cap2",
        stages: [{ position: 0, name: "S", promptTemplate: spaced }],
      },
      [
        {
          id: "tpl_ext_spaced",
          name: "Ext Spaced",
          stages: [{ position: 0, name: "S", promptTemplate: blocks.map((b, i) => `另一独特句-${i}\n\n${b}`).join("\n\n") }],
        },
      ],
    );

    expect(capped.summary.crossDuplicateCount).toBe(MAX_DUPLICATES_PER_SCOPE + 4);
    expect(capped.crossTemplateDuplicates).toHaveLength(MAX_DUPLICATES_PER_SCOPE);
    expect(capped.omittedCrossDuplicates).toBe(4);
  });

  it("normalizes CRLF and standalone CR line endings consistently for line ranges", () => {
    const crPrompt = `## 标题\r- ${BLOCK_A}\r- ${BLOCK_B}`;
    const crlfPrompt = `## 标题\r\n- ${BLOCK_A}\r\n- ${BLOCK_B}`;
    const result = analyzeTemplatePrompts(
      { id: "tpl_cr", name: "CR", stages: [{ position: 0, name: "S1", promptTemplate: crPrompt }] },
      [{ id: "tpl_crlf", name: "CRLF", stages: [{ position: 0, name: "S2", promptTemplate: crlfPrompt }] }],
    );

    expect(result.summary.crossDuplicateCount).toBe(1);
    expect(result.crossTemplateDuplicates[0]?.templateCount).toBe(2);
    expect(result.crossTemplateDuplicates[0]?.locations[0]).toEqual({
      stagePosition: 0,
      stageName: "S1",
      startLine: 2,
      endLine: 3,
    });
    expect(result.crossTemplateDuplicates[0]?.matches[0]).toMatchObject({
      templateId: "tpl_crlf",
      startLine: 2,
      endLine: 3,
    });
  });

  it("merges consecutive intra-template blocks, caps intra duplicates/locations, and sorts stably", () => {
    const pair = [`- ${BLOCK_A}`, `- ${BLOCK_B}`].join("\n");
    const merged = analyzeTemplatePrompts(
      {
        id: "tpl_intra_merge",
        name: "Intra Merge",
        stages: [
          { position: 0, name: "S1", promptTemplate: pair },
          { position: 1, name: "S2", promptTemplate: pair },
        ],
      },
      [],
    );
    expect(merged.summary.intraDuplicateCount).toBe(1);
    expect(merged.intraTemplateDuplicates[0]?.locations).toEqual([
      { stagePosition: 0, stageName: "S1", startLine: 1, endLine: 2 },
      { stagePosition: 1, stageName: "S2", startLine: 1, endLine: 2 },
    ]);

    const manyStages = Array.from({ length: MAX_MATCHES_PER_DUPLICATE + 3 }, (_, idx) => ({
      position: idx,
      name: `S${idx + 1}`,
      promptTemplate: BLOCK_C,
    }));
    const locCap = analyzeTemplatePrompts({ id: "tpl_loc_cap", name: "Loc Cap", stages: manyStages }, []);
    expect(locCap.intraTemplateDuplicates[0]?.count).toBe(MAX_MATCHES_PER_DUPLICATE + 3);
    expect(locCap.intraTemplateDuplicates[0]?.locations).toHaveLength(MAX_MATCHES_PER_DUPLICATE);
    expect(locCap.intraTemplateDuplicates[0]?.omittedLocations).toBe(3);

    const blocks = Array.from({ length: MAX_DUPLICATES_PER_SCOPE + 3 }, (_, i) =>
      `用于验证同模板重复截断与排序稳定性的第 ${String(i + 1).padStart(2, "0")} 段文本，保证长度明显大于四十字符阈值。`,
    );
    const intraCap = analyzeTemplatePrompts(
      {
        id: "tpl_intra_cap",
        name: "Intra Cap",
        stages: [
          { position: 0, name: "A", promptTemplate: blocks.map((b, i) => `头分隔-${i}\n\n${b}`).join("\n\n") },
          { position: 1, name: "B", promptTemplate: blocks.map((b, i) => `尾分隔-${i}\n\n${b}`).join("\n\n") },
        ],
      },
      [],
    );
    expect(intraCap.summary.intraDuplicateCount).toBe(MAX_DUPLICATES_PER_SCOPE + 3);
    expect(intraCap.intraTemplateDuplicates).toHaveLength(MAX_DUPLICATES_PER_SCOPE);
    expect(intraCap.omittedIntraDuplicates).toBe(3);

    // Ranking: higher count * charCount comes first; ties keep stable first-location order.
    const ranked = analyzeTemplatePrompts(
      {
        id: "tpl_rank",
        name: "Rank",
        stages: [
          { position: 0, name: "A", promptTemplate: `${BLOCK_A}\n\n${BLOCK_B}\n\n${BLOCK_C}` },
          { position: 1, name: "B", promptTemplate: `${BLOCK_A}\n\n${BLOCK_C}` },
          { position: 2, name: "C", promptTemplate: `${BLOCK_C}` },
        ],
      },
      [],
    );
    expect(ranked.intraTemplateDuplicates[0]?.count).toBe(3);
  });

  it("truncates excerpts on code-point boundaries without splitting emoji surrogate pairs", () => {
    const emojiBlock = `${"🚀".repeat(119)}🎉额外内容用于确保超过一百二十字摘要上限并触发安全截断。`;
    const result = analyzeTemplatePrompts(
      {
        id: "tpl_emoji",
        name: "Emoji",
        stages: [
          { position: 0, name: "A", promptTemplate: emojiBlock },
          { position: 1, name: "B", promptTemplate: emojiBlock },
        ],
      },
      [],
    );
    const excerpt = result.intraTemplateDuplicates[0]?.excerpt ?? "";
    expect(excerpt.endsWith("…")).toBe(true);
    // Ensure no lone UTF-16 surrogates appear in the truncated excerpt.
    expect(excerpt).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });
});
