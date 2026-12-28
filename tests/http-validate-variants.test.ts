import { describe, expect, it } from "vitest";
import { HttpError } from "../server/errors.js";
import { errorBody } from "../server/i18n.js";
import {
  optionalId,
  optionalRequiredText,
  optionalText,
  parseStatus,
  requiredText,
  text,
} from "../server/http/validate.js";

const ENGLISH = { language: "en", explicit: true } as const;

function thrown(run: () => unknown): HttpError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    return error as HttpError;
  }
  expect.fail("expected HttpError");
}

/** The English the human interface shows for a thrown validation error. */
function english(error: HttpError): string {
  return errorBody(error, ENGLISH).message;
}

describe("text english option", () => {
  it("keeps templated English off unless the caller asks for an explicit message", () => {
    const plain = thrown(() => text(1, "方案说明", 0, 20));
    expect(plain.status).toBe(400);
    expect(plain.code).toBe("bad_field");
    expect(plain.message).toBe("方案说明需要是文字。");
    expect(plain.englishMessage).toBeUndefined();
    expect(english(plain)).toBe("Proposal description must be a string.");

    const bilingual = thrown(() => text(1, "方案说明", 0, 20, { english: true }));
    expect(bilingual.message).toBe("方案说明需要是文字。");
    expect(bilingual.englishMessage).toBe("方案说明 must be text.");
  });

  it("leaves an unregistered field label as it is", () => {
    const unknown = thrown(() => text(1, "自定义字段", 0, 20));
    expect(unknown.message).toBe("自定义字段需要是文字。");
    expect(english(unknown)).toBe("自定义字段 must be a string.");
  });

  it("uses cannot-be-empty and too-long English only when requested", () => {
    const empty = thrown(() => text("  ", "流程名", 1, 80, { english: true }));
    expect(empty.message).toBe("流程名不能为空。");
    expect(empty.englishMessage).toBe("流程名 cannot be empty.");
    const long = thrown(() => text("x".repeat(81), "流程名", 1, 80, { english: true }));
    expect(long.message).toBe("流程名太长（当前 81 个字符，上限 80）。");
    expect(long.englishMessage).toBe("Workflow name is too long (length 81, max 80).");

    const plain = thrown(() => text("  ", "标题", 1, 80));
    expect(plain.englishMessage).toBeUndefined();
    expect(english(plain)).toBe("Title cannot be empty.");
    expect(text("  ok  ", "流程名", 1, 80, { english: true })).toBe("ok");
  });
});

describe("requiredText", () => {
  it("rejects non-strings and blank strings with one empty message and no length cap", () => {
    for (const value of [1, null, {}, true, "", "   "]) {
      const error = thrown(() => requiredText(value, "任务"));
      expect(error.status).toBe(400);
      expect(error.code).toBe("bad_field");
      expect(error.message).toBe("任务不能为空。");
      expect(error.englishMessage).toBeUndefined();
      expect(english(error)).toBe("Task cannot be empty.");
    }
    const long = "x".repeat(500);
    expect(requiredText(`  ${long}  `, "任务")).toBe(long);
  });

  it("attaches an explicit required English message when asked", () => {
    const error = thrown(() => requiredText("  ", "会话", { english: true }));
    expect(error.message).toBe("会话不能为空。");
    expect(error.englishMessage).toBe("会话 is required.");
    expect(english(error)).toBe("会话 is required.");
  });
});

describe("parseStatus", () => {
  it("accepts known statuses, trims them, and blocks closed and patched done", () => {
    expect(parseStatus(" in_progress ")).toBe("in_progress");
    expect(parseStatus("done", "accept")).toBe("done");
    expect(parseStatus("awaiting_review", "patch")).toBe("awaiting_review");

    const unknown = thrown(() => parseStatus("later"));
    expect(unknown.status).toBe(400);
    expect(unknown.code).toBe("bad_status");
    expect(unknown.message).toBe("不认识的状态。");
    expect(unknown.englishMessage).toBeUndefined();
    expect(english(unknown)).toBe("Unknown status.");

    const closed = thrown(() => parseStatus("closed", "accept"));
    expect(closed.status).toBe(400);
    expect(closed.code).toBe("bad_status");
    expect(closed.message).toBe("请使用专用关闭操作。");

    const done = thrown(() => parseStatus("done"));
    expect(done.status).toBe(403);
    expect(done.code).toBe("human_accept_required");
    expect(done.message).toBe("完成只能由人在待验收时点验收通过。");
    expect(english(done)).toBe("Only a human can mark a task done by accepting it while it awaits acceptance.");

    const kind = thrown(() => parseStatus(1, "patch"));
    expect(kind.code).toBe("bad_field");
    expect(kind.message).toBe("状态需要是文字。");
  });
});

describe("optional id and text", () => {
  it("treats null and undefined as omitted and caps a present id at 80", () => {
    expect(optionalId(undefined, "阶段")).toBeUndefined();
    expect(optionalId(null, "阶段")).toBeUndefined();
    expect(optionalId("  stg_1  ", "阶段")).toBe("stg_1");
    const blank = thrown(() => optionalId("   ", "阶段"));
    expect(blank.message).toBe("阶段不能为空。");
    const long = thrown(() => optionalId("s".repeat(81), "模板阶段"));
    expect(long.code).toBe("bad_field");
    expect(long.message).toBe("模板阶段太长（当前 81 个字符，上限 80）。");
    expect(long.englishMessage).toBeUndefined();
    const kind = thrown(() => optionalId(1, "阶段"));
    expect(kind.message).toBe("阶段需要是文字。");
  });

  it("rejects null for an optional required id and keeps the spaced id label", () => {
    expect(optionalRequiredText(undefined, "id ")).toBeUndefined();
    const missing = thrown(() => optionalRequiredText(null, "id "));
    expect(missing.status).toBe(400);
    expect(missing.code).toBe("bad_field");
    expect(missing.message).toBe("id 不能为空。");
    expect(missing.englishMessage).toBeUndefined();
    expect(thrown(() => optionalRequiredText("   ", "id ")).message).toBe("id 不能为空。");
    expect(thrown(() => optionalRequiredText(1, "id ")).message).toBe("id 不能为空。");
    expect(optionalRequiredText(` ${"a".repeat(200)} `, "id ")).toBe("a".repeat(200));
  });

  it("omits empty optional text and still rejects blank or non-string values", () => {
    expect(optionalText(undefined, "名称", 80)).toBeUndefined();
    expect(optionalText(null, "名称", 80)).toBeUndefined();
    expect(optionalText("", "名称", 80)).toBeUndefined();
    expect(optionalText("  名称  ", "名称", 80)).toBe("名称");
    const blank = thrown(() => optionalText("   ", "名称", 80));
    expect(blank.message).toBe("名称不能为空。");
    expect(blank.englishMessage).toBeUndefined();
    const kind = thrown(() => optionalText(1, "名称", 80));
    expect(kind.message).toBe("名称需要是文字。");
    const long = thrown(() => optionalText("n".repeat(81), "名称", 80));
    expect(long.message).toBe("名称太长（当前 81 个字符，上限 80）。");
  });
});