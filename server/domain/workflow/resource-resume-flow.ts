import type { NormalizedAgent } from "@shared/dto/connection.js";
import type { ReviewBriefDeliveryReceiptDto } from "@shared/dto/review-brief.js";
import type { RuntimeInterruptedCause, RuntimeInterruptedInfo } from "@shared/dto/workflow.js";
import { isAgentWaitingOnWork } from "@shared/liveness.js";
import { parseResourceResumeJson, type ResourceResumeRecord } from "@shared/resource-pools.js";
import type { FolioStore } from "../../store/index.js";
import type { ReviewBriefRow } from "../../store/review-briefs.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";
import type { TaskStageRow } from "../../store/workflow.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import type { WorkflowPaseoPort } from "../ports/paseo.js";
import { sameEndpoint } from "../ports/paseo-helpers.js";
import { evaluateUnifiedAdmission, type AdmissionEligibility } from "../resource-pools/admission.js";
import { computeUsageSnapshot, deriveEntryHoldings } from "../resource-pools/demand.js";
import {
  claimQueuedResumeInTx,
  reconcileUnknownResume,
  registerResumeIntentInTx,
  settleResumeSendResultInTx,
  type ClaimedQueuedResume,
} from "../resource-pools/resume.js";
import { MAX_INTERRUPTED_RESUMES } from "../runtime-interrupted.js";
import { alignContinueIntentInTx } from "./continue-intent.js";
import { observeContinueIfPending, recoverContinueSendingStartup } from "./continue-observation.js";
import { parsePendingSwitch } from "./model-switch-state.js";
import { MAX_CREATE_RETRIES, observedPermissions, OPEN_RUN_STATUS } from "./rules.js";
import {
  approvalAnnotationsFromMeta,
  dispatchQueuedCreateRetry,
  interruptedInfo,
  OUTAGE_DELIVERY_RETRY_PROMPT,
  parkRunForQueuedResumeInTx,
  runCreateRetryWithSafetyNet,
  RUNTIME_INTERRUPTED_RESUME_PROMPT,
  sendBriefContinuePayload,
  sendInterruptedPayload,
  sendOutagePayload,
  type BriefContinueApprovalAnnotations,
  type ResourceResumeDeps,
  type ResourceResumeHost,
} from "./resource-resume-senders.js";

export { OUTAGE_DELIVERY_RETRY_PROMPT, RUNTIME_INTERRUPTED_RESUME_PROMPT, type ResourceResumeDeps, type ResourceResumeHost };

export type BriefContinuePlan =
  | { kind: "skip"; reason: string; hostName: string | null }
  | { kind: "queued"; hostName: string | null; record: ResourceResumeRecord }
  | { kind: "send_now"; hostName: string | null; record: ResourceResumeRecord; runId: string; rev: number; decisionCount: number; approvalAnnotations?: BriefContinueApprovalAnnotations };

/**
 * Coordinates same-run resource-admitted resume intents across all five triggers
 * (`brief_continue`, `outage`, `interrupted`, `switch_model`, `create_retry`),
 * startup recovery of in-flight `sending` intents, external-resume observation
 * checks, and human-only `unknown` reconciliation.
 */
export class ResourceResumeFlow {
  private readonly inFlightSendIds = new Set<string>();
  private readonly deferredInterrupted = new Map<string, NormalizedAgent>();

  constructor(private readonly deps: ResourceResumeDeps) {}

  clearDeferredConflict(runId: string): void {
    this.deferredInterrupted.delete(runId);
  }

  recheckDeferredConflict(runId: string): void {
    if (this.host.stopped() || !this.store.isOpen()) return;
    const latestRun = this.store.runs.getStageRun(runId);
    const task = latestRun ? this.store.tasks.getTask(latestRun.task_id) : null;
    if (!latestRun || !task || task.current_run_id !== latestRun.id) {
      this.deferredInterrupted.delete(runId);
      return;
    }
    if (latestRun.resource_resume_json) return;
    if (latestRun.outage_delivery_blocked_at) {
      this.host.track(this.host.reconcileRun(latestRun.id));
      return;
    }
    const deferredAgent = this.deferredInterrupted.get(runId);
    if (!deferredAgent) return;
    this.deferredInterrupted.delete(runId);
    this.host.track(this.host.exclusive(runId, () => this.recheckDeferredInterrupted(runId, deferredAgent)));
  }

  private async recheckDeferredInterrupted(runId: string, deferredAgent: NormalizedAgent): Promise<void> {
    if (this.host.stopped() || !this.store.isOpen()) return;
    const fresh = this.store.runs.getStageRun(runId);
    const task = fresh ? this.store.tasks.getTask(fresh.task_id) : null;
    if (
      !fresh || !task || task.current_run_id !== fresh.id
      || fresh.status !== "awaiting_delivery"
      || fresh.paseo_runtime_collected !== 1
      || fresh.resource_resume_json
      || !fresh.connection_id
      || !fresh.paseo_agent_id
    ) {
      return;
    }
    const conn = this.store.connections.getConnection(fresh.connection_id);
    if (!conn || !sameEndpoint(fresh, conn) || !this.bridge.isLive(conn.id)) return;
    let liveAgent: NormalizedAgent | null;
    try {
      liveAgent = await this.bridge.inspectLive(conn.id, fresh.paseo_agent_id);
    } catch {
      return;
    }
    if (
      this.host.stopped()
      || !liveAgent
      || liveAgent.archivedAt != null
      || liveAgent.status !== "closed"
      || liveAgent.resumable === false
      || liveAgent.pendingPermissions.length > 0
      || isAgentWaitingOnWork(liveAgent)
      || liveAgent.updatedAt !== deferredAgent.updatedAt
    ) {
      return;
    }
    const latest = this.store.runs.getStageRun(runId);
    if (!latest || latest.resource_resume_json) return;
    await this.requestInterruptedResume(latest, liveAgent, { fromDeferredConflict: true });
  }

  private async withInFlightSend<T>(messageId: string, fn: () => Promise<T>): Promise<T> {
    this.inFlightSendIds.add(messageId);
    try {
      return await fn();
    } finally {
      this.inFlightSendIds.delete(messageId);
    }
  }

  private get store(): FolioStore {
    return this.deps.store;
  }

  private get bridge(): WorkflowPaseoPort {
    return this.deps.bridge;
  }

  private get host(): ResourceResumeHost {
    return this.deps.host;
  }

  /** Called inside `decideReviewBrief` approval transaction for `continue_stage`. */
  prepareBriefContinueInTx(
    task: TaskRow,
    brief: ReviewBriefRow,
    rev: number,
    decisionCount: number,
    now: string,
    approvalAnnotations?: BriefContinueApprovalAnnotations,
  ): BriefContinuePlan {
    const runId = brief.active_run_id;
    if (!runId) return { kind: "skip", reason: "no_agent", hostName: null };
    const run = this.store.runs.getStageRun(runId);
    if (!run || run.task_id !== task.id) return { kind: "skip", reason: "no_agent", hostName: null };
    const connection = run.connection_id ? this.store.connections.getConnection(run.connection_id) : null;
    const hostName = connection?.name?.trim() || null;
    if (!this.deps.drivers.require(run.driver_type ?? "paseo").capabilities.interactiveChat) return { kind: "skip", reason: "driver_unsupported", hostName };
    if (!run.paseo_agent_id) return { kind: "skip", reason: "no_agent", hostName: null };
    if (!sameEndpoint(run, connection)) return { kind: "skip", reason: "endpoint_changed", hostName };
    if (task.current_run_id !== run.id || (run.status !== "running" && run.status !== "awaiting_delivery")) {
      return { kind: "skip", reason: "target_changed", hostName };
    }
    if (this.host.hasPendingAgentArchive(run.id)) return { kind: "skip", reason: "archiving", hostName };

    const messageId = `brief-continue:${brief.id}:v${rev}:${run.id}`;
    const annMeta = approvalAnnotations && approvalAnnotations.count > 0
      ? { approvalAnnotationCount: approvalAnnotations.count, approvalAnnotationRefs: approvalAnnotations.refs.slice(0, 15) }
      : undefined;
    const registered = registerResumeIntentInTx(this.store, {
      taskId: task.id,
      runId: run.id,
      kind: "brief_continue",
      messageId,
      sourceRef: brief.id,
      connectionId: connection.id,
      endpointGeneration: connection.endpoint_generation,
      agentId: run.paseo_agent_id,
      now,
      meta: { briefId: brief.id, rev, decisionCount, ...annMeta },
      throwOnConflict: true,
      eligibility: this.host.eligibility(),
    });
    if (registered.outcome === "queued") {
      return { kind: "queued", hostName, record: registered.record };
    }
    if (registered.outcome === "replayed") {
      if (registered.record.phase === "queued") return { kind: "queued", hostName, record: registered.record };
      if (registered.record.phase === "unknown") return { kind: "skip", reason: "resume_unknown", hostName };
      return { kind: "skip", reason: "resume_in_flight", hostName };
    }
    if (registered.outcome === "conflict") {
      return { kind: "skip", reason: "resume_pending", hostName };
    }
    return { kind: "send_now", hostName, record: registered.record, runId: run.id, rev, decisionCount, ...(annMeta ? { approvalAnnotations: { count: annMeta.approvalAnnotationCount, refs: annMeta.approvalAnnotationRefs } } : {}) };
  }

  /** Executes an already-admitted (`sending`) `brief_continue` wakeup and settles its intent. */
  async executeBriefContinue(
    task: TaskRow,
    brief: ReviewBriefRow,
    plan: Extract<BriefContinuePlan, { kind: "send_now" }>,
  ): Promise<ReviewBriefDeliveryReceiptDto> {
    const receipt = await this.withInFlightSend(plan.record.messageId, () =>
      sendBriefContinuePayload(this.deps, task.id, plan.runId, plan.record, brief.id, plan.rev, plan.decisionCount, plan.approvalAnnotations));
    return { ...receipt, hostName: receipt.hostName ?? plan.hostName };
  }

  /** Routes outage delivery retry through unified admission and same-run resume intent. */
  async requestOutageDeliveryWake(run: StageRunRow, collected: boolean): Promise<boolean> {
    const claim = this.store.transaction((): { outcome: "none" } | { outcome: "handled" } | { outcome: "queued" } | { outcome: "send_now"; fresh: StageRunRow; record: ResourceResumeRecord; turnGeneration: number } => {
      const current = this.store.runs.getStageRun(run.id);
      if (!current?.outage_delivery_blocked_at) return { outcome: "none" };
      const blockedOutageAt = current.outage_delivery_blocked_at;
      const now = this.host.stamp();
      const task = this.store.tasks.getTask(current.task_id);
      const connection = current.connection_id ? this.store.connections.getConnection(current.connection_id) : null;
      const sendable = Boolean(
        task
        && task.current_run_id === current.id
        && OPEN_RUN_STATUS[current.status]
        && current.external_session !== 1
        && current.auto_reject_parked !== 1
        && !this.host.humanBlockHeld(task)
        && observedPermissions(this.store, current).length === 0
        && sameEndpoint(current, connection)
        && current.paseo_agent_id,
      );
      if (!sendable || !task || !connection || !current.paseo_agent_id) {
        this.store.runs.updateStageRun(current.id, { outage_delivery_blocked_at: null, updated_at: now });
        return { outcome: "none" };
      }

      const registered = registerResumeIntentInTx(this.store, {
        taskId: task.id,
        runId: current.id,
        kind: "outage",
        messageId: `outage-deliver-retry:${current.id}:${blockedOutageAt}`,
        sourceRef: blockedOutageAt,
        connectionId: connection.id,
        endpointGeneration: connection.endpoint_generation,
        agentId: current.paseo_agent_id,
        now,
        meta: { collected },
        throwOnConflict: false,
        releaseRunHoldings: current.status === "running" || current.status === "starting",
        eligibility: this.host.eligibility(),
      });
      if (registered.outcome === "conflict") {
        // Keep outage_delivery_blocked_at intact so it re-evaluates once the conflicting intent completes.
        if (current.status !== "awaiting_delivery") {
          parkRunForQueuedResumeInTx(this.deps, task, current, collected, now);
        }
        this.host.activity(task.id, "outage_delivery_blocked",
          "已有进行中或待核查的恢复指令，本次断联重交唤醒已暂缓，待原指令结束后重评。");
        return { outcome: "queued" };
      }
      this.store.runs.updateStageRun(current.id, { outage_delivery_blocked_at: null, updated_at: now });
      if (registered.outcome === "replayed") {
        return registered.record.phase === "queued" ? { outcome: "queued" } : { outcome: "handled" };
      }
      if (registered.outcome === "queued") {
        if (current.status !== "awaiting_delivery") {
          parkRunForQueuedResumeInTx(this.deps, task, current, collected, now);
        }
        return { outcome: "queued" };
      }
      return {
        outcome: "send_now",
        fresh: this.store.runs.getStageRun(current.id) ?? current,
        record: registered.record,
        turnGeneration: this.host.turnGenerationOf(current.id),
      };
    });

    if (claim.outcome === "none") return false;
    if (claim.outcome === "handled") return true;
    if (claim.outcome === "queued") {
      this.host.scheduleSlotDrain();
      return true;
    }
    await this.withInFlightSend(claim.record.messageId, () =>
      sendOutagePayload(this.deps, claim.fresh, claim.record, collected, claim.turnGeneration));
    return true;
  }

  /** Routes interrupted turn auto-resume through unified admission without burning retry count while queued. */
  async requestInterruptedResume(run: StageRunRow, agent: NormalizedAgent, options?: { fromDeferredConflict?: boolean }): Promise<void> {
    const snapshotAt = agent.updatedAt;
    type Claim =
      | { kind: "send_now"; fresh: StageRunRow; record: ResourceResumeRecord; attempt: number; turnGeneration: number }
      | { kind: "queued" }
      | { kind: "alert"; latest: StageRunRow | null; info: RuntimeInterruptedInfo }
      | { kind: "none" };

    const claim = this.store.transaction((): Claim => {
      const current = this.store.runs.getStageRun(run.id);
      const task = current ? this.store.tasks.getTask(current.task_id) : null;
      const now = this.host.stamp();
      const attempts = current?.interrupted_resume_count ?? 0;
      const alert = (cause: RuntimeInterruptedCause, detail: string | null, latest: StageRunRow | null): Claim => ({
        kind: "alert", latest, info: interruptedInfo(cause, null, detail, attempts, now),
      });
      const statusAllowed = Boolean(current) && (
        current!.status === "running"
        || current!.status === "starting"
        || (options?.fromDeferredConflict === true && current!.status === "awaiting_delivery" && current!.paseo_runtime_collected === 1)
      );
      if (!current || !task || task.current_run_id !== current.id || !OPEN_RUN_STATUS[current.status] || !statusAllowed) {
        return alert("blocked_state", "not_current", null);
      }
      if (this.host.humanBlockHeld(task)) return alert("blocked_state", "human_blocked", current);
      if (current.external_session === 1) return alert("blocked_state", "external_session", current);
      if (current.auto_reject_parked === 1) return alert("blocked_state", "auto_reject_parked", current);
      const connection = current.connection_id ? this.store.connections.getConnection(current.connection_id) : null;
      if (!current.connection_id || !current.paseo_agent_id || !sameEndpoint(current, connection)) {
        return alert("blocked_state", "endpoint_changed", current);
      }
      if (agent.pendingPermissions.length > 0 || observedPermissions(this.store, current).length > 0) {
        return alert("blocked_state", "pending_permission", current);
      }
      if (current.interrupted_resume_snapshot_at === snapshotAt) {
        return alert("resume_unconfirmed", null, current);
      }
      if (attempts >= MAX_INTERRUPTED_RESUMES) return alert("resume_limit", null, current);

      const nextAttempt = attempts + 1;
      const registered = registerResumeIntentInTx(this.store, {
        taskId: task.id,
        runId: current.id,
        kind: "interrupted",
        messageId: `runtime-interrupted-resume:${current.id}:${nextAttempt}:${snapshotAt}`,
        sourceRef: snapshotAt,
        connectionId: connection.id,
        endpointGeneration: connection.endpoint_generation,
        agentId: current.paseo_agent_id,
        now,
        meta: { snapshotAt },
        throwOnConflict: false,
        releaseRunHoldings: current.status === "running" || current.status === "starting",
        eligibility: this.host.eligibility(),
      });
      if (registered.outcome === "conflict") {
        // Park the dead closed session so run pools release and the existing queued/unknown intent is unblocked.
        if (current.status !== "awaiting_delivery" || current.paseo_runtime_collected !== 1) {
          parkRunForQueuedResumeInTx(this.deps, task, current, true, now);
        }
        this.deferredInterrupted.set(current.id, agent);
        this.host.activity(task.id, "runtime_interrupted",
          "已有进行中或待核查的恢复指令，本次中断自动续跑已暂缓，会话已停靠待交付并将在原指令结束后重评。");
        return { kind: "queued" };
      }
      this.deferredInterrupted.delete(current.id);
      if (registered.outcome === "replayed") {
        return registered.record.phase === "queued" ? { kind: "queued" } : { kind: "none" };
      }
      if (registered.outcome === "queued") {
        // Do NOT increment interrupted_resume_count while queued; park to awaiting_delivery to release run pools.
        if (current.status !== "awaiting_delivery" || current.paseo_runtime_collected !== 1) {
          parkRunForQueuedResumeInTx(this.deps, task, current, true, now);
        }
        return { kind: "queued" };
      }
      this.store.runs.updateStageRun(current.id, {
        interrupted_resume_count: nextAttempt,
        interrupted_resume_snapshot_at: snapshotAt,
        updated_at: now,
      });
      return {
        kind: "send_now",
        fresh: this.store.runs.getStageRun(current.id) ?? current,
        record: registered.record,
        attempt: nextAttempt,
        turnGeneration: this.host.turnGenerationOf(current.id),
      };
    });

    if (claim.kind === "none") return;
    if (claim.kind === "queued") {
      this.host.scheduleSlotDrain();
      return;
    }
    if (claim.kind === "alert") {
      if (claim.latest) this.host.parkInterrupted(claim.latest, claim.info);
      return;
    }
    await this.withInFlightSend(claim.record.messageId, () =>
      sendInterruptedPayload(this.deps, claim.fresh, claim.record, claim.attempt, claim.turnGeneration));
  }

  /**
   * Admission gate before executing a second-`absent` creation retry.
   * When pools cannot cover the run demand (e.g., after capacity drop or prior unreconciled release),
   * queues `create_retry` with `unreconciled_nonce = spawn_nonce` without burning `create_retry_count`.
   */
  async requestCreateRetry(run: StageRunRow): Promise<void> {
    if (this.host.stopped() || this.host.isLaunching(run.id)) return;
    const now = this.host.stamp();
    const decision = this.store.transaction((): { kind: "none" } | { kind: "queued" } | { kind: "retry"; fresh: StageRunRow; stage: TaskStageRow; task: TaskRow; record: ResourceResumeRecord } => {
      const fresh = this.store.runs.getStageRun(run.id);
      const task = fresh ? this.store.tasks.getTask(fresh.task_id) : null;
      const stage = fresh ? this.store.workflow.getTaskStage(fresh.task_stage_id) : null;
      if (!fresh || !task || !stage || task.current_run_id !== fresh.id || fresh.status !== "starting" || fresh.paseo_agent_id || !fresh.spawn_nonce) {
        return { kind: "none" };
      }
      if ((fresh.create_retry_count ?? 0) >= MAX_CREATE_RETRIES) return { kind: "none" };
      const conn = fresh.connection_id ? this.store.connections.getConnection(fresh.connection_id) : null;
      if (!conn || !sameEndpoint(fresh, conn)) return { kind: "none" };

      const retryMessageId = `create-retry:${fresh.id}:${fresh.spawn_nonce}`;
      const existingParsed = parseResourceResumeJson(fresh.resource_resume_json);
      const existingResume = existingParsed.ok ? existingParsed.resume : null;
      if (existingResume && (existingResume.kind !== "create_retry" || existingResume.messageId !== retryMessageId || existingResume.phase !== "queued")) {
        return { kind: "none" };
      }

      const usage = computeUsageSnapshot(this.store);
      const entry = usage.entries.find((e) => e.task_id === task.id);
      const derived = entry ? deriveEntryHoldings(usage.ctx, entry) : null;
      const stageHeldItems = (derived?.heldItems ?? []).filter((item) => item.pool.release === "stage");
      const stageHeldByKey = new Map<string, number>();
      for (const item of stageHeldItems) stageHeldByKey.set(item.instanceKey, item.held);

      const evaluation = evaluateUnifiedAdmission(this.store, {
        eligibility: this.host.eligibility(),
        prospective: {
          taskId: task.id,
          projectId: task.project_id,
          resourceTemplateId: task.resource_template_id ?? null,
          createdAt: task.created_at,
          stage,
          connectionId: fresh.connection_id,
          mode: "resume",
          // Evaluate against fresh run-pool demand while keeping stage locks held (preserves Tier-0 resume priority).
          heldByKey: stageHeldByKey,
          heldItems: stageHeldItems,
          replaceOwnHoldings: false,
          replaceOwnRunHoldings: true,
          slotWaitSeq: task.slot_wait_seq ?? Number.POSITIVE_INFINITY,
          slotContinuation: false,
        },
      });
      const unblockTaskPatch = task.workflow_state === "blocked"
        ? {
          workflow_state: "running" as const,
          status: this.host.humanBlockHeld(task) ? "blocked" as const : "in_progress" as const,
        }
        : {};
      if (evaluation.prospective?.admissible) {
        const sendingRecord: ResourceResumeRecord = {
          kind: "create_retry",
          messageId: retryMessageId,
          sourceRef: fresh.spawn_nonce,
          connectionId: conn.id,
          endpointGeneration: conn.endpoint_generation,
          agentId: null,
          phase: "sending",
          updatedAt: now,
        };
        this.store.runs.updateStageRun(fresh.id, {
          unreconciled_nonce: fresh.spawn_nonce,
          resource_resume_json: JSON.stringify(sendingRecord),
          paseo_unreachable_at: null,
          paseo_unreachable_reason: null,
          updated_at: now,
        });
        if (task.workflow_state === "blocked") {
          this.store.tasks.updateTask(task.id, { ...unblockTaskPatch, updated_at: now });
        }
        reconcileInboxNotificationTasks(this.store, [task.id], { now });
        return {
          kind: "retry",
          fresh: this.store.runs.getStageRun(fresh.id) ?? fresh,
          stage,
          task: this.store.tasks.getTask(task.id) ?? task,
          record: sendingRecord,
        };
      }
      if (existingResume?.phase === "queued") {
        if (fresh.paseo_unreachable_at || task.workflow_state === "blocked") {
          this.store.runs.updateStageRun(fresh.id, {
            paseo_unreachable_at: null,
            paseo_unreachable_reason: null,
            updated_at: now,
          });
          if (task.workflow_state === "blocked") {
            this.store.tasks.updateTask(task.id, { ...unblockTaskPatch, updated_at: now });
          }
          reconcileInboxNotificationTasks(this.store, [task.id], { now });
        }
        return { kind: "queued" };
      }

      // Pools cannot admit right now: release run pools via unreconciled_nonce and queue create_retry.
      const record: ResourceResumeRecord = {
        kind: "create_retry",
        messageId: retryMessageId,
        sourceRef: fresh.spawn_nonce,
        connectionId: conn.id,
        endpointGeneration: conn.endpoint_generation,
        agentId: null,
        phase: "queued",
        updatedAt: now,
      };
      this.store.runs.updateStageRun(fresh.id, {
        unreconciled_nonce: fresh.spawn_nonce,
        resource_resume_json: JSON.stringify(record),
        paseo_unreachable_at: null,
        paseo_unreachable_reason: null,
        updated_at: now,
      });
      const waitSeq = task.slot_wait_seq ?? this.store.resources.nextSlotWaitSeq();
      this.store.tasks.updateTask(task.id, {
        ...unblockTaskPatch,
        slot_wait_seq: waitSeq,
        slot_continuation: 0,
        updated_at: now,
      });
      reconcileInboxNotificationTasks(this.store, [task.id], { now });
      return { kind: "queued" };
    });

    if (decision.kind === "queued") {
      this.host.scheduleSlotDrain();
      return;
    }
    if (decision.kind !== "retry") return;
    await runCreateRetryWithSafetyNet(this.deps, decision.fresh, decision.stage, decision.task, decision.record);
  }

  /** Claims one queued resume inside the caller's active write transaction. */
  claimQueuedInTx(taskId: string, runId: string, eligibility: AdmissionEligibility, now: string): ClaimedQueuedResume | null {
    const claimed = claimQueuedResumeInTx(this.store, taskId, runId, eligibility, now, (resume) => resume.kind === "switch_model");
    if (!claimed) return null;
    if (claimed.record.kind === "switch_model") alignContinueIntentInTx(this.store, claimed.run, claimed.record);
    if (claimed.record.kind === "interrupted") {
      const attempts = claimed.run.interrupted_resume_count ?? 0;
      const snapshotAt = claimed.record.meta?.snapshotAt ?? claimed.record.sourceRef ?? "";
      if (attempts >= MAX_INTERRUPTED_RESUMES || (snapshotAt && claimed.run.interrupted_resume_snapshot_at === snapshotAt)) {
        // Cannot retry: clear resume intent and wait order, then park interrupted alert for human intervention.
        const cause: RuntimeInterruptedCause = attempts >= MAX_INTERRUPTED_RESUMES ? "resume_limit" : "resume_unconfirmed";
        const info = interruptedInfo(cause, null, null, attempts, now);
        this.store.runs.updateStageRun(claimed.run.id, {
          resource_resume_json: null,
          runtime_interrupted_json: JSON.stringify(info),
          updated_at: now,
        });
        this.store.tasks.updateTask(claimed.task.id, {
          slot_wait_seq: null,
          slot_continuation: 0,
          updated_at: now,
        });
        this.host.activity(claimed.task.id, "runtime_interrupted_resume_failed",
          cause === "resume_limit"
            ? `运行中回合中断已达自动续跑上限（${attempts}/${MAX_INTERRUPTED_RESUMES}），请人工核查后继续。`
            : "运行中回合中断续跑未确认，请人工核查后继续。");
        reconcileInboxNotificationTasks(this.store, [claimed.task.id], { now });
        return null;
      }
      const nextAttempt = attempts + 1;
      this.store.runs.updateStageRun(claimed.run.id, {
        interrupted_resume_count: nextAttempt,
        ...(snapshotAt ? { interrupted_resume_snapshot_at: snapshotAt } : {}),
        updated_at: now,
      });
      return { ...claimed, run: this.store.runs.getStageRun(claimed.run.id) ?? claimed.run };
    }
    return claimed;
  }

  /** Dispatches a resume that was just claimed (`queued -> sending`) by `Scheduling.drainWaitingSlots`. */
  async dispatchClaimedResume(claimed: ClaimedQueuedResume): Promise<void> {
    const { record, task, run, stage } = claimed;
    if (this.host.stopped()) return;
    if (record.kind === "brief_continue") {
      const briefId = record.meta?.briefId ?? record.sourceRef ?? "";
      const rev = record.meta?.rev ?? 1;
      const decisionCount = record.meta?.decisionCount ?? 0;
      await this.withInFlightSend(record.messageId, () =>
        sendBriefContinuePayload(this.deps, task.id, run.id, record, briefId, rev, decisionCount, approvalAnnotationsFromMeta(record.meta)));
      return;
    }
    if (record.kind === "outage") {
      await this.withInFlightSend(record.messageId, () =>
        sendOutagePayload(this.deps, run, record, Boolean(record.meta?.collected), this.host.turnGenerationOf(run.id)));
      return;
    }
    if (record.kind === "interrupted") {
      const attempt = run.interrupted_resume_count ?? 1;
      await this.withInFlightSend(record.messageId, () =>
        sendInterruptedPayload(this.deps, run, record, attempt, this.host.turnGenerationOf(run.id)));
      return;
    }
    if (record.kind === "create_retry") {
      await dispatchQueuedCreateRetry(this.deps, run, stage, task, record);
      return;
    }
    if (record.kind === "switch_model") {
      await this.withInFlightSend(record.messageId, () =>
        this.host.executeQueuedSwitch(run, record));
    }
  }

  /** Reconciles any `phase === "sending"` resume intents left over after process restart. */
  async recoverSendingResumesOnStartup(): Promise<void> {
    const rows = this.store.resources.listOpenRunsWithResumeIntent();
    for (const row of rows) {
      if (this.host.stopped()) return;
      const run = this.store.runs.getStageRun(row.run_id);
      if (!run) continue;
      const parsed = parseResourceResumeJson(run.resource_resume_json);
      if (!parsed.ok || !parsed.resume || parsed.resume.phase !== "sending") continue;
      const resume = parsed.resume;
      const now = this.host.stamp();

      if (resume.kind === "switch_model" && parsePendingSwitch(run.pending_switch_json)?.transport === "continue") {
        const outcome = await this.host.exclusive(run.id, () => recoverContinueSendingStartup(this.deps, run, resume, now));
        if (outcome === "drain" && !this.host.stopped()) this.host.scheduleSlotDrain();
        continue;
      }

      if (resume.kind === "create_retry") {
        // Creating has not armed a new nonce yet (arming clears resource_resume_json), so safe to re-queue.
        this.store.transaction(() => {
          const fresh = this.store.runs.getStageRun(run.id);
          const task = fresh ? this.store.tasks.getTask(fresh.task_id) : null;
          if (!fresh || !task || task.current_run_id !== fresh.id) return;
          const next: ResourceResumeRecord = { ...resume, phase: "queued", updatedAt: now };
          this.store.runs.updateStageRun(fresh.id, { resource_resume_json: JSON.stringify(next), updated_at: now });
          if (task.slot_wait_seq == null) {
            this.store.tasks.updateTask(task.id, { slot_wait_seq: this.store.resources.nextSlotWaitSeq(), updated_at: now });
          }
          reconcileInboxNotificationTasks(this.store, [task.id], { now });
        });
        continue;
      }

      let matched = false;
      const connectionId = resume.connectionId ?? run.connection_id;
      const agentId = resume.agentId ?? run.paseo_agent_id;
      const conn = connectionId ? this.store.connections.getConnection(connectionId) : null;
      if (connectionId && agentId && conn && sameEndpoint(run, conn) && this.bridge.isLive(connectionId)) {
        try {
          const live = await this.bridge.inspectLive(connectionId, agentId);
          if (live) {
            const turnId = await this.bridge.matchPromptTurn(
              connectionId,
              agentId,
              resume.messageId,
              { kind: "observed", previousTurnId: null, snapshot: live },
              conn.endpoint_generation,
            );
            matched = turnId !== null;
          }
        } catch {
          matched = false;
        }
      }

      if (this.host.stopped()) return;
      this.store.transaction(() => {
        settleResumeSendResultInTx(
          this.store,
          run.task_id,
          run.id,
          resume.messageId,
          matched ? "accepted" : "unknown",
          this.host.stamp(),
        );
      });
    }
  }

  /**
   * External-resume observation hook: never silently drops a pending resume intent when
   * Paseo transitions to `running` unless `matchPromptTurn` proves `messageId` was consumed.
   * When returning to `idle`/resumable `closed`, re-queues unconsumed `queued` intents or
   * escalates unconsumed `sending` intents to `unknown`.
   */
  async onObservedAgentState(run: StageRunRow, agent: NormalizedAgent): Promise<void> {
    if (this.host.stopped()) return;
    const continueRoute = await observeContinueIfPending(this.deps, run, agent, this.inFlightSendIds);
    if (continueRoute === "stop") return;
    if (continueRoute === "requeue") {
      this.host.scheduleSlotDrain();
      return;
    }
    if (!run.resource_resume_json) return;
    const parsed = parseResourceResumeJson(run.resource_resume_json);
    if (!parsed.ok || !parsed.resume) return;
    const resume = parsed.resume;
    if (resume.kind === "create_retry") return;

    const connectionId = resume.connectionId ?? run.connection_id;
    const agentId = resume.agentId ?? run.paseo_agent_id;
    const conn = connectionId ? this.store.connections.getConnection(connectionId) : null;
    if (!connectionId || !agentId || !conn || !sameEndpoint(run, conn)) return;

    const isRunning = agent.status === "running" || agent.status === "initializing" || isAgentWaitingOnWork(agent) || agent.pendingPermissions.length > 0;
    const isStopped = agent.status === "idle" || (agent.status === "closed" && agent.resumable !== false);

    let matched: boolean;
    try {
      const turnPrompt = agent.activeTurn?.turnId
        ? ({ kind: "active", turnId: agent.activeTurn.turnId } as const)
        : ({ kind: "observed", previousTurnId: null, snapshot: agent } as const);
      const turnId = await this.bridge.matchPromptTurn(connectionId, agentId, resume.messageId, turnPrompt, conn.endpoint_generation);
      matched = turnId !== null;
    } catch {
      matched = false;
    }

    if (this.host.stopped()) return;
    const now = this.host.stamp();
    if (matched) {
      let cleared = false;
      let hasPendingOutage = false;
      this.store.transaction(() => {
        const fresh = this.store.runs.getStageRun(run.id);
        const task = fresh ? this.store.tasks.getTask(fresh.task_id) : null;
        if (!fresh || !task || task.current_run_id !== fresh.id) return;
        const freshParsed = parseResourceResumeJson(fresh.resource_resume_json);
        if (!freshParsed.ok || freshParsed.resume?.messageId !== resume.messageId) return;
        this.store.runs.updateStageRun(fresh.id, { resource_resume_json: null, updated_at: now });
        if (task.slot_wait_seq != null || (task.slot_continuation ?? 0) !== 0) {
          this.store.tasks.updateTask(task.id, { slot_wait_seq: null, slot_continuation: 0, updated_at: now });
        }
        reconcileInboxNotificationTasks(this.store, [task.id], { now });
        cleared = true;
        hasPendingOutage = Boolean(fresh.outage_delivery_blocked_at);
      });
      if (cleared && !this.host.stopped()) {
        this.host.scheduleSlotDrain();
        if (hasPendingOutage) {
          this.host.track(this.host.reconcileRun(run.id));
        } else {
          this.recheckDeferredConflict(run.id);
        }
      }
      return;
    }

    if (isRunning) {
      // External resume started a different turn: preserve both resource_resume_json and original slot_wait_seq
      // so any unconsumed queued intent re-enters the queue in its original order once the external turn returns to idle.
      return;
    }

    if (isStopped) {
      let shouldDrain = false;
      this.store.transaction(() => {
        const fresh = this.store.runs.getStageRun(run.id);
        const task = fresh ? this.store.tasks.getTask(fresh.task_id) : null;
        if (!fresh || !task || task.current_run_id !== fresh.id) return;
        const freshParsed = parseResourceResumeJson(fresh.resource_resume_json);
        if (!freshParsed.ok || !freshParsed.resume || freshParsed.resume.messageId !== resume.messageId) return;
        if (freshParsed.resume.phase === "queued") {
          if (task.slot_wait_seq == null) {
            this.store.tasks.updateTask(task.id, {
              slot_wait_seq: this.store.resources.nextSlotWaitSeq(),
              slot_continuation: 0,
              updated_at: now,
            });
          }
          shouldDrain = true;
        } else if (freshParsed.resume.phase === "sending" && !this.inFlightSendIds.has(resume.messageId)) {
          settleResumeSendResultInTx(this.store, task.id, fresh.id, resume.messageId, "unknown", now);
        }
      });
      if (shouldDrain) this.host.scheduleSlotDrain();
    }
  }

  /** Human-only reconciliation for `phase === "unknown"` resume intents. */
  async reconcileUnknown(taskId: string, actorName: string, body: Record<string, unknown>): Promise<{ task: TaskRow; outcome: "consumed" | "not_sent" }> {
    const result = await reconcileUnknownResume(this.store, this.bridge, taskId, actorName, body, () => this.host.stamp());
    if (!this.host.stopped()) {
      await this.host.drainWaitingSlots();
      const latestRun = result.task.current_run_id ? this.store.runs.getStageRun(result.task.current_run_id) : null;
      if (latestRun) {
        this.recheckDeferredConflict(latestRun.id);
      }
    }
    return result;
  }
}
