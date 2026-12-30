import type { NormalizedAgent } from "@shared/dto/connection.js";
import { isAgentWaitingOnWork } from "@shared/liveness.js";
import { parseResourceResumeJson, type ResourceResumeRecord } from "@shared/resource-pools.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import { sameEndpoint } from "../ports/paseo-helpers.js";
import { settleResumeSendResultInTx } from "../resource-pools/resume.js";
import { alignedContinueIntent, continueIntentMessageId, writeContinueWaitStateInTx } from "./continue-intent.js";
import { parsePendingSwitch, switchResumeOwnedByRun } from "./model-switch-state.js";
import type { ResourceResumeDeps } from "./resource-resume-senders.js";
import type { StageRunRow } from "../../store/stage-runs.js";

/** All continue observations run on the same exclusive chain as dispatch. */
export async function observeContinueIfPending(
  deps: ResourceResumeDeps, observed: StageRunRow, agent: NormalizedAgent, inFlightSendIds: ReadonlySet<string>,
): Promise<"fallthrough" | "stop" | "requeue"> {
  const { store, host } = deps;
  const run = store.runs.getStageRun(observed.id);
  if (!run || run.paseo_agent_id !== agent.id || run.connection_id !== observed.connection_id
    || run.paseo_endpoint_generation !== observed.paseo_endpoint_generation) return "stop";
  const pending = parsePendingSwitch(run.pending_switch_json);
  if (pending?.transport !== "continue") return "fallthrough";
  const parsed = parseResourceResumeJson(run.resource_resume_json);
  if (!parsed.ok) return "stop";
  const resume = parsed.resume;
  if (resume?.kind !== "switch_model" && (resume || pending.phase === "intent")) return "fallthrough";
  if (resume && !switchResumeOwnedByRun(run, resume)) return "stop";
  if (!host.runOnCurrentEndpoint(run)) return "stop";
  if (!resume || continueIntentMessageId(pending) === resume.messageId) {
    await host.settleProviderContinue(run, agent, pending);
  }
  if (host.stopped() || pending.phase !== "intent" || resume?.phase !== "queued") return "stop";

  const active = agent.status === "running" || Boolean(agent.activeTurn) || agent.status === "initializing"
    || isAgentWaitingOnWork(agent) || agent.pendingPermissions.length > 0 || agent.attentionReason === "permission";
  const idle = agent.status === "idle" || agent.status === "error" || (agent.status === "closed" && agent.resumable !== false);
  if (!active && (!idle || inFlightSendIds.has(resume.messageId))) return "stop";
  return store.transaction(() => {
    const fresh = store.runs.getStageRun(run.id);
    const task = fresh ? store.tasks.getTask(fresh.task_id) : null;
    if (!fresh || !task || task.current_run_id !== fresh.id || fresh.auto_reject_parked === 1
      || (fresh.status !== "awaiting_delivery" && fresh.status !== "running")
      || fresh.pending_switch_json !== run.pending_switch_json || fresh.resource_resume_json !== run.resource_resume_json
      || !host.runOnCurrentEndpoint(fresh)) return "stop";
    const status = active ? "running" : "awaiting_delivery";
    if (fresh.status !== status || (!active && task.workflow_state !== status) || task.slot_wait_seq == null) {
      writeContinueWaitStateInTx(store, fresh, task, { status, now: host.stamp(), humanHeld: host.humanBlockHeld(task) });
    }
    return active ? "stop" : "requeue";
  });
}

/** `intent` proves no switch was armed; restart may repair the old split write. */
export async function recoverContinueSendingStartup(
  deps: ResourceResumeDeps, run: StageRunRow, resume: ResourceResumeRecord, now: string,
): Promise<"drain" | "none"> {
  const { store, host, observations } = deps;
  const fresh = store.runs.getStageRun(run.id);
  const task = fresh ? store.tasks.getTask(fresh.task_id) : null;
  if (!fresh || !task || task.current_run_id !== fresh.id || fresh.auto_reject_parked === 1) return "none";
  const parsed = parseResourceResumeJson(fresh.resource_resume_json);
  const pending = parsePendingSwitch(fresh.pending_switch_json);
  if (!parsed.ok || parsed.resume?.kind !== "switch_model" || parsed.resume.phase !== "sending"
    || parsed.resume.messageId !== resume.messageId || pending?.transport !== "continue") return "none";
  const connection = fresh.connection_id ? store.connections.getConnection(fresh.connection_id) : null;
  const sameSource = connection && sameEndpoint(fresh, connection) && switchResumeOwnedByRun(fresh, parsed.resume)
    && pending.oldAgentId === fresh.paseo_agent_id;
  if (sameSource && pending.phase === "intent") {
    store.transaction(() => {
      const aligned = alignedContinueIntent(fresh, resume);
      store.runs.updateStageRun(fresh.id, {
        status: "awaiting_delivery",
        ...(aligned ? { pending_switch_json: JSON.stringify(aligned) } : {}),
        resource_resume_json: JSON.stringify({ ...resume, phase: "queued", updatedAt: now }), updated_at: now,
      });
      store.tasks.updateTask(task.id, {
        ...(task.workflow_state === "blocked" ? {} : { workflow_state: "awaiting_delivery", status: host.humanBlockHeld(task) ? "blocked" : "in_progress" }),
        slot_wait_seq: task.slot_wait_seq ?? store.resources.nextSlotWaitSeq(), slot_continuation: 0, updated_at: now,
      });
      reconcileInboxNotificationTasks(store, [task.id], { now });
    });
    return "drain";
  }
  if (sameSource && fresh.paseo_agent_id) {
    const answer = await observations.inspect(connection.id, fresh.paseo_agent_id);
    if (host.stopped()) return "none";
    if (answer.ok && answer.value) await host.settleProviderContinue(fresh, answer.value, pending);
  }
  if (!host.stopped()) store.transaction(() => {
    settleResumeSendResultInTx(store, run.task_id, run.id, resume.messageId, "unknown", host.stamp());
  });
  return "none";
}
