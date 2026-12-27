import { describe, expect, it } from "vitest";
import { HttpError } from "../server/errors.js";
import { errorBody } from "../server/i18n.js";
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

/** The English the human interface renders for a parsed field error. */
function englishOf(error: HttpError): string {
  return errorBody(error, { language: "en", explicit: true }).message;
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
    expect(englishOf(error)).toBe("Stage name has an invalid length.");
  });

  it("rejects empty required fields and reports the invalid field type", () => {
    const empty = thrown(() => fieldsOf({ name: "   " }));
    expect(empty.message).toBe("阶段名长度不符合要求。");
    expect(englishOf(empty)).toBe("Stage name has an invalid length.");
    const kind = thrown(() => fieldsOf({ name: 1 }));
    expect(kind.status).toBe(400);
    expect(kind.code).toBe("bad_field");
    expect(kind.message).toBe("阶段名需要是文字。");
    expect(englishOf(kind)).toBe("Stage name must be a string.");
  });

  it("rejects overlong blank text even when the old or new stage is bound", () => {
    for (const fields of [{}, { sharedPromptId: "ptpl_1" }, { sharedPromptId: null }]) {
      const error = thrown(() => fieldsOf({ ...fields, promptTemplate: " \t\n".repeat(6667) }));
      expect(error).toMatchObject({ status: 400, code: "bad_field", message: "阶段说明长度不符合要求。" });
      expect(englishOf(error)).toBe("Stage description has an invalid length.");
    }
    const error = thrown(() => fieldsOf({ sharedPromptId: null, promptTemplate: "x".repeat(20_001) }));
    expect(error).toMatchObject({ status: 400, code: "bad_field" });
  });
});
