import { expect, it } from "vitest";
import {
  boardReviewNextTarget,
  boardReviewPosition,
  completeBoardReviewItem,
  freezeBoardReview,
  markBoardReviewDeparted,
  nextUnhandledReview,
  reopenBoardReviewTask,
  selectBoardReviewTask,
} from "../client/src/features/board/review-queue.js";

it("freezes visible awaiting_review tasks in order without duplicates", () => {
  const session = freezeBoardReview(
    [
      { id: "t1", title: "Task 1" },
      { id: "t2", title: "Task 2" },
      { id: "t1", title: "Task 1 dup" },
      { id: "t3", title: "Task 3" },
    ],
    "t2",
  );
  expect(session.selectedId).toBe("t2");
  expect(session.rows).toEqual([
    { taskId: "t1", title: "Task 1", handled: false, departed: false },
    { taskId: "t2", title: "Task 2", handled: false, departed: false },
    { taskId: "t3", title: "Task 3", handled: false, departed: false },
  ]);
  expect(boardReviewPosition(session, "t2")).toEqual({ index: 2, total: 3 });
  expect(boardReviewPosition(session, "missing")).toBeNull();
  expect(boardReviewPosition(session, null)).toBeNull();
});

it("finds the next unhandled and undeparted item forward first, then wraps around", () => {
  const rows = [
    { taskId: "t1", title: "1", handled: false, departed: false },
    { taskId: "t2", title: "2", handled: true, departed: true },
    { taskId: "t3", title: "3", handled: false, departed: true },
    { taskId: "t4", title: "4", handled: false, departed: false },
  ];
  expect(nextUnhandledReview(rows, "t1")).toBe("t4");
  expect(nextUnhandledReview(rows, "t4")).toBe("t1");
  expect(nextUnhandledReview(rows.map((r) => ({ ...r, handled: true })), "t1")).toBeNull();
  expect(nextUnhandledReview([{ taskId: "t1", title: "1", handled: false, departed: false }], "t1")).toBeNull();
});

it("marks handled items in stay mode, keeps position, and drops them when selecting another task", () => {
  const initial = freezeBoardReview(
    [
      { id: "t1", title: "One" },
      { id: "t2", title: "Two" },
      { id: "t3", title: "Three" },
    ],
    "t1",
  );
  const stayed = completeBoardReviewItem(initial, "t1", "stay");
  expect(stayed.nextId).toBeNull();
  expect(stayed.session.selectedId).toBe("t1");
  expect(stayed.session.rows[0]).toEqual({ taskId: "t1", title: "One", handled: true, departed: true });
  expect(boardReviewNextTarget(stayed.session, "t1")).toBe("t2");

  const moved = selectBoardReviewTask(stayed.session, "t2");
  expect(moved.selectedId).toBe("t2");
  expect(moved.rows.map((r) => r.taskId)).toEqual(["t2", "t3"]);
  expect(boardReviewPosition(moved, "t2")).toEqual({ index: 1, total: 2 });

  // Handling the last item in stay mode lets Next wrap to the earlier unhandled item.
  const stayedLast = completeBoardReviewItem(moved, "t3", "stay");
  expect(boardReviewNextTarget(stayedLast.session, "t3")).toBe("t2");

  // While browsing an unhandled item, Next steps to the adjacent item even if it is departed.
  const withDeparted = markBoardReviewDeparted(initial, "t2");
  expect(withDeparted.rows[1]).toEqual({ taskId: "t2", title: "Two", handled: false, departed: true });
  expect(boardReviewNextTarget(withDeparted, "t1")).toBe("t2");
});

it("removes items and advances in auto_next mode until caught up, and reopens handled tasks", () => {
  const initial = freezeBoardReview(
    [
      { id: "t1", title: "One" },
      { id: "t2", title: "Two" },
      { id: "t3", title: "Three" },
    ],
    "t2",
  );
  const step1 = completeBoardReviewItem(initial, "t2", "auto_next");
  expect(step1.nextId).toBe("t3");
  expect(step1.session.selectedId).toBe("t3");
  expect(step1.session.rows.map((r) => r.taskId)).toEqual(["t1", "t3"]);

  const step2 = completeBoardReviewItem(step1.session, "t3", "auto_next");
  expect(step2.nextId).toBe("t1");
  expect(step2.session.selectedId).toBe("t1");
  expect(step2.session.rows.map((r) => r.taskId)).toEqual(["t1"]);

  const reopened = reopenBoardReviewTask(step2.session, { taskId: "t3", title: "Three" });
  expect(reopened.selectedId).toBe("t3");
  expect(reopened.rows.find((r) => r.taskId === "t3")).toEqual({ taskId: "t3", title: "Three", handled: true, departed: true });

  const step3 = completeBoardReviewItem(step2.session, "t1", "auto_next");
  expect(step3.nextId).toBeNull();
  expect(step3.session.selectedId).toBeNull();
  expect(step3.session.rows).toEqual([]);

  // Reopen works even after the queue is empty.
  const reopenedEmpty = reopenBoardReviewTask(step3.session, { taskId: "t1", title: "One" });
  expect(reopenedEmpty.selectedId).toBe("t1");
  expect(reopenedEmpty.rows).toEqual([{ taskId: "t1", title: "One", handled: true, departed: true }]);
});

it("keeps session reference unchanged when marking a missing or already departed row", () => {
  const initial = freezeBoardReview([{ id: "t1", title: "One" }], "t1");
  expect(markBoardReviewDeparted(initial, "missing")).toBe(initial);
  const departed = markBoardReviewDeparted(initial, "t1");
  expect(departed).not.toBe(initial);
  expect(markBoardReviewDeparted(departed, "t1")).toBe(departed);
});
