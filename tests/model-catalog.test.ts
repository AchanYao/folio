import { describe, expect, it } from "vitest";
import { locateModel, modelChoices } from "../client/src/lib/model-catalog.js";

describe("model catalog", () => {
  const model = { id: "team/model", thinkingOptions: [{ id: "high", label: "High" }] };
  const provider = { id: "p", modes: [{ id: "auto", label: "Auto" }], models: [model] };
  const catalog = { providers: [provider] };

  it("preserves ordering and full model IDs after the provider separator", () => {
    expect(modelChoices({ providers: [provider, { id: "q", modes: [], models: [{ id: "other" }] }] })).toEqual(["p/team/model", "q/other"]);
    expect(locateModel(catalog, "p/team/model")).toEqual({ provider, model });
  });

  it("preserves the distinction between defaults and a missing model on a known provider", () => {
    expect(modelChoices(null)).toEqual([]);
    expect(locateModel(null, "p/team/model")).toEqual({ provider: null, model: null });
    expect(locateModel(catalog, "")).toEqual({ provider: null, model: null });
    expect(locateModel(catalog, "p")).toEqual({ provider: null, model: null });
    expect(locateModel(catalog, "missing/team/model")).toEqual({ provider: null, model: null });
    expect(locateModel(catalog, "p/unknown")).toEqual({ provider, model: null });
  });
});
