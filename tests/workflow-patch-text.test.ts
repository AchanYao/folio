import { describe, expect, it } from "vitest";
import { HttpError } from "../server/errors.js";
import { parseWorkflowPatchBody } from "../server/workflow-patch-parse.js";

function thrown(run: () => unknown): HttpError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    return error as HttpError;
  }
  expect.fail("expected HttpError");
}

function fieldsOf(fields: Record<string, unknown>): Record<string, unknown> {
  const parsed = parseWorkflowPatchBody({
    expectedStageId: "stg_1",
    expectedRunId: "run_1",
    reason: "改阶段说明",
    ops: [{ op: "update_stage", stageId: "stg_1", fields }],
  });
  const op = parsed.ops[0];
  if (!op || op.op !== "update_stage") throw new Error("expected update_stage");
  return op.fields as unknown as Record<string, unknown>;
}

describe("workflow patch text", () => {
  it("keeps surrounding whitespace when the minimum length is zero", () => {
    const prompt = " \n提示词 \n";
    expect(fieldsOf({ promptTemplate: prompt }).prompt_template).toBe(prompt);
    expect(fieldsOf({ promptTemplate: "" }).prompt_template).toBe("");
    expect(fieldsOf({ promptTemplate: " ".repeat(20000) }).prompt_template).toBe(" ".repeat(20000));
  });

  it("trims a required field but measures the cap on the raw string", () => {
    expect(fieldsOf({ name: "  阶段  " }).name).toBe("阶段");
    const padded = ` ${"a".repeat(80)}`;
    const error = thrown(() => fieldsOf({ name: padded }));
    expect(error.status).toBe(400);
    expect(error.code).toBe("bad_field");
    expect(error.message).toBe("阶段名长度不符合要求。");
    expect(error.englishMessage).toBe("阶段名 has an invalid length.");
  });

  it("uses one length error for empty and over-long values, and an explicit type message", () => {
    const empty = thrown(() => fieldsOf({ name: "   " }));
    expect(empty.message).toBe("阶段名长度不符合要求。");
    expect(empty.englishMessage).toBe("阶段名 has an invalid length.");
    const long = thrown(() => fieldsOf({ promptTemplate: "x".repeat(20001) }));
    expect(long.message).toBe("阶段说明长度不符合要求。");
    expect(long.englishMessage).toBe("阶段说明 has an invalid length.");
    const kind = thrown(() => fieldsOf({ name: 1 }));
    expect(kind.status).toBe(400);
    expect(kind.code).toBe("bad_field");
    expect(kind.message).toBe("阶段名需要是文字。");
    expect(kind.englishMessage).toBe("阶段名 must be text.");
  });
});
