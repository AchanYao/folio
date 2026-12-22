import { describe, expect, it } from "vitest";
import {
  BACKLOG_BOARD_PREVIEW_LIMIT,
  BACKLOG_PROJECT_FOLD_THRESHOLD,
  partitionBacklogBoard,
  type BacklogBoardEntry,
} from "../client/src/lib/backlog-lane.js";
import { compareTaskPriority, type TaskDto } from "../shared/dto/task.js";

function task(partial: Partial<TaskDto> & Pick<TaskDto, "id">): TaskDto {
  return {
    projectId: "prj_a",
    projectName: "Project A",
    title: partial.id,
    description: "",
    status: "backlog",
    priority: "none",
    taskTypeId: null,
    taskType: null,
    ownerType: "human",
    ownerName: "",
    ownerAgentKey: null,
    reviewerName: "",
    nextAction: "",
    acceptanceCriteria: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    completedAt: null,
    closedAt: null,
    closedBy: null,
    closeReason: null,
    templateId: null,
    archiveAgentOnStageDeliver: false,
    archiveWorkspaceOnWorkflowComplete: false,
    reuseStageAgent: false,
    currentStageId: null,
    currentRunId: null,
    workflowState: "idle",
    externalRef: null,
    externalUrl: "",
    externalSourceId: null,
    autoRejectCount: 0,
    maxRejects: 3,
    rejectLimitPrompt: "",
    autoRejectSourceStageId: null,
    worktreeEnabled: null,
    worktreeBase: null,
    ...partial,
  };
}

function makeBatch(projectId: string, projectName: string, count: number, startSec: number): TaskDto[] {
  return Array.from({ length: count }, (_, idx) => {
    const sec = startSec - idx;
    const ts = new Date(Date.UTC(2026, 11, 19, 12, 0, sec)).toISOString();
    return task({
      id: `${projectId}_${idx + 1}`,
      projectId,
      projectName,
      title: `[batch] ${projectName} #${idx + 1}`,
      updatedAt: ts,
    });
  });
}

function totalAccounted(entries: BacklogBoardEntry[], hiddenCount: number): number {
  let sum = hiddenCount;
  for (const entry of entries) {
    sum += entry.kind === "project_group" ? entry.count : 1;
  }
  return sum;
}

describe("partitionBacklogBoard", () => {
  it("exports the agreed fold threshold and preview limit", () => {
    expect(BACKLOG_PROJECT_FOLD_THRESHOLD).toBe(5);
    expect(BACKLOG_BOARD_PREVIEW_LIMIT).toBe(10);
  });

  it("handles empty and single-task inputs without folding or hiding", () => {
    expect(partitionBacklogBoard([], { singleProject: false })).toEqual({ entries: [], hiddenCount: 0 });
    expect(partitionBacklogBoard([], { singleProject: true })).toEqual({ entries: [], hiddenCount: 0 });

    const one = [task({ id: "t1" })];
    const result = partitionBacklogBoard(one, { singleProject: false });
    expect(result.entries).toEqual([{ kind: "task", task: one[0] }]);
    expect(result.hiddenCount).toBe(0);
  });

  it("folds only when a project reaches the threshold of 5 in all-projects view", () => {
    const four = makeBatch("prj_4", "Four", 4, 100);
    const fourResult = partitionBacklogBoard(four, { singleProject: false });
    expect(fourResult.entries.every((entry) => entry.kind === "task")).toBe(true);
    expect(fourResult.entries).toHaveLength(4);
    expect(fourResult.hiddenCount).toBe(0);

    const five = makeBatch("prj_5", "Five", 5, 100);
    const fiveResult = partitionBacklogBoard(five, { singleProject: false });
    expect(fiveResult.entries).toEqual([
      {
        kind: "project_group",
        projectId: "prj_5",
        projectName: "Five",
        count: 5,
        leadTask: five[0],
        waitingCount: 0,
      },
    ]);
    expect(fiveResult.hiddenCount).toBe(0);

    const six = makeBatch("prj_6", "Six", 6, 100);
    const sixResult = partitionBacklogBoard(six, { singleProject: false });
    expect(sixResult.entries).toHaveLength(1);
    expect(sixResult.entries[0]).toMatchObject({ kind: "project_group", count: 6, leadTask: six[0] });
    expect(totalAccounted(sixResult.entries, sixResult.hiddenCount)).toBe(6);
  });

  it("keeps smaller projects visible alongside a 64-task burst and tracks waitingCount", () => {
    const burst = makeBatch("prj_burst", "Batch Project", 64, 500).map((item, idx) =>
      idx === 3 || idx === 9 ? { ...item, workflowState: "waiting_dependencies" as const } : item);
    const dailyA = makeBatch("prj_daily_a", "Daily A", 2, 420);
    const dailyB = makeBatch("prj_daily_b", "Daily B", 1, 410);
    const dailyC = makeBatch("prj_daily_c", "Daily C", 1, 400);
    const ordered = [...burst, ...dailyA, ...dailyB, ...dailyC];

    const result = partitionBacklogBoard(ordered, { singleProject: false });
    expect(result.entries).toHaveLength(5);
    expect(result.entries[0]).toMatchObject({
      kind: "project_group",
      projectId: "prj_burst",
      projectName: "Batch Project",
      count: 64,
      leadTask: burst[0],
      waitingCount: 2,
    });
    expect(result.entries.slice(1).map((entry) => (entry.kind === "task" ? entry.task.id : entry.projectId)))
      .toEqual(["prj_daily_a_1", "prj_daily_a_2", "prj_daily_b_1", "prj_daily_c_1"]);
    expect(result.hiddenCount).toBe(0);
    expect(totalAccounted(result.entries, result.hiddenCount)).toBe(68);
  });

  it("folds multiple projects that hit the threshold independently", () => {
    const a = makeBatch("prj_a", "A", 5, 300);
    const b = makeBatch("prj_b", "B", 7, 250);
    const single = task({ id: "single", projectId: "prj_c", projectName: "C", updatedAt: "2026-12-19T12:04:40.000Z" });
    const ordered = [a[0]!, single, b[0]!, ...a.slice(1), ...b.slice(1)];

    const result = partitionBacklogBoard(ordered, { singleProject: false });
    expect(result.entries.map((entry) => (entry.kind === "project_group" ? `group:${entry.projectId}:${entry.count}` : entry.task.id)))
      .toEqual(["group:prj_a:5", "single", "group:prj_b:7"]);
    expect(result.hiddenCount).toBe(0);
    expect(totalAccounted(result.entries, result.hiddenCount)).toBe(ordered.length);
  });

  it("caps ungrouped ordinary cards at 10 in all-projects view while keeping folded groups", () => {
    const folded = makeBatch("prj_big", "Big", 6, 900);
    const scattered = [
      ...makeBatch("p1", "P1", 4, 800),
      ...makeBatch("p2", "P2", 4, 700),
      ...makeBatch("p3", "P3", 4, 600),
    ];
    const ordered = [scattered[0]!, folded[0]!, ...scattered.slice(1), ...folded.slice(1)];

    const result = partitionBacklogBoard(ordered, { singleProject: false });
    const groups = result.entries.filter((entry) => entry.kind === "project_group");
    const tasks = result.entries.filter((entry) => entry.kind === "task");
    expect(groups).toHaveLength(1);
    expect(tasks).toHaveLength(10);
    expect(result.hiddenCount).toBe(2);
    expect(totalAccounted(result.entries, result.hiddenCount)).toBe(18);
  });

  it("never folds in single-project view and truncates strictly after 10 items", () => {
    const ten = makeBatch("prj_a", "A", 10, 200);
    expect(partitionBacklogBoard(ten, { singleProject: true })).toMatchObject({
      hiddenCount: 0,
    });
    expect(partitionBacklogBoard(ten, { singleProject: true }).entries).toHaveLength(10);

    const fifteen = makeBatch("prj_a", "A", 15, 200);
    const result = partitionBacklogBoard(fifteen, { singleProject: true });
    expect(result.entries.every((entry) => entry.kind === "task")).toBe(true);
    expect(result.entries).toHaveLength(10);
    expect(result.hiddenCount).toBe(5);
    expect(totalAccounted(result.entries, result.hiddenCount)).toBe(15);
  });

  it("positions folded project groups according to the caller sort order (updated vs priority)", () => {
    const batch = makeBatch("prj_batch", "Batch", 5, 100).map((item, idx) =>
      idx === 4 ? { ...item, priority: "urgent" as const, title: "Urgent inside batch" } : item);
    const other = task({
      id: "tsk_other",
      projectId: "prj_other",
      projectName: "Other",
      priority: "high",
      updatedAt: "2026-12-19T12:05:00.000Z",
    });

    const byUpdated = [other, ...batch];
    const updatedResult = partitionBacklogBoard(byUpdated, { singleProject: false });
    expect(updatedResult.entries.map((e) => (e.kind === "project_group" ? e.projectId : e.task.id)))
      .toEqual(["tsk_other", "prj_batch"]);
    expect(updatedResult.entries[1]).toMatchObject({ kind: "project_group", leadTask: batch[0] });

    const byPriority = [...byUpdated].sort(compareTaskPriority);
    const priorityResult = partitionBacklogBoard(byPriority, { singleProject: false });
    expect(priorityResult.entries.map((e) => (e.kind === "project_group" ? e.projectId : e.task.id)))
      .toEqual(["prj_batch", "tsk_other"]);
    expect(priorityResult.entries[0]).toMatchObject({
      kind: "project_group",
      leadTask: { id: "prj_batch_5", title: "Urgent inside batch" },
    });
  });
});
