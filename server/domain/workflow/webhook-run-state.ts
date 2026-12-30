import type { DriverDispatchMetaDto } from "@shared/dto/execution-driver.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import { parseWebhookDispatch } from "../../store/webhook-execution.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";

/** The caller has verified the current armed run inside this transaction. */
export function webhookAcceptancePatch(run: StageRunRow, receipt?: DriverDispatchMetaDto): Pick<StageRunRow, "driver_dispatch_json" | "unreconciled_nonce"> {
  const dispatch = parseWebhookDispatch(run.driver_dispatch_json);
  const verdict: DriverDispatchMetaDto = receipt ?? {
    state: "accepted", deliveryId: run.spawn_nonce!, httpStatus: null, durationMs: null, externalRunId: null,
    dispatchedAt: dispatch.verdict?.dispatchedAt ?? run.started_at, errorSummary: null,
  };
  return { driver_dispatch_json: JSON.stringify({ ...dispatch, verdict }), unreconciled_nonce: null };
}

export function acceptWebhookRunInTx(store: FolioStore, run: StageRunRow, now: string, receipt?: DriverDispatchMetaDto): void {
  store.runs.updateStageRun(run.id, { status: "running", active_running_since: now, updated_at: now, ...webhookAcceptancePatch(run, receipt) });
  reconcileInboxNotificationTasks(store, [run.task_id], { now });
  store.events.markLaunchingEventsStarted(run.task_id, "started");
}
