import { describe, expect, it } from "vitest";
import { touchAutoScrollDelta } from "../client/src/features/board/touch-autoscroll.js";

describe("touch auto-scroll delta", () => {
  it("stays idle in the middle and accelerates toward both edges up to the clamp", () => {
    expect(touchAutoScrollDelta(200, 0, 400)).toBe(0);
    expect(touchAutoScrollDelta(388, 0, 400)).toBeCloseTo(11);
    expect(touchAutoScrollDelta(450, 0, 400)).toBe(14);
    expect(touchAutoScrollDelta(12, 0, 400)).toBeCloseTo(-11);
    expect(touchAutoScrollDelta(-50, 0, 400)).toBe(-14);
    expect(touchAutoScrollDelta(50, 0, 0)).toBe(0);
  });
});
