import { describe, expect, it } from "vitest";
import { renderError, type ErrorParams } from "../shared/errors.js";
import { HttpError } from "../server/errors.js";
import { text } from "../server/http/validate.js";
import { errorBody } from "../server/i18n.js";

describe("text length errors", () => {
  it("reports the trimmed UTF-16 length and this field's limit without echoing the value", () => {
    expect(text("  abc😀  ", "标题", 1, 5)).toBe("abc😀");
    const error = capture(() => text("  abc😀  ", "标题", 1, 4));
    expect(error).toMatchObject({ status: 400, code: "bad_field", errorKey: "field.too_long", errorParams: { label: "标题", actual: 5, max: 4 } });
    expect(error.englishMessage).toBeUndefined();
    expect(errorBody(error, { language: "en", explicit: false })).toEqual({ code: "bad_field", message: "Title is too long (length 5, max 4)." });
    expect(error.message).toBe("标题太长（当前 5 个字符，上限 4）。");
    expect(capture(() => text("a", "标题", 0, 0)).message).toBe("标题太长（当前 1 个字符，上限 0）。");
  });

  it("uses the same translated message for explicit English overrides", () => {
    const error = capture(() => text("x".repeat(81), "流程名", 1, 80, { english: true }));
    expect(error.englishMessage).toBe("Workflow name is too long (length 81, max 80).");
  });

  it.each<ErrorParams>([
    {}, { actual: 5 }, { max: 4 }, { actual: "5", max: 4 }, { actual: 5, max: "4" },
    { actual: -1, max: 4 }, { actual: 5, max: -1 }, { actual: 5.1, max: 4 },
    { actual: 5, max: 4.1 }, { actual: Number.MAX_SAFE_INTEGER + 1, max: 4 },
    { actual: 5, max: Infinity }, { actual: NaN, max: 4 },
  ])("keeps both original messages without a valid pair of lengths (%j)", (lengths) => {
    const params = { label: "标题", ...lengths };
    expect(renderError("field.too_long", "zh", params)).toBe("标题太长。");
    expect(renderError("field.too_long", "en", params)).toBe("Title is too long.");
  });
});

function capture(run: () => unknown) {
  try {
    run();
  } catch (error) {
    if (error instanceof HttpError) return error;
    throw error;
  }
  throw new Error("Expected a text validation error");
}
