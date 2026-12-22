import type { NormalizedAgent } from "@shared/dto/connection.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";
import { commandFailureKind } from "../ports/paseo-helpers.js";
import { IncompleteArchiveDirectory, type CreationLedgerSnapshot, type WorkflowPaseoPort } from "../ports/paseo.js";
import { spawnWorkspaceBinding } from "../workflow-archive.js";
import type { WorkflowObservations } from "../workflow-observations.js";
import { parsePendingSwitch, type PendingSwitch } from "./model-switch-state.js";
import {
  CREATE_RETRY_EXHAUSTED, MAX_CREATE_RETRIES, RETARGETED_RUN, UNRECONCILED_UNKNOWN_OUTCOME_BODY, UNRECONCILED_UNSUPPORTED_BODY, workspaceLost,
} from "./rules.js";
import type { TaskStageRow } from "../../store/workflow.js";
import type { WorkspacePlacement } from "./workspace-placement.js";

// The host's creation ledger and its two-pass confirmation. A directory miss is
// not proof a create never landed, so a lost spawn is retried only after the
// ledger authoritatively reports no record twice. Everything else — in progress,
// unknown, an unreachable endpoint — keeps the original nonce and token.

export const DEFAULT_CREATE_CONFIRM_DELAYS_MS = [3_000, 10_000];

const IN_PROGRESS_PHASES: Record<string, true> = {
  accepted: true,
  workspace_ready: true,
  agent_ready: true,
  prompt_started: true,
};

export type LedgerRead =
  | { kind: "unsupported" }
  | { kind: "absent" }
  | { kind: "in_progress" }
  | { kind: "completed"; snapshot: CreationLedgerSnapshot }
  | { kind: "failed"; snapshot: CreationLedgerSnapshot }
  | { kind: "not_live"; retargeted: boolean }
  | { kind: "unknown" };

export function matchSpawn(agents: NormalizedAgent[], run: StageRunRow, pending: PendingSwitch | null): NormalizedAgent | null {
  if (run.spawn_nonce) return agents.find((agent) => agent.labels?.["folio.spawn_nonce"] === run.spawn_nonce) ?? null;
  if (pending) return null;
  return agents.find((agent) => agent.labels?.["folio.run_id"] === run.id) ?? null;
}

export function commandLooksUnreachable(error: unknown): boolean {
  return commandFailureKind(error) !== "rejected";
}

export type CreationLedgerHost = {
  stopped(): boolean;
  isLaunching(runId: string): boolean;
  runIsCurrent(runId: string, status: StageRunRow["status"], candidateIndex: number): boolean;
  runOnCurrentEndpoint(run: StageRunRow): boolean;
  stamp(): string;
  markUnreachable(run: StageRunRow, reason: string): void;
  holdForRecovery(run: StageRunRow, reason: string, unreachable?: boolean): void;
  clearUnreachable(run: StageRunRow, outcome: string, once?: boolean, deferReconcile?: boolean): void;
  noteUnreconciledSpawn(run: StageRunRow, body: string): void;
  adoptMatchedStart(run: StageRunRow, found: NormalizedAgent): boolean;
  bindStartedAgent(
    run: StageRunRow,
    agentId: string,
    title: string | null,
    binding: Partial<Pick<StageRunRow, "paseo_workspace_id" | "paseo_endpoint_generation" | "workspace_created_by_folio" | "workspace_creation_cwd" | "cwd">>,
    found?: NormalizedAgent,
  ): boolean;
  failSession(run: StageRunRow, reason: "archived" | "missing" | "not_resumable" | "invalid_workspace", error?: string): void;
  failRun(run: StageRunRow, error: string, workspaceRestoreSuggested?: boolean): void;
  handleCreateRejected(run: StageRunRow, reason: string): boolean;
  resolveSharedWorkspace(task: TaskRow, stage: TaskStageRow, run: StageRunRow): Promise<WorkspacePlacement | null>;
  schedulePlainFallback(run: StageRunRow, workspaceId: string, reason: string): void;
  continuePendingSwitch(run: StageRunRow, stage: TaskStageRow, task: TaskRow, pending: PendingSwitch, respawn?: boolean, countRetry?: boolean): Promise<void>;
  respawnSpawn(run: StageRunRow): Promise<void>;
  reportReconcile(error: unknown): void;
};

export type CreationLedgerDeps = {
  store: FolioStore;
  bridge: WorkflowPaseoPort;
  observations: WorkflowObservations;
  createConfirmDelaysMs: number[];
  host: CreationLedgerHost;
};

export class CreationLedgerFlow {
  private readonly createConfirms = new Map<string, { nonce: string; timer: NodeJS.Timeout }>();

  constructor(private readonly deps: CreationLedgerDeps) {}

  // A directory miss is not proof the create never landed. Retry only after the
  // host ledger says so twice; anything else stays on the original nonce.
  async reconcileMissingSpawn(run: StageRunRow): Promise<void> {
    const { store, host } = this.deps;
    if (host.stopped() || host.isLaunching(run.id) || this.createConfirms.has(run.id)) return;
    const fresh = store.runs.getStageRun(run.id) ?? run;
    if (!this.sameMissingSpawn(fresh, run)) return;
    const ledger = await this.readCreationLedger(fresh);
    if (host.stopped()) return;
    if (!this.sameMissingSpawn(store.runs.getStageRun(run.id), run)) return;
    await this.applyCreationLedger(fresh, ledger, "first");
  }

  async finishCreateConfirm(runId: string, nonce: string): Promise<void> {
    const { store, observations, host } = this.deps;
    if (host.stopped() || host.isLaunching(runId)) return;
    const run = store.runs.getStageRun(runId);
    if (!run || run.spawn_nonce !== nonce || !this.sameMissingSpawn(run, run)) return;
    // A generation bump makes the old snapshot unready. Record retarget before that,
    // or the lost create stays parked on the transport error and can be retried later.
    if (!host.runOnCurrentEndpoint(run)) {
      host.markUnreachable(run, RETARGETED_RUN);
      return;
    }
    if (!run.connection_id || !observations.ready(run.connection_id)) {
      host.holdForRecovery(run, "连接尚未就绪。");
      return;
    }
    const answer = await observations.directory(run.connection_id);
    if (host.stopped()) return;
    const fresh = store.runs.getStageRun(runId);
    if (!fresh || !this.sameMissingSpawn(fresh, run)) return;
    if (!answer.ok) {
      host.holdForRecovery(fresh, answer.reason, answer.unreachable);
      return;
    }
    const remote = matchSpawn(answer.value, fresh, parsePendingSwitch(fresh.pending_switch_json));
    if (remote) {
      host.adoptMatchedStart(fresh, remote);
      return;
    }
    const ledger = await this.readCreationLedger(fresh);
    if (host.stopped()) return;
    if (!this.sameMissingSpawn(store.runs.getStageRun(runId), run)) return;
    await this.applyCreationLedger(fresh, ledger, "confirm");
  }

  private async applyCreationLedger(run: StageRunRow, ledger: LedgerRead, pass: "first" | "confirm"): Promise<void> {
    const { store, observations, host } = this.deps;
    if (ledger.kind === "not_live") {
      if (ledger.retargeted) host.markUnreachable(run, RETARGETED_RUN);
      else host.holdForRecovery(run, "连接尚未就绪，没有核对创建账本。");
      return;
    }
    if (ledger.kind === "unknown") {
      host.holdForRecovery(run, "创建账本结果未知，未重新创建。");
      return;
    }
    if (ledger.kind === "unsupported") {
      await this.reconcileWithoutLedger(run);
      return;
    }
    if (ledger.kind === "in_progress") {
      host.clearUnreachable(run, "远端创建仍在进行，继续等待原代理，未重新创建。", true);
      observations.retry(run.id, this.deps.createConfirmDelaysMs[0] ?? 3_000);
      return;
    }
    if (ledger.kind === "completed") {
      await this.settleCompletedCreation(run, ledger.snapshot);
      return;
    }
    if (ledger.kind === "failed") {
      this.settleFailedCreation(run, ledger.snapshot);
      return;
    }
    if (pass === "first") {
      this.scheduleCreateConfirm(run);
      return;
    }
    const fresh = store.runs.getStageRun(run.id) ?? run;
    if ((fresh.create_retry_count ?? 0) >= MAX_CREATE_RETRIES) {
      this.exhaustCreateRetries(fresh);
      return;
    }
    await this.retryMissingCreate(fresh);
  }

  private async reconcileWithoutLedger(run: StageRunRow): Promise<void> {
    const { store, bridge, host } = this.deps;
    if (!run.connection_id || run.paseo_endpoint_generation == null) {
      this.markSpawnUnreconciled(run, UNRECONCILED_UNSUPPORTED_BODY);
      return;
    }
    try {
      const agents = await bridge.listArchivedAgents(run.connection_id, run.paseo_endpoint_generation);
      if (host.stopped()) return;
      const fresh = store.runs.getStageRun(run.id);
      if (!fresh || !this.sameMissingSpawn(fresh, run)) return;
      const found = matchSpawn(agents, fresh, parsePendingSwitch(fresh.pending_switch_json));
      if (!found) {
        this.markSpawnUnreconciled(fresh, UNRECONCILED_UNSUPPORTED_BODY);
        return;
      }
      if (found.archivedAt) {
        host.failSession(fresh, "archived");
        return;
      }
      host.adoptMatchedStart(fresh, found);
    } catch (error) {
      if (host.stopped()) return;
      const fresh = store.runs.getStageRun(run.id) ?? run;
      if (error instanceof IncompleteArchiveDirectory) {
        this.markSpawnUnreconciled(fresh, UNRECONCILED_UNSUPPORTED_BODY);
        return;
      }
      const reason = error instanceof Error ? error.message : "含归档目录无法完整读取。";
      host.holdForRecovery(fresh, reason, commandLooksUnreachable(error));
    }
  }

  private async settleCompletedCreation(run: StageRunRow, snapshot: CreationLedgerSnapshot): Promise<void> {
    const { store, bridge, host } = this.deps;
    const agentId = snapshot.agentId;
    if (!agentId || !run.connection_id) {
      host.failSession(run, "missing");
      return;
    }
    try {
      const agent = await bridge.inspectLive(run.connection_id, agentId);
      if (host.stopped()) return;
      const fresh = store.runs.getStageRun(run.id);
      if (!fresh || !this.sameMissingSpawn(fresh, run)) return;
      if (!agent) {
        host.failSession(fresh, "missing");
        return;
      }
      if (agent.archivedAt) {
        host.failSession(fresh, "archived");
        return;
      }
      host.clearUnreachable(fresh, "远端创建已完成，继续跟踪原代理。");
      const bound = store.runs.getStageRun(fresh.id) ?? fresh;
      if (!this.sameMissingSpawn(bound, run)) return;
      const connection = store.connections.getConnection(run.connection_id);
      host.bindStartedAgent(bound, agent.id, agent.title, {
        ...spawnWorkspaceBinding(bound, agent.workspaceId),
        paseo_endpoint_generation: connection?.endpoint_generation ?? bound.paseo_endpoint_generation,
      }, agent);
    } catch (error) {
      if (host.stopped()) return;
      const fresh = store.runs.getStageRun(run.id) ?? run;
      const message = error instanceof Error ? error.message : "";
      if (/no longer exists/i.test(message)) {
        host.failSession(fresh, "missing");
        return;
      }
      host.holdForRecovery(fresh, message || "无法核实已完成的创建。", commandLooksUnreachable(error));
    }
  }

  private settleFailedCreation(run: StageRunRow, snapshot: CreationLedgerSnapshot): void {
    const { host } = this.deps;
    if (snapshot.outcomeUnknown) {
      this.markSpawnUnreconciled(run, UNRECONCILED_UNKNOWN_OUTCOME_BODY);
      return;
    }
    const reason = snapshot.error?.trim() || "远端创建失败。";
    if (workspaceLost(reason) && !snapshot.agentId) {
      void this.fallbackFailedPlainCreate(run, reason).catch((error: unknown) => host.reportReconcile(error));
      return;
    }
    if (workspaceLost(reason)) {
      host.failSession(run, "invalid_workspace", reason);
      return;
    }
    if (host.handleCreateRejected(run, reason)) return;
    host.failRun(run, reason);
  }

  private async fallbackFailedPlainCreate(run: StageRunRow, reason: string): Promise<void> {
    const { store, host } = this.deps;
    if (host.stopped()) return;
    const fresh = store.runs.getStageRun(run.id) ?? run;
    if (fresh.paseo_agent_id || fresh.status !== "starting" || !host.runIsCurrent(fresh.id, "starting", fresh.candidate_index)) return;
    const task = store.tasks.getTask(fresh.task_id);
    const stage = store.workflow.getTaskStage(fresh.task_stage_id);
    if (!task || !stage) {
      host.failSession(fresh, "invalid_workspace", reason);
      return;
    }
    const placement = await host.resolveSharedWorkspace(task, stage, fresh);
    if (host.stopped()) return;
    const current = store.runs.getStageRun(fresh.id) ?? fresh;
    if (current.paseo_agent_id || !host.runIsCurrent(current.id, "starting", current.candidate_index)) return;
    if (!placement || placement.mode !== "reuse" || !placement.plain) {
      host.failSession(current, "invalid_workspace", reason);
      return;
    }
    host.schedulePlainFallback(current, placement.workspaceId, reason);
  }

  private exhaustCreateRetries(run: StageRunRow): void {
    const fresh = this.deps.store.runs.getStageRun(run.id);
    if (!fresh || !this.sameMissingSpawn(fresh, run)) return;
    this.deps.host.failRun(fresh, `${CREATE_RETRY_EXHAUSTED}请打回当前或更早阶段重做。`);
  }

  private async retryMissingCreate(run: StageRunRow): Promise<void> {
    const { store, host } = this.deps;
    if (host.stopped() || host.isLaunching(run.id)) return;
    const fresh = store.runs.getStageRun(run.id);
    if (!fresh || !this.sameMissingSpawn(fresh, run) || !host.runOnCurrentEndpoint(fresh)) {
      if (fresh && !host.runOnCurrentEndpoint(fresh)) host.markUnreachable(fresh, RETARGETED_RUN);
      return;
    }
    const pending = parsePendingSwitch(fresh.pending_switch_json);
    const stage = store.workflow.getTaskStage(fresh.task_stage_id);
    const task = store.tasks.getTask(fresh.task_id);
    if (!stage || !task) return;
    this.clearCreateConfirm(fresh.id);
    if (pending?.targetProvider) {
      await host.continuePendingSwitch(fresh, stage, task, pending, false, true);
      return;
    }
    await host.respawnSpawn(fresh);
  }

  private markSpawnUnreconciled(run: StageRunRow, body: string): void {
    const { store, host } = this.deps;
    const fresh = store.runs.getStageRun(run.id) ?? run;
    if (!this.sameMissingSpawn(fresh, run)) return;
    host.clearUnreachable(fresh, "未能自动重试，已保留原令牌等待核实。", true, true);
    host.noteUnreconciledSpawn(fresh, body);
  }

  private sameMissingSpawn(current: StageRunRow | null | undefined, expected: StageRunRow): boolean {
    return Boolean(current && current.spawn_nonce && current.spawn_nonce === expected.spawn_nonce && !current.paseo_agent_id
      && this.deps.host.runIsCurrent(current.id, "starting", expected.candidate_index) && current.connection_id === expected.connection_id);
  }

  private async readCreationLedger(run: StageRunRow): Promise<LedgerRead> {
    const { store, bridge } = this.deps;
    if (!run.connection_id || !run.spawn_nonce) return { kind: "unknown" };
    const connection = store.connections.getConnection(run.connection_id);
    if (!connection || connection.endpoint_generation !== (run.paseo_endpoint_generation ?? 0)) {
      return { kind: "not_live", retargeted: true };
    }
    try {
      const result = await bridge.inspectCreation(run.connection_id, `${run.id}:${run.spawn_nonce}`, connection.endpoint_generation);
      if (!result.supported) return { kind: "unsupported" };
      if (result.error && !result.snapshot) return { kind: "unknown" };
      if (!result.snapshot) return { kind: "absent" };
      if (result.snapshot.phase === "failed") return { kind: "failed", snapshot: result.snapshot };
      if (result.snapshot.phase === "completed") return { kind: "completed", snapshot: result.snapshot };
      if (IN_PROGRESS_PHASES[result.snapshot.phase]) return { kind: "in_progress" };
      return { kind: "unknown" };
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
      const message = error instanceof Error ? error.message : "";
      if (code === "not_live" && /端点已变/.test(message)) return { kind: "not_live", retargeted: true };
      if (code === "not_live") return { kind: "not_live", retargeted: false };
      return { kind: "unknown" };
    }
  }

  private scheduleCreateConfirm(run: StageRunRow): void {
    const nonce = run.spawn_nonce;
    if (!nonce || this.deps.host.stopped()) return;
    const existing = this.createConfirms.get(run.id);
    if (existing?.nonce === nonce) return;
    if (existing) clearTimeout(existing.timer);
    const count = run.create_retry_count ?? 0;
    const delay = this.deps.createConfirmDelaysMs[Math.min(count, this.deps.createConfirmDelaysMs.length - 1)] ?? DEFAULT_CREATE_CONFIRM_DELAYS_MS[0]!;
    const timer = setTimeout(() => {
      const current = this.createConfirms.get(run.id);
      if (current?.timer === timer) this.createConfirms.delete(run.id);
      void this.finishCreateConfirm(run.id, nonce).catch((error: unknown) => this.deps.host.reportReconcile(error));
    }, delay);
    timer.unref?.();
    this.createConfirms.set(run.id, { nonce, timer });
  }

  clearCreateConfirm(runId: string): void {
    const pending = this.createConfirms.get(runId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.createConfirms.delete(runId);
  }

  clearCreateConfirms(): void {
    for (const pending of this.createConfirms.values()) clearTimeout(pending.timer);
    this.createConfirms.clear();
  }
}
