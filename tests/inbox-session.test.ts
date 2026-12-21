import { expect, it } from "vitest";
import { createDetailCache } from "../client/src/lib/detail-cache.js";
import {
  applyLiveInbox,
  completeInboxItem,
  freezeInbox,
  inboxPosition,
  mergeInboxPending,
  nextUnhandled,
  reopenInboxTask,
  resortInbox,
  sortInbox,
} from "../client/src/lib/inbox-session.js";
import { inboxSelectionFromSearch, inboxSelectionPath } from "../client/src/lib/page-route.js";
import { readInboxAfterAction, writeInboxAfterAction } from "../client/src/lib/inbox-preference.js";
import type { InboxItemDto } from "../shared/dto/inbox.js";

function item(taskId: string, extra: Partial<InboxItemDto> = {}): InboxItemDto {
  return {
    taskId,
    title: taskId,
    projectName: "Folio",
    status: "in_progress",
    priority: "none",
    reason: "awaiting_review",
    detail: "waiting",
    updatedAt: "2026-12-14T00:00:00.000Z",
    stageKind: "human_only",
    stageName: "Review",
    workflowState: "waiting_human",
    waitingSince: "2026-12-14T00:00:00.000Z",
    blockedDependentsCount: 0,
    blockedDependents: [],
    rejectRisk: { level: "none", count: 0, softLimit: 3, hardLimit: 6, parked: false },
    waitingActor: { kind: "reviewer", label: "Owner" },
    ...extra,
  };
}

it("freezes order, keeps new inbox rows pending, and refreshes fields in place", () => {
  const first = [item("a"), item("b"), item("c")];
  const session = freezeInbox(first, first, "b");
  const live = [item("a", { title: "A2" }), item("c", { title: "C2" }), item("d", { title: "New" })];
  const next = applyLiveInbox(session, live);
  expect(next.session.rows.map((row) => row.item.taskId)).toEqual(["a", "b", "c"]);
  expect(next.session.rows[0]?.item.title).toBe("A2");
  expect(next.session.rows[1]?.departed).toBe(true);
  expect(next.selectedDeparted).toBe(true);
  expect(next.session.pending.map((row) => row.taskId)).toEqual(["d"]);
  const merged = mergeInboxPending(next.session, live, "priority");
  expect(merged.rows.map((row) => row.item.taskId)).toEqual(["a", "c", "d"]);
  expect(merged.pending).toEqual([]);
});

it("marks the current row handled for stay, and advances to the next unhandled row", () => {
  const rows = [item("a"), item("b"), item("c")];
  const session = freezeInbox(rows, rows, "a");
  const stayed = completeInboxItem(session, "a", "stay");
  expect(stayed.nextId).toBeNull();
  expect(stayed.session.rows.find((row) => row.item.taskId === "a")).toMatchObject({ handled: true, departed: true });
  expect(stayed.session.selectedId).toBe("a");

  const advanced = completeInboxItem(session, "a", "auto_next");
  expect(advanced.nextId).toBe("b");
  expect(advanced.session.rows.map((row) => row.item.taskId)).toEqual(["b", "c"]);

  const wrapped = completeInboxItem(freezeInbox(rows, rows, "c"), "c", "auto_next");
  expect(wrapped.nextId).toBe("a");
  const done = completeInboxItem(freezeInbox([item("only")], [item("only")], "only"), "only", "auto_next");
  expect(done.nextId).toBeNull();
  expect(done.session.rows).toEqual([]);
});

it("skips handled and departed rows when choosing the next item", () => {
  const session = freezeInbox([item("a"), item("b"), item("c")], [item("a"), item("b"), item("c")], "a");
  session.rows[1] = { ...session.rows[1]!, handled: true, departed: true };
  expect(nextUnhandled(session.rows, "a")).toBe("c");
  expect(inboxPosition(session, "c")).toEqual({ index: 3, total: 3 });
});

it("reorders only the frozen rows and can reopen a handled task", () => {
  const server = [item("a"), item("b", { blockedDependentsCount: 2 }), item("c", { waitingSince: "2026-12-01T00:00:00.000Z" })];
  const session = freezeInbox(server, server, "a");
  expect(resortInbox(session, "impact", server).rows.map((row) => row.item.taskId)).toEqual(["b", "a", "c"]);
  expect(sortInbox(server, "waiting").map((row) => row.taskId)).toEqual(["c", "a", "b"]);
  const reopened = reopenInboxTask(completeInboxItem(session, "a", "auto_next").session, item("a", { title: "Back" }));
  expect(reopened.selectedId).toBe("a");
  expect(reopened.rows.at(-1)).toMatchObject({ handled: true, departed: true, item: { title: "Back" } });
});

it("refreshes priority in place without jumping, then re-sorts only frozen rows on explicit priority sort", () => {
  const initial = [item("a", { priority: "medium" }), item("b", { priority: "low" }), item("c", { priority: "none" })];
  const session = freezeInbox(initial, initial, "a");
  // Mark "b" as handled so it stays frozen even though it left live.
  const handled = completeInboxItem(session, "b", "stay").session;
  // Live reorders "c" ahead of "a" after priority edits, drops "b", and adds pending "d".
  const live = [item("c", { priority: "urgent" }), item("a", { priority: "low" }), item("d", { priority: "urgent" })];
  const refreshed = applyLiveInbox(handled, live);
  // Background refresh keeps frozen order and updates priority in place.
  expect(refreshed.session.rows.map((row) => [row.item.taskId, row.item.priority])).toEqual([
    ["a", "low"],
    ["b", "low"],
    ["c", "urgent"],
  ]);
  expect(refreshed.session.pending.map((row) => row.taskId)).toEqual(["d"]);

  // Explicit switch back to "priority" re-sorts frozen rows using latest live order,
  // appends departed/handled "b" at the end, does not pull in pending "d", and preserves flags & selectedId.
  const resorted = resortInbox(refreshed.session, "priority", live);
  expect(resorted.rows.map((row) => [row.item.taskId, row.item.priority, row.handled, row.departed])).toEqual([
    ["c", "urgent", false, false],
    ["a", "low", false, false],
    ["b", "low", true, true],
  ]);
  expect(resorted.priorityOrder).toEqual(["c", "a", "b"]);
  expect(resorted.pending.map((row) => row.taskId)).toEqual(["d"]);
  expect(resorted.selectedId).toBe("b");
});

it("stores the inbox preference per device and round-trips the inbox address", () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
  };
  expect(readInboxAfterAction(storage)).toBe("stay");
  writeInboxAfterAction("auto_next", storage);
  expect(readInboxAfterAction(storage)).toBe("auto_next");
  expect(inboxSelectionPath({ taskId: "a/b c" })).toBe("/?inbox=a%2Fb%20c");
  expect(inboxSelectionFromSearch("?inbox=a%2Fb%20c")).toEqual({ taskId: "a/b c", done: false });
  expect(inboxSelectionFromSearch(inboxSelectionPath({ done: true }).slice(1))).toEqual({ taskId: null, done: true });
  expect(inboxSelectionFromSearch("?inbox=")).toEqual({ taskId: null, done: false });
});

it("keeps the newest detail reads and drops the oldest", () => {
  const cache = createDetailCache<string>(2);
  cache.set("a", "A");
  cache.set("b", "B");
  expect(cache.get("a")).toBe("A");
  cache.set("c", "C");
  expect(cache.get("b")).toBeNull();
  expect(cache.get("c")).toBe("C");
});
