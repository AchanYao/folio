import { describe, expect, it } from "vitest";
import { isStageTimeoutSeconds, STAGE_TIMEOUT_MAX_SECONDS, STAGE_TIMEOUT_MIN_SECONDS } from "../shared/stage-timeout.js";
import { STAGE_TIMEOUT_MAX_SECONDS as exportedMax, STAGE_TIMEOUT_MIN_SECONDS as exportedMin } from "../shared/types.js";

describe("stage timeout seconds", () => {
  it("keeps the inclusive 60-second and 30-day bounds, including the types re-export", () => {
    expect(STAGE_TIMEOUT_MIN_SECONDS).toBe(60);
    expect(STAGE_TIMEOUT_MAX_SECONDS).toBe(2_592_000);
    expect(exportedMin).toBe(STAGE_TIMEOUT_MIN_SECONDS);
    expect(exportedMax).toBe(STAGE_TIMEOUT_MAX_SECONDS);
    expect(isStageTimeoutSeconds(60)).toBe(true);
    expect(isStageTimeoutSeconds(2_592_000)).toBe(true);
  });

  it("rejects out-of-range numbers and non-integers", () => {
    for (const value of [59, 2_592_001, 60.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(isStageTimeoutSeconds(value)).toBe(false);
    }
  });

  it("rejects strings, booleans, null, and undefined", () => {
    for (const value of ["60", true, false, null, undefined]) {
      expect(isStageTimeoutSeconds(value)).toBe(false);
    }
  });
});
