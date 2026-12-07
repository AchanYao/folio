import { describe, expect, it } from "vitest";
import { compareFinishedDesc, finishedAt, type FinishedTask } from "../client/src/lib/finished-lane.js";

function item(partial: Partial<FinishedTask> & Pick<FinishedTask, "id" | "status">): FinishedTask {
  return {
    updatedAt: "2026-01-01T00:00:00.000Z",
    completedAt: null,
    closedAt: null,
    ...partial,
  };
}

describe("finished lane ordering", () => {
  it("reads each result's own finish time and treats a blank as missing", () => {
    expect(finishedAt(item({ id: "d", status: "done", completedAt: "2026-02-01T00:00:00.000Z", closedAt: "2026-03-01T00:00:00.000Z" })))
      .toBe("2026-02-01T00:00:00.000Z");
    expect(finishedAt(item({ id: "c", status: "closed", completedAt: "2026-04-01T00:00:00.000Z", closedAt: "2026-03-01T00:00:00.000Z" })))
      .toBe("2026-03-01T00:00:00.000Z");
    expect(finishedAt(item({ id: "n", status: "done", completedAt: null, updatedAt: "2026-08-01T00:00:00.000Z" }))).toBeNull();
    expect(finishedAt(item({ id: "e", status: "closed", closedAt: "" }))).toBeNull();
    expect(finishedAt(item({ id: "b", status: "backlog", completedAt: "2026-08-01T00:00:00.000Z" }))).toBeNull();
  });

  it("orders recorded finish times ahead of edits and missing times, then updatedAt and id", () => {
    const tasks = [
      item({ id: "done-old-edited", status: "done", completedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-08-01T00:00:00.000Z" }),
      item({ id: "closed-newer", status: "closed", closedAt: "2026-03-01T00:00:00.000Z", updatedAt: "2026-03-01T00:00:00.000Z" }),
      item({ id: "done-tie", status: "done", completedAt: "2026-02-01T00:00:00.000Z", updatedAt: "2026-02-02T00:00:00.000Z" }),
      item({ id: "closed-tie", status: "closed", closedAt: "2026-02-01T00:00:00.000Z", updatedAt: "2026-02-02T00:00:00.000Z" }),
      item({ id: "done-same-clock-older-edit", status: "done", completedAt: "2026-02-01T00:00:00.000Z", updatedAt: "2026-02-01T00:00:00.000Z" }),
      item({ id: "missing-newest-edit", status: "done", completedAt: null, updatedAt: "2026-09-01T00:00:00.000Z" }),
      item({ id: "missing-b", status: "closed", closedAt: "", updatedAt: "2026-04-01T00:00:00.000Z" }),
      item({ id: "missing-a", status: "closed", closedAt: null, updatedAt: "2026-04-01T00:00:00.000Z" }),
    ];
    expect([...tasks].sort(compareFinishedDesc).map((task) => task.id)).toEqual([
      "closed-newer",
      "done-tie",
      "closed-tie",
      "done-same-clock-older-edit",
      "done-old-edited",
      "missing-newest-edit",
      "missing-b",
      "missing-a",
    ]);
  });
});
