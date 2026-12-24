import { describe, expect, it } from "vitest";
import { getEventAdapter } from "../server/events/adapters.js";
import { parseRoutingRules, readRoutingRules } from "../server/events/rules.js";
import { HttpError } from "../server/errors.js";

function thrown(run: () => unknown): HttpError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    return error as HttpError;
  }
  expect.fail("expected HttpError");
}

describe("loose inbound event text", () => {
  it("trims labels and optional strings and drops values that are not text", () => {
    const event = getEventAdapter("generic").normalize(new Headers(), "", {
      externalKey: " ext ",
      eventType: " issue ",
      title: " 标题 ",
      body: "   ",
      author: 1,
      priority: "  high  ",
      labels: [" a ", { name: " b " }, "", "  ", { name: "   " }, 3, { name: 1 }, null],
    });
    if ("ignored" in event || "acknowledged" in event) throw new Error("expected a normalized event");
    expect(event.labels).toEqual(["a", "b"]);
    expect(event.priority).toBe("high");
    expect(event.body).toBe("");
    expect(event.author).toBe("");
    expect(event.externalKey).toBe("ext");
  });

  it("treats a non-array label list as empty", () => {
    const event = getEventAdapter("generic").normalize(new Headers(), "", {
      externalKey: "ext",
      eventType: "issue",
      title: "标题",
      labels: "bug",
    });
    if ("ignored" in event || "acknowledged" in event) throw new Error("expected a normalized event");
    expect(event.labels).toEqual([]);
    expect(event.priority).toBeUndefined();
  });
});

describe("routing rule string lists", () => {
  it("trims items, drops blanks, and rejects a bad list with bad_rules", () => {
    const [rule] = parseRoutingRules([{ action: "ignore", match: { labelsAny: [" a ", "  ", "b"] } }]);
    expect(rule?.match?.labelsAny).toEqual(["a", "b"]);

    const mixed = thrown(() => parseRoutingRules([{ action: "ignore", match: { labelsAny: ["a", 1] } }]));
    expect(mixed.status).toBe(400);
    expect(mixed.code).toBe("bad_rules");
    expect(mixed.message).toBe("标签需要是字符串列表。");

    const empty = thrown(() => parseRoutingRules([{ action: "ignore", match: { eventTypes: ["  "] } }]));
    expect(empty.message).toBe("事件类型去掉空白后不能是空列表。");

    const tooMany = thrown(() => parseRoutingRules([{ action: "ignore", match: { priorities: Array.from({ length: 21 }, () => "p") } }]));
    expect(tooMany.message).toBe("优先级太多。");

    const long = thrown(() => parseRoutingRules([{ action: "ignore", match: { labelsAny: ["x".repeat(201)] } }]));
    expect(long.message).toBe("标签太长。");
  });

  it("skips a stored rule whose list is not all strings", () => {
    const raw = JSON.stringify([
      { action: "ignore", match: { labelsAny: [1] } },
      { action: "comment_only", match: { eventTypes: [" a "] } },
    ]);
    expect(readRoutingRules(raw)).toEqual([{ action: "comment_only", match: { eventTypes: ["a"] } }]);
  });
});
