import { describe, expect, it } from "vitest";
import { assembleScheduleImportDraft, scheduleImportExternalRef } from "../server/paseo/schedule-task-draft.js";

const source = {
  connectionId: "con_host",
  connectionName: "早报机",
  scheduleId: "sch_morning",
  scheduleName: "早报",
  prompt: "汇总今天的变更",
  runId: "run_1",
  scheduledFor: "2026-12-01T01:00:00.000Z",
  startedAt: "2026-12-01T01:00:01.000Z",
  endedAt: "2026-12-01T01:00:09.000Z",
  agentId: "agt_1",
  workspaceId: "ws_1",
  output: "发现登录页文案过期，需要跟进。",
};

describe("schedule import draft", () => {
  it("keeps the source header and the exact redacted output when it fits", () => {
    const draft = assembleScheduleImportDraft(source);
    expect(draft.title).toBe("定时运行待办：早报");
    expect(draft.description).toContain("早报机");
    expect(draft.description).toContain("con_host");
    expect(draft.description).toContain("早报");
    expect(draft.description).toContain("sch_morning");
    expect(draft.description).toContain("汇总今天的变更");
    expect(draft.description).toContain("run_1");
    expect(draft.description).toContain("2026-12-01T01:00:00.000Z");
    expect(draft.description).toContain("agt_1");
    expect(draft.description).toContain("ws_1");
    expect(draft.description.endsWith(source.output)).toBe(true);
    expect(draft.truncation).toEqual({
      truncated: false,
      originalOutputLength: source.output.length,
      savedOutputLength: source.output.length,
      maxDescriptionLength: 20_000,
    });
    expect(draft.description.length).toBeLessThanOrEqual(20_000);
    expect(assembleScheduleImportDraft(source).description).toBe(draft.description);
  });

  it("truncates on a UTF-16 boundary, keeps the header, and records both lengths", () => {
    const output = "😀".repeat(15_000);
    const draft = assembleScheduleImportDraft({ ...source, output });
    expect(output.length).toBe(30_000);
    expect(draft.description.length).toBeLessThanOrEqual(20_000);
    expect(hasLoneSurrogate(draft.description)).toBe(false);
    expect(draft.truncation.truncated).toBe(true);
    expect(draft.truncation.originalOutputLength).toBe(30_000);
    expect(draft.truncation.savedOutputLength).toBeLessThan(30_000);
    expect(draft.truncation.savedOutputLength % 2).toBe(0);
    expect(draft.description).toContain(`原脱敏输出 ${draft.truncation.originalOutputLength} 个字符`);
    expect(draft.description).toContain(`保留 ${draft.truncation.savedOutputLength} 个字符`);
    expect(draft.description).toContain("con_host");
    expect(draft.description).toContain("sch_morning");
    expect(draft.description).toContain("run_1");
    const body = draft.description.split("\n\n输出\n")[1]?.split("\n\n[已截断]")[0];
    expect(body).toBe("😀".repeat(draft.truncation.savedOutputLength / 2));
  });

  it("caps a huge header field without dropping the source ids or the title limit", () => {
    const draft = assembleScheduleImportDraft({
      ...source,
      connectionName: "机".repeat(2_000),
      scheduleName: "报".repeat(2_000),
      prompt: "摘".repeat(5_000),
      output: "短输出",
    });
    expect(draft.description).toContain("con_host");
    expect(draft.description).toContain("sch_morning");
    expect(draft.description).toContain("run_1");
    expect(draft.description.endsWith("短输出")).toBe(true);
    expect(draft.title.length).toBeLessThanOrEqual(160);
    expect(draft.title.startsWith("定时运行待办：")).toBe(true);
    expect(draft.description.length).toBeLessThanOrEqual(20_000);
  });

  it("builds an external ref that keeps each id distinct", () => {
    expect(scheduleImportExternalRef("con a", "sch/b", "run?c")).toBe(
      "paseo-schedule:con%20a/sch%2Fb/run%3Fc",
    );
  });
});

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xDC00 && next <= 0xDFFF)) return true;
      index += 1;
      continue;
    }
    if (code >= 0xDC00 && code <= 0xDFFF) return true;
  }
  return false;
}
