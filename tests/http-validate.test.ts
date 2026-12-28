import { describe, expect, it } from "vitest";
import { HttpError } from "../server/errors.js";
import { requiredRunId, text } from "../server/http/validate.js";

function thrown(run: () => unknown): HttpError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    return error as HttpError;
  }
  expect.fail("expected HttpError");
}

describe("request validation primitives", () => {
  it("rejects a non-string and keeps the Chinese type message", () => {
    for (const value of [1, null, undefined, { text: "x" }, true]) {
      const error = thrown(() => text(value, "标题", 1, 80));
      expect(error.status).toBe(400);
      expect(error.code).toBe("bad_field");
      expect(error.message).toBe("标题需要是文字。");
      expect(error.englishMessage).toBeUndefined();
    }
  });

  it("trims surrounding whitespace and accepts both length bounds", () => {
    expect(text("  ab  ", "标题", 2, 2)).toBe("ab");
    expect(text("a", "标题", 0, 1)).toBe("a");
    expect(text("   ", "标题", 0, 10)).toBe("");
  });

  it("reports a short value as empty and a long value as too long", () => {
    const short = thrown(() => text(" a ", "标题", 2, 4));
    expect(short.status).toBe(400);
    expect(short.code).toBe("bad_field");
    expect(short.message).toBe("标题不能为空。");
    expect(short.englishMessage).toBeUndefined();
    const long = thrown(() => text("  abcde  ", "标题", 1, 4));
    expect(long.status).toBe(400);
    expect(long.code).toBe("bad_field");
    expect(long.message).toBe("标题太长（当前 5 个字符，上限 4）。");
  });

  it("requires expectedRunId and treats only the three empty sentinels as absent", () => {
    const missing = thrown(() => requiredRunId(undefined));
    expect(missing.status).toBe(400);
    expect(missing.code).toBe("expected_run_required");
    expect(missing.message).toBe("请传入当前运行节点 expectedRunId 以防止并发误操作。");
    expect(missing.englishMessage).toBeUndefined();
    expect(requiredRunId(null)).toBeNull();
    expect(requiredRunId("")).toBeNull();
    expect(requiredRunId("none")).toBeNull();
    expect(requiredRunId(" none ")).toBe("none");
  });

  it("trims a real run id and keeps the 80-character field limit", () => {
    expect(requiredRunId("  run_1  ")).toBe("run_1");
    const exact = "r".repeat(80);
    expect(requiredRunId(`  ${exact}  `)).toBe(exact);
    const long = thrown(() => requiredRunId("r".repeat(81)));
    expect(long.code).toBe("bad_field");
    expect(long.message).toBe("运行太长（当前 81 个字符，上限 80）。");
    const kind = thrown(() => requiredRunId(1));
    expect(kind.code).toBe("bad_field");
    expect(kind.message).toBe("运行需要是文字。");
    const blank = thrown(() => requiredRunId("   "));
    expect(blank.code).toBe("bad_field");
    expect(blank.message).toBe("运行不能为空。");
  });
});
