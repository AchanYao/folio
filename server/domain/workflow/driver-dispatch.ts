import { newId } from "../../crypto.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import { parseWebhookDispatch } from "../../store/webhook-execution.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import type { DispatchStageInput, DriverDispatchResult, DriverHttpOutcome, DriverReconcileResult, WebhookDispatchSnapshot } from "../ports/execution-driver.js";
import type { WebhookBoundConfig } from "../ports/webhook-execution.js";
import { isTaskClosed } from "../task-closure.js";
import { rolePromptHash } from "../../roles.js";
import { issueToken } from "./rules.js";
import { resolveTaskStageEffectivePrompt, stageRunPromptSnapshot } from "./stage-prompt.js";
import { acceptWebhookRunInTx } from "./webhook-run-state.js";

type Host = {
  stamp(): string;
  withLaunchLock<T>(runId: string, work: () => Promise<T>): Promise<T | undefined>;
  failRun(run: StageRunRow, reason: string): void;
  readConfig(connectionId: string): WebhookBoundConfig | null;
  settleLaunchingEvents(): void;
  drain(): void;
  stopped(): boolean;
  demo?: boolean;
};

type Armed = { snapshot: WebhookDispatchSnapshot } | { result: DriverDispatchResult };

export class WebhookDispatchFlow {
  private readonly shutdown = new AbortController();

  constructor(private readonly store: FolioStore, private readonly agentBaseUrl: string, private readonly host: Host) {}

  close(): void { this.shutdown.abort(); }

  async dispatch(input: DispatchStageInput, send: (snapshot: WebhookDispatchSnapshot) => Promise<DriverHttpOutcome>): Promise<DriverDispatchResult> {
    if (this.host.stopped() || input.countRetry) return { kind: "deferred" };
    return await this.host.withLaunchLock(input.run.id, async () => {
      const armed = this.store.transaction(() => this.arm(input));
      if ("result" in armed) return armed.result;
      const { snapshot } = armed;
      const receipt = await send(snapshot);
      if (this.host.stopped() || this.shutdown.signal.aborted) return receipt.outcome;
      this.store.transaction(() => this.settle(input.run.id, snapshot.deliveryId, receipt));
      if (receipt.outcome.kind === "unknown") this.host.drain();
      else this.host.settleLaunchingEvents();
      return receipt.outcome;
    }) ?? { kind: "deferred" };
  }

  async reconcile(run: StageRunRow, dispatch: (input: DispatchStageInput) => Promise<DriverDispatchResult>): Promise<DriverReconcileResult> {
    if (run.status !== "starting") return "noop";
    if (!run.spawn_nonce) {
      const result = await dispatch({ run, token: "" });
      return result.kind === "deferred" ? "deferred" : result.kind === "rejected" || result.kind === "not_sent" ? "failed" : "dispatched";
    }
    return this.store.transaction(() => {
      const fresh = this.store.runs.getStageRun(run.id);
      const task = fresh && this.store.tasks.getTask(fresh.task_id);
      const nonce = run.spawn_nonce!;
      if (!fresh || fresh.status !== "starting" || fresh.driver_type !== "webhook" || fresh.spawn_nonce !== nonce
        || fresh.unreconciled_nonce === nonce || !task || task.current_run_id !== fresh.id || task.workflow_state === "waiting_slot" || isTaskClosed(task)) return "noop";
      const now = this.host.stamp();
      const record = parseWebhookDispatch(fresh.driver_dispatch_json);
      this.store.runs.updateStageRun(run.id, { unreconciled_nonce: nonce, updated_at: now, driver_dispatch_json: JSON.stringify({ ...record,
        verdict: { deliveryId: nonce, state: "unknown", httpStatus: null, durationMs: null, externalRunId: null,
          dispatchedAt: fresh.started_at, errorSummary: "Dispatch outcome was not recorded before restart" },
      }) });
      reconcileInboxNotificationTasks(this.store, [fresh.task_id], { now });
      return "marked_unreconciled";
    });
  }

  private arm(input: DispatchStageInput): Armed {
    const run = this.store.runs.getStageRun(input.run.id);
    if (!run || run.status !== "starting" || run.driver_type !== "webhook" || run.spawn_nonce) return { result: { kind: "deferred" } };
    const task = this.store.tasks.getTask(run.task_id);
    const stage = this.store.workflow.getActiveTaskStage(run.task_stage_id);
    if (!task || !stage || isTaskClosed(task) || task.current_run_id !== run.id || task.workflow_state === "waiting_slot") return { result: { kind: "deferred" } };

    const fail = (reason: string): Armed => { this.host.failRun(run, reason); return { result: { kind: "not_sent", reason } }; };
    if (this.host.demo) return fail("Webhook dispatch is disabled in demo mode");
    const config = run.connection_id && this.host.readConfig(run.connection_id);
    if (!config) return fail("Webhook target or matching credential generation is unavailable");
    const project = this.store.tasks.getProject(task.project_id);
    const prompt = resolveTaskStageEffectivePrompt(stage);
    const role = stage.role_id ? this.store.roles.getRole(stage.role_id) : null;
    if (!project || prompt === null || (stage.role_id && !role)) return fail("Webhook stage instructions or role are unavailable");
    const now = this.host.stamp();
    const deliveryId = newId("whd");
    let token = input.token;
    if (!token) {
      // A process that died before arming never sent its former plaintext token.
      this.store.auth.revokeRunTokens(run.id, now);
      token = issueToken(this.store, run, stage, now);
    }
    this.store.runs.updateStageRun(run.id, { spawn_nonce: deliveryId, updated_at: now, ...stageRunPromptSnapshot(stage),
      ...(role ? { role_id: role.id, role_name: role.name, role_version: role.version, role_prompt_hash: rolePromptHash(role.system_prompt.trim()) } : {}),
      driver_dispatch_json: JSON.stringify({ binding: { connectionId: run.connection_id, configGeneration: config.configGeneration } }),
    });
    const baseUrl = this.agentBaseUrl.replace(/\/+$/, "");
    const callbackRoot = `${baseUrl}/api/agent/v1/tasks/${encodeURIComponent(task.id)}`;
    return { snapshot: { ...config, deliveryId, dispatchedAt: now, signal: this.shutdown.signal, envelope: {
      schemaVersion: 1, event: "stage.dispatch", deliveryId, occurredAt: now, driver: "webhook",
      task: { id: task.id, title: task.title, projectId: project.id, projectName: project.name, status: task.status, priority: task.priority,
        external: { ref: task.external_ref, url: task.external_url, sourceId: task.external_source_id } },
      stage: { id: stage.id, name: stage.name, position: stage.position, attempt: run.attempt, prompt,
        role: role ? { id: role.id, name: role.name, systemPrompt: role.system_prompt } : null },
      run: { id: run.id, attempt: run.attempt, startedAt: run.started_at },
      callback: { baseUrl, token, contextUrl: `${callbackRoot}/context?mode=stage`, commentsUrl: `${callbackRoot}/comments`,
        evidenceUrl: `${callbackRoot}/evidences`, reviewBriefUrl: `${callbackRoot}/briefs`, deliverUrl: `${callbackRoot}/deliver`,
        rejectUrl: `${callbackRoot}/reject`, mcpUrl: `${baseUrl}/api/agent/v1/mcp` },
    } } };
  }

  private settle(runId: string, nonce: string, { outcome, meta }: DriverHttpOutcome): void {
    const run = this.store.runs.getStageRun(runId);
    if (!run || run.driver_type !== "webhook" || run.spawn_nonce !== nonce) return;
    const dispatch = parseWebhookDispatch(run.driver_dispatch_json);
    const task = this.store.tasks.getTask(run.task_id);
    if (run.status !== "starting" || !task || task.current_run_id !== run.id || isTaskClosed(task)) {
      if (outcome.kind === "accepted" && !dispatch.observation && dispatch.verdict?.httpStatus == null) {
        this.store.runs.updateStageRun(run.id, { driver_dispatch_json: JSON.stringify({ ...dispatch, observation: meta }), updated_at: run.updated_at });
      }
      return;
    }
    const now = this.host.stamp();
    if (outcome.kind === "accepted") {
      acceptWebhookRunInTx(this.store, run, now, meta);
      return;
    }
    this.store.runs.updateStageRun(run.id, { driver_dispatch_json: JSON.stringify({ ...dispatch, verdict: meta }),
      ...(outcome.kind === "unknown" ? { unreconciled_nonce: nonce } : {}), updated_at: now });
    if (outcome.kind === "unknown") reconcileInboxNotificationTasks(this.store, [run.task_id], { now });
    else this.host.failRun(run, outcome.reason);
  }
}
