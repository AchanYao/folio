import { isStageTimeoutSeconds, resolveEffectiveTimeout } from "@shared/stage-timeout.js";
import { newId } from "../../crypto.js";
import { HttpError, httpError } from "../../errors.js";
import { emitFolioEvent } from "../../events/bus.js";
import { redactSensitiveText } from "../../redact.js";
import { readTimeoutPolicy } from "../../timeout-settings.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";
import type { TaskStageRow } from "../../store/workflow.js";
import { assertTaskNotClosed, isTaskClosed } from "../task-closure.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import type { DeliveryFollowUp, CompleteWorkflowInput } from "./delivery-commit.js";
import {
  assertExpectedRun,
  assertPaseoAction,
  classifyStart,
  humanBlockHeld,
  observedPermissions,
  requireTask,
  type ExternalStartStatus,
  type WorkflowActor,
} from "./rules.js";

// Time. Three separate clocks meet here and none of them may turn into work by
// itself: the poll interval that sweeps due timers, an agent stage's timeout
// (escalate only, never cancel or complete), and a delay stage's wake_at (deliver).
// External event starts are settled by the same reads, because "did this start"
// is the same question as "is this task out of launching".

export type TimersHost = {
  stopped(): boolean;
  now(): Date;
  stamp(): string;
  knownSecrets(): string[];
  activity(taskId: string, actor: WorkflowActor, kind: string, body: string, at?: string): void;
  exclusive<T>(runId: string, fn: () => Promise<T>): Promise<T>;
  commitDelivery(
    task: TaskRow,
    run: StageRunRow,
    stage: TaskStageRow,
    next: TaskStageRow | null,
    advance: boolean,
    actor: WorkflowActor,
    summary: string,
    nextAction: string,
  ): DeliveryFollowUp;
  settleDelivery(follow: DeliveryFollowUp): void;
  completeWorkflowTask(taskId: string, actor: WorkflowActor, input: CompleteWorkflowInput): void;
  startWorkflow(taskId: string, actor: WorkflowActor, options?: { deferRemote?: boolean }): Promise<void>;
};

export type TimersDeps = { store: FolioStore; clock: () => Date; timerPollMs: number; demo?: boolean; host: TimersHost };

export class Timers {
  private timer: NodeJS.Timeout | undefined;
  private sweep: Promise<void> = Promise.resolve();

  constructor(private readonly deps: TimersDeps) {}

  private get store(): FolioStore {
    return this.deps.store;
  }

  arm(): void {
    if (this.deps.timerPollMs > 0 && !this.timer) {
      this.timer = setInterval(() => {
        this.kick();
      }, this.deps.timerPollMs);
      this.timer.unref();
    }
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.sweep;
  }

  async processDueTimers(nowDate?: Date): Promise<void> {
    const job = this.sweep.then(() => this.sweepDueTimers(nowDate));
    this.sweep = job.then(
      () => undefined,
      () => undefined,
    );
    return job;
  }

  private kick(): void {
    void this.processDueTimers().catch((error: unknown) => {
      console.error("[folio] timer", error instanceof Error ? error.name : "error");
    });
  }

  private async sweepDueTimers(nowDate?: Date): Promise<void> {
    const started = performance.now();
    try {
      if (this.deps.host.stopped()) return;
      const now = nowDate ?? this.deps.clock();
      const nowIso = now.toISOString();
      const policy = readTimeoutPolicy(this.store);
      for (const candidate of this.store.runs.listStageTimeoutCandidates(nowIso, policy.defaultTimeoutSeconds)) {
        const applyTimeout = () => {
          const run = this.store.runs.getStageRun(candidate.id);
          if (!run || run.kind !== "agent" || run.status !== "running" || run.timeout_escalated_at
            || run.paseo_unreachable_at || run.auto_reject_parked === 1) return null;
          const task = this.store.tasks.getTask(run.task_id);
          const stage = this.store.workflow.getActiveTaskStage(run.task_stage_id);
          if (!task || task.current_run_id !== run.id || task.current_stage_id !== stage?.id || isTaskClosed(task)
            || task.workflow_state !== "running" || stage.kind !== "agent"
            || observedPermissions(this.store, run).length > 0) return null;
          const currentPolicy = readTimeoutPolicy(this.store);
          const isTriage = Boolean(this.store.timeoutTriage?.isTriageTask(task.id));
          const effective = resolveEffectiveTimeout({
            stageKind: stage.kind,
            stageTimeoutSeconds: stage.timeout_seconds,
            stageTimeoutEscalation: stage.timeout_escalation,
            isTriageTask: isTriage,
            defaultTimeoutSeconds: currentPolicy.defaultTimeoutSeconds,
          });
          if (!effective) return null;
          const timeoutSeconds = effective.seconds;
          const startedAt = Date.parse(run.started_at);
          const deadline = Math.max(startedAt + timeoutSeconds * 1000, run.timeout_snoozed_until ? Date.parse(run.timeout_snoozed_until) : 0);
          if (!Number.isFinite(deadline) || now.getTime() < deadline) return null;
          const escalationCount = (run.timeout_escalation_count ?? 0) + 1;
          const mode = effective.escalation;
          this.store.runs.updateStageRun(run.id, {
            timeout_escalated_at: nowIso,
            timeout_snoozed_until: null,
            timeout_escalation_count: escalationCount,
            timeout_source: effective.source,
            timeout_effective_seconds: timeoutSeconds,
            updated_at: nowIso,
          });
          const canTriage = currentPolicy.triageEnabled
            && !this.deps.demo
            && !isTriage
            && run.external_session !== 1
            && !humanBlockHeld(this.store, task);
          if (canTriage) {
            this.store.timeoutTriage?.insertPending({
              id: newId("trg"),
              sourceTaskId: task.id,
              sourceStageId: stage.id,
              sourceRunId: run.id,
              escalationCount,
              sourceTimeoutSource: effective.source,
              now: nowIso,
            });
          }
          const suppressedFromInbox = effective.source === "site_default"
            && Boolean(this.store.timeoutTriage?.getBySourceRunEscalation(run.id, escalationCount));
          const elapsed = Math.floor((now.getTime() - startedAt) / 1000);
          const sourceLabel = effective.source === "site_default" ? "全局默认" : "阶段设置";
          this.deps.host.activity(task.id, { kind: "system", name: "Folio" }, "stage_timeout_escalated",
            `「${stage.name}」已运行 ${elapsed} 秒（阈值 ${timeoutSeconds} 秒，来源：${sourceLabel}）。未自动取消、重跑或通过。`, nowIso);
          this.store.workflow.appendTaskEvent({
            type: "stage.timeout_escalated",
            taskId: task.id,
            projectId: task.project_id,
            stageId: stage.id,
            stageRunId: run.id,
            at: nowIso,
            payload: {
              stageName: stage.name,
              timeoutSeconds,
              escalationCount,
              mode,
              timeoutSource: effective.source,
              suppressedFromInbox,
            },
          });
          reconcileInboxNotificationTasks(this.store, [task.id], { now: nowIso });
          return {
            timeoutSeconds,
            escalationCount,
            mode,
            timeoutSource: effective.source,
            suppressedFromInbox,
          };
        };
        const payload = this.store.transaction(applyTimeout);
        if (payload) emitFolioEvent({ type: "stage.timeout_escalated", taskId: candidate.task_id, stageRunId: candidate.id, at: nowIso, payload });
      }
      const due = this.store.runs.listDueTimerStageRuns(nowIso);
      await Promise.all(due.map((run) => this.finishDueTimer(run.id)));
    } finally {
      this.store.observability.observeTimerSweep(performance.now() - started);
    }
  }

  private async finishDueTimer(runId: string): Promise<void> {
    try {
      await this.completeTimer(runId);
    } catch (error: unknown) {
      if (error instanceof HttpError && error.status === 409) {
        console.error("[folio] timer", `${error.status} ${error.code}`);
        return;
      }
      throw error;
    }
  }

  private async completeTimer(runId: string): Promise<void> {
    const follow = await this.deps.host.exclusive(runId, async () => {
      if (this.deps.host.stopped()) return null;
      const current = this.store.runs.getStageRun(runId);
      if (!current || current.status !== "waiting_timer") return null;
      const task = this.store.tasks.getTask(current.task_id);
      const stage = this.store.workflow.getTaskStage(current.task_stage_id);
      if (!task || !stage) return null;
      const next = this.store.workflow.listTaskStages(task.id).find((item) => item.position > stage.position) ?? null;
      if (!next) {
        this.deps.host.completeWorkflowTask(task.id, { kind: "system", name: "定时器" }, {
          summary: "定时等待已到期",
          stageRunId: current.id,
        });
        return null;
      }
      return this.deps.host.commitDelivery(task, current, stage, next, true, { kind: "system", name: "定时器" }, "定时等待已到期", "");
    });
    if (!follow) return;
    this.deps.host.settleDelivery(follow);
  }

  async snoozeTimeout(taskId: string, stageId: string, actor: WorkflowActor, input: { expectedRunId: string; extendSeconds?: number }): Promise<void> {
    if (actor.kind !== "human") throw httpError(403, "forbidden", "workflow.snooze_human_only");
    const now = this.deps.clock();
    this.store.transaction(() => {
      const task = requireTask(this.store, taskId);
      assertTaskNotClosed(task);
      assertExpectedRun(task, input.expectedRunId);
      const run = task.current_run_id ? this.store.runs.getStageRun(task.current_run_id) : null;
      const stage = this.store.workflow.getActiveTaskStage(stageId);
      if (task.current_stage_id !== stageId || run?.task_stage_id !== stageId || !stage || stage.task_id !== taskId) {
        throw httpError(409, "stale_run", "workflow.run_not_current");
      }
      assertPaseoAction(run, actor);
      if (run.kind !== "agent" || run.status !== "running" || !run.timeout_escalated_at
        || run.auto_reject_parked === 1 || task.workflow_state !== "running" || observedPermissions(this.store, run).length > 0) {
        throw httpError(409, "timeout_not_active", "workflow.timeout_not_active");
      }
      const policy = readTimeoutPolicy(this.store);
      const seconds = input.extendSeconds ?? stage.timeout_seconds ?? run.timeout_effective_seconds ?? policy.defaultTimeoutSeconds;
      if (!isStageTimeoutSeconds(seconds)) {
        throw httpError(400, "bad_field", "workflow.extend_seconds_invalid");
      }
      const until = new Date(now.getTime() + seconds * 1000).toISOString();
      const nowIso = now.toISOString();
      this.store.timeoutTriage?.cancelPendingForRun(run.id, nowIso, "source_snoozed");
      this.store.runs.updateStageRun(run.id, { timeout_escalated_at: null, timeout_snoozed_until: until, updated_at: nowIso });
      this.deps.host.activity(taskId, actor, "stage_timeout_snoozed", `「${stage.name}」继续等待，超时提醒延后至 ${until}。`, nowIso);
      reconcileInboxNotificationTasks(this.store, [taskId], { now: nowIso });
    });
  }

  async resumePendingExternalStarts(): Promise<void> {
    for (const row of this.store.events.listPendingExternalStarts()) {
      if (this.deps.host.stopped()) return;
      if (!row.task_id) continue;
      const task = this.store.tasks.getTask(row.task_id);
      if (!task) continue;
      if (task.workflow_state !== "idle") {
        const outcome = this.externalStartOutcome(task.id);
        this.store.events.setExternalEventStart(row.id, outcome.status, outcome.error);
        continue;
      }
      try {
        await this.deps.host.startWorkflow(task.id, { kind: "system", name: "Folio" }, { deferRemote: true });
        if (this.deps.host.stopped()) return;
        const outcome = this.externalStartOutcome(task.id);
        this.store.events.setExternalEventStart(row.id, outcome.status, outcome.error);
      } catch (error) {
        if (this.deps.host.stopped()) return;
        if (error instanceof HttpError && error.code === "no_template") {
          this.store.events.setExternalEventStart(row.id, "skipped_no_template", null);
          continue;
        }
        const reason = redactSensitiveText(error instanceof Error ? error.message : "流程没有启动。", this.deps.host.knownSecrets());
        this.store.events.setExternalEventStart(row.id, "failed", reason);
      }
    }
  }

  private externalStartOutcome(taskId: string): { status: ExternalStartStatus; error: string | null } {
    const outcome = classifyStart(this.store, taskId);
    const error = outcome.error ? redactSensitiveText(outcome.error, this.deps.host.knownSecrets()) : null;
    if (outcome.status === "launching" || outcome.status === "queued" || outcome.status === "failed" || outcome.status === "started") {
      return { status: outcome.status, error };
    }
    return { status: "failed", error: error ?? "流程没有启动。" };
  }

  settleLaunchingEvents(): void {
    for (const row of this.store.events.listExternalEventsByStart("launching")) {
      if (!row.task_id) continue;
      const outcome = this.externalStartOutcome(row.task_id);
      if (outcome.status === "launching") continue;
      this.store.events.setExternalEventStart(row.id, outcome.status, outcome.error);
    }
  }

  settleLaunchingExternalEvents(taskId: string, status: "started"): void {
    if (!this.launchReached(taskId)) return;
    this.store.events.markLaunchingEventsStarted(taskId, status);
  }

  private launchReached(taskId: string): boolean {
    const task = this.store.tasks.getTask(taskId);
    if (!task) return false;
    if (
      task.workflow_state === "waiting_human"
      || task.workflow_state === "waiting_timer"
      || task.workflow_state === "awaiting_delivery"
      || task.workflow_state === "completed"
    ) {
      return true;
    }
    const run = task.current_run_id ? this.store.runs.getStageRun(task.current_run_id) : null;
    if (run?.status === "delivered") return true;
    return task.workflow_state === "running" && run !== null && run.status !== "starting";
  }
}