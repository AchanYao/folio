import { describe, expect, it } from "vitest";
import type { FolioStore } from "../server/store/index.js";
import type { TaskStageRow } from "../server/store/workflow.js";
import type { StageRunRow } from "../server/store/stage-runs.js";
import type { TaskRow } from "../server/store/tasks.js";
import { buildInbox } from "../server/domain/inbox.js";

describe("inbox recovery reasons", () => {
  it("picks communication interruption over a generic blocked row while the marker is set", () => {
    const items = inbox({ status: "blocked", workflow_state: "blocked" }, { status: "running", paseo_unreachable_at: "2026-11-30T06:00:00.000Z", paseo_unreachable_reason: "transport closed (code 1006)" });
    expect(items).toHaveLength(1);
    expect(items[0]?.reason).toBe("paseo_unreachable");
    expect(items[0]?.priority).toBe("none");
    expect(items[0]?.detail).toContain("与 Paseo 通信中断");
    expect(items[0]?.detail).toContain("transport closed (code 1006)");
    expect(items.some((item) => item.reason === "permission")).toBe(false);
  });

  it("marks an awaiting_delivery run with an error as an execution error", () => {
    const items = inbox({ status: "in_progress", workflow_state: "awaiting_delivery" }, { status: "awaiting_delivery", error: "disk full（/tmp/folio）" });
    expect(items.map((item) => item.reason)).toEqual(["execution_error"]);
    expect(items[0]?.detail).toContain("disk full（/tmp/folio）");
    expect(items[0]?.detail).toContain("可以在 Paseo 里继续，或在 Folio 里通过或打回。");
  });

  it("keeps a plain awaiting_delivery reason when the run has no error", () => {
    const items = inbox({ status: "in_progress", workflow_state: "awaiting_delivery" }, { status: "awaiting_delivery", error: null });
    expect(items.map((item) => item.reason)).toEqual(["awaiting_delivery"]);
  });

  it("does not reinterpret a terminal error run as an execution error", () => {
    const items = inbox({ status: "blocked", workflow_state: "failed" }, { status: "error", error: "remote closed" });
    expect(items.map((item) => item.reason)).toEqual(["workflow_failed"]);
  });
});

function inbox(task: Partial<TaskRow>, runPatch: Partial<StageRunRow>) {
  const taskRow = {
    id: "tsk_1",
    title: "断联恢复",
    project_name: "Folio",
    status: "in_progress",
    workflow_state: "running",
    current_stage_id: "stg_1",
    current_run_id: "run_1",
    max_rejects: 3,
    auto_reject_count: 0,
    updated_at: "2026-11-30T06:00:00.000Z",
    ...task,
  } as TaskRow;
  const stage = {
    id: "stg_1",
    task_id: taskRow.id,
    kind: "agent",
    name: "开发",
    position: 0,
  } as TaskStageRow;
  const stageRun = {
    id: "run_1",
    task_id: taskRow.id,
    task_stage_id: stage.id,
    kind: "agent",
    status: "running",
    auto_reject_parked: 0,
    spawn_nonce: null,
    unreconciled_nonce: null,
    error: null,
    paseo_unreachable_at: null,
    paseo_unreachable_reason: null,
    ...runPatch,
  } as StageRunRow;
  const store = {
    knownSecrets: () => [],
    tasks: {
      listTasks: () => [taskRow],
      listDispatches: () => [],
    },
    runs: {
      getStageRun: (id: string) => (id === stageRun.id ? stageRun : null),
    },
    workflow: {
      listTaskStages: () => [stage],
    },
  } as unknown as FolioStore;
  return buildInbox(store);
}