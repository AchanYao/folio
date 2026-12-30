import type { ExecutionDriverType } from "@shared/dto/execution-driver.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import { connectionDriverType, driverTypeOf } from "../execution-target.js";
import type {
  DispatchStageInput,
  DriverDispatchResult,
  DriverReconcileResult,
  ExecutionDriver,
  ExecutionDriverRegistry,
} from "../ports/execution-driver.js";
import type { WorkflowObservations } from "../workflow-observations.js";
import type { WorkflowFlows } from "./engine-core.js";
import type { WebhookDispatchFlow } from "./driver-dispatch.js";
import { canContinueStatus, parsePendingSwitch } from "./model-switch-state.js";
import { RETARGETED_RUN, runOnCurrentEndpoint } from "./rules.js";

export type PaseoReconcileDeps = {
  store: FolioStore;
  observations: WorkflowObservations;
  observationsCommit: Pick<WorkflowFlows["observationsCommit"], "markUnreachable" | "observationTarget" | "requestLiveCheck">;
  modelSwitch: Pick<WorkflowFlows["modelSwitch"], "resumeProviderContinue">;
  creation: Pick<WorkflowFlows["creation"], "recoverStarting">;
  exclusive<T>(runId: string, fn: () => Promise<T>): Promise<T>;
  directoryRetryMs: number;
};

export function reconcileEnginePaseo(
  run: StageRunRow,
  deps: {
    store: FolioStore;
    observations: WorkflowObservations;
    flows: Pick<WorkflowFlows, "observationsCommit" | "modelSwitch" | "creation">;
    exclusive<T>(runId: string, fn: () => Promise<T>): Promise<T>;
    directoryRetryMs: number;
  },
): Promise<void> {
  return reconcilePaseoRun(run, {
    store: deps.store,
    observations: deps.observations,
    observationsCommit: deps.flows.observationsCommit,
    modelSwitch: deps.flows.modelSwitch,
    creation: deps.flows.creation,
    exclusive: deps.exclusive,
    directoryRetryMs: deps.directoryRetryMs,
  });
}

export async function reconcilePaseoRun(run: StageRunRow, deps: PaseoReconcileDeps): Promise<void> {
  const { store, observations, observationsCommit, modelSwitch, creation, exclusive, directoryRetryMs } = deps;
  const connectionId = run.connection_id;
  if (!connectionId || !observations.ready(connectionId)) {
    observationsCommit.markUnreachable(run, "连接尚未就绪。");
    if (run.status === "starting" || run.status === "running") observations.retry(run.id, directoryRetryMs);
    return;
  }
  if ((run.paseo_agent_id || run.paseo_workspace_id || run.spawn_nonce) && !runOnCurrentEndpoint(store, run)) {
    observationsCommit.markUnreachable(run, RETARGETED_RUN);
    return;
  }
  const pendingContinue = parsePendingSwitch(run.pending_switch_json);
  if (pendingContinue?.transport === "continue" && pendingContinue.phase === "intent" && run.paseo_agent_id
    && canContinueStatus(run, pendingContinue.messageId ?? pendingContinue.nonce)) {
    // Hold the run lock across the host call. A directory check from this same
    // reconnect must not settle the armed switch before that call returns.
    await exclusive(run.id, async () => {
      const fresh = store.runs.getStageRun(run.id);
      const pending = fresh ? parsePendingSwitch(fresh.pending_switch_json) : null;
      const messageId = pending?.messageId ?? pending?.nonce ?? "";
      if (!fresh || !fresh.paseo_agent_id || !fresh.connection_id
        || pending?.transport !== "continue" || pending.phase !== "intent"
        || !canContinueStatus(fresh, messageId) || !runOnCurrentEndpoint(store, fresh)) return;
      await modelSwitch.resumeProviderContinue(fresh, pending, () => {
        const current = store.runs.getStageRun(fresh.id) ?? fresh;
        if (!canContinueStatus(current, messageId) || !runOnCurrentEndpoint(store, current)) {
          if (current.status === "running" && !runOnCurrentEndpoint(store, current)) observationsCommit.markUnreachable(current, RETARGETED_RUN);
          return false;
        }
        return Boolean(current.connection_id && observations.ready(current.connection_id));
      });
    });
    return;
  }
  const target = observationsCommit.observationTarget(run);
  if (target) await observationsCommit.requestLiveCheck(target);
  else if (run.status === "starting") await creation.recoverStarting(run, connectionId);
  else observationsCommit.markUnreachable(run, "当前运行缺少可用于查证的代理标识。");
}

export class EngineDrivers {
  private webhook: WebhookDispatchFlow | null = null;

  constructor(
    readonly registry: ExecutionDriverRegistry,
    private readonly paseoDispatch: (input: DispatchStageInput) => Promise<DriverDispatchResult>,
  ) {}

  attachWebhook(flow: WebhookDispatchFlow): void {
    this.webhook = flow;
  }

  require(type: ExecutionDriverType): ExecutionDriver {
    return this.registry.require(type);
  }

  spawnAgent(run: StageRunRow, token: string, countRetry = false): Promise<DriverDispatchResult> {
    return this.dispatchStage({ run, token, ...(countRetry ? { countRetry: true } : {}) });
  }

  dispatchStage(input: DispatchStageInput): Promise<DriverDispatchResult> {
    return this.registry.require(driverTypeOf(input.run)).dispatchStage(input, {
      paseo: () => this.paseoDispatch(input),
      webhook: (send) => this.webhookFlow().dispatch(input, send),
    });
  }

  reconcileRun(run: StageRunRow, paseo: () => Promise<void>): Promise<DriverReconcileResult> {
    return this.registry.require(driverTypeOf(run)).reconcileRun(run, {
      paseo,
      webhook: () => this.webhookFlow().reconcile(run, (input) => this.dispatchStage(input)),
    });
  }

  connectionReady(store: FolioStore, observations: WorkflowObservations, connectionId: string): boolean {
    const type = connectionDriverType(store, connectionId);
    return this.registry.require(type).isTargetReady(connectionId, (id) => observations.ready(id));
  }

  private webhookFlow(): WebhookDispatchFlow {
    if (!this.webhook) throw new Error("Webhook dispatch flow not attached");
    return this.webhook;
  }
}
