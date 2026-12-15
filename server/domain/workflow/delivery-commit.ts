import { HttpError } from "../../errors.js";
import { emitFolioEvent } from "../../events/bus.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { DeskStore } from "../../store/index.js";
import type { ProjectRow, TaskLinkRow, TaskRow } from "../../store/tasks.js";
import type { TaskStageRow } from "../../store/workflow.js";
import { assertTaskNotClosed } from "../task-closure.js";
import type { WorkflowArchive } from "../workflow-archive.js";
import type { CreationFlow } from "./creation.js";
import { ownUnreachableRun, workflowCloseBlocked, type StageMaterial, type WorkflowActor } from "./rules.js";

// One delivery, one write. commit() lands the whole transition — run delivered,
// tokens revoked, stage delivered, next stage materialized or the task parked —
// inside a single store.transaction, and returns what must happen after that
// transaction is durable. settle() then emits the event, starts the successor,
// archives, and drains slots. Nothing here decides whether a delivery is allowed;
// the engine and the workflow rules own that.

export type DeliveryFollowUp = {
  taskId: string;
  projectId: string;
  stageEvent: { stageRunId: string; summary: string; at: string } | null;
  launch: { run: StageRunRow; token: string } | null;
  dueDelayRunId: string | null;
};

export type DeliveryCommitHost = {
  assertCanDeliver(run: StageRunRow, actor: WorkflowActor): void;
  unmetBlocks(taskId: string): TaskLinkRow[];
  markWaiting(task: TaskRow, links: TaskLinkRow[], stageId?: string): void;
  humanBlockHeld(task: TaskRow): boolean;
  captureCachedUsage(run: StageRunRow): void;
  forgetRun(runId: string): void;
  advanceTurnGeneration(runId: string): void;
  activity(taskId: string, actor: WorkflowActor, kind: string, body: string): void;
  materializeStage(
    task: TaskRow, stage: TaskStageRow, project: ProjectRow, actor: WorkflowActor, now: string, queueWithoutRun: boolean,
  ): StageMaterial | null;
  deliverDueDelay(taskId: string, runId: string, responseFinished?: Promise<boolean>): Promise<void>;
  evaluateBlockedDependents(taskId: string): Promise<void>;
  flushReadyWaits(): Promise<void>;
  drainWaitingSlots(projectId: string): Promise<void>;
  stamp(): string;
};

export type DeliveryCommitDeps = {
  store: DeskStore;
  archive: WorkflowArchive;
  creation: CreationFlow;
  host: DeliveryCommitHost;
};

export class DeliveryCommit {
  constructor(private readonly deps: DeliveryCommitDeps) {}

  commit(
    task: TaskRow,
    run: StageRunRow,
    stage: TaskStageRow,
    next: TaskStageRow | null,
    advance: boolean,
    actor: WorkflowActor,
    summary: string,
  ): DeliveryFollowUp {
    const { store, host } = this.deps;
    const now = host.stamp();
    return store.transaction(() => {
      const freshTask = store.tasks.getTask(task.id);
      const freshRun = store.runs.getStageRun(run.id);
      if (!freshTask || !freshRun || freshRun.task_id !== task.id) throw new HttpError(404, "not_found", "阶段运行不存在。");
      if (freshTask.current_run_id && freshTask.current_run_id !== freshRun.id) {
        throw new HttpError(409, "not_current", "这次运行已经不是当前阶段。");
      }
      if (actor.tokenId) {
        const token = store.auth.getRunToken(actor.tokenId);
        if (!token || token.revoked_at !== null || token.task_id !== task.id || token.stage_run_id !== freshRun.id) {
          throw new HttpError(401, "agent_auth", "令牌无效或已吊销。");
        }
      }
      assertTaskNotClosed(freshTask);
      host.assertCanDeliver(freshRun, actor);
      // 末段停靠要在写入和 forgetRun 之前拒绝。事务回滚盖不住内存里的跟踪。
      const ownOutageDelivery = ownUnreachableRun(freshRun, actor) && !store.collaboration.humanBlockMarked(task.id);
      if (!next && !ownOutageDelivery && workflowCloseBlocked(store, freshTask, freshRun)) {
        throw new HttpError(409, "workflow_blocked", "任务受阻或已失败，不能结单。");
      }
      host.captureCachedUsage(freshRun);
      store.runs.updateStageRun(freshRun.id, {
        status: "delivered",
        error: null,
        delivery_summary: summary,
        delivered_by: actor.name,
        finished_at: now,
        updated_at: now,
        auto_reject_parked: 0,
        reuse_baseline_json: null,
      });
      store.auth.revokeRunTokens(freshRun.id, now);
      store.workflow.updateTaskStage(stage.id, { status: "delivered", updated_at: now });
      host.activity(task.id, actor, "stage_delivered", `${stage.name} 已交付。${summary ? ` ${summary}` : ""}`.trim());
      store.workflow.appendTaskEvent({
        type: "stage.delivered",
        taskId: freshTask.id,
        projectId: freshTask.project_id,
        stageId: stage.id,
        stageRunId: freshRun.id,
        at: now,
        payload: { stageName: stage.name, summary },
      });
      host.forgetRun(freshRun.id);
      store.events.markLaunchingEventsStarted(task.id, "started");
      let launch: DeliveryFollowUp["launch"] = null;
      let dueDelayRunId: string | null = null;
      if (next && advance) {
        const unmet = host.unmetBlocks(freshTask.id);
        if (unmet.length > 0) {
          host.markWaiting(freshTask, unmet, next.id);
        } else {
        const project = store.tasks.getProject(freshTask.project_id);
        if (!project) throw new HttpError(404, "not_found", "项目不存在。");
        const materialized = host.materializeStage(freshTask, next, project, actor, now, false);
        if (materialized?.kind === "agent") launch = { run: materialized.run, token: materialized.token };
        if (materialized?.kind === "delay" && materialized.run.wake_at && materialized.run.wake_at <= now) dueDelayRunId = materialized.run.id;
        }
      } else if (next) {
        const humanHeld = host.humanBlockHeld(freshTask);
        store.tasks.updateTask(task.id, {
          workflow_state: "waiting_human",
          ...(humanHeld ? {} : { status: "awaiting_review" as const }),
          current_stage_id: stage.id,
          updated_at: now,
        });
      } else {
        // 末段 delay 和 auto_advance=1 已由 completeWorkflowTask 直接结单。
        // 留在这里的只有显式 auto_advance=0 的末段，停下等人工验收。
        store.tasks.updateTask(task.id, { status: "awaiting_review", workflow_state: "waiting_human", updated_at: now });
        const note = actor.kind === "system" ? "定时等待已到期，等人类确认完成。" : "最后阶段已由代理交付，等人类确认完成。";
        host.activity(task.id, { kind: "system", name: "Folio" }, "awaiting_review", note);
      }
      host.advanceTurnGeneration(freshRun.id);
      return {
        taskId: task.id,
        projectId: task.project_id,
        stageEvent: { stageRunId: freshRun.id, summary, at: now },
        launch,
        dueDelayRunId,
      };
    });
  }

  async settle(follow: DeliveryFollowUp, awaitRemote: boolean, responseFinished?: Promise<boolean>): Promise<void> {
    const { store, archive, creation, host } = this.deps;
    if (follow.stageEvent) {
      emitFolioEvent({
        type: "stage_delivered",
        taskId: follow.taskId,
        stageRunId: follow.stageEvent.stageRunId,
        at: follow.stageEvent.at,
        payload: { summary: follow.stageEvent.summary },
      });
    }
    const launch = follow.launch ? creation.spawnAgent(follow.launch.run, follow.launch.token) : undefined;
    archive.enqueue(follow.taskId, follow.stageEvent?.stageRunId ?? null, null, responseFinished, launch);
    const remote = (async () => {
      if (launch) await launch;
      if (follow.dueDelayRunId) {
        const delayRun = store.runs.getStageRun(follow.dueDelayRunId);
        if (delayRun?.status === "waiting_timer") {
          try {
            await host.deliverDueDelay(delayRun.task_id, delayRun.id, responseFinished);
          } catch (error: unknown) {
            // 前一阶段已经提交。人工受阻时到期 delay 不能结单，但这次 409 不能把已交付的阶段报成失败。
            if (!(error instanceof HttpError) || error.status !== 409 || error.code !== "workflow_blocked") throw error;
            console.error("[folio] timer", `${error.status} ${error.code}`);
          }
        }
      }
      await host.evaluateBlockedDependents(follow.taskId);
      await host.flushReadyWaits();
      await host.drainWaitingSlots(follow.projectId);
    })();
    if (awaitRemote) {
      await remote;
      return;
    }
    void remote.catch((error: unknown) => {
      console.error("[folio] delivery", error instanceof Error ? error.name : "error");
    });
  }
}