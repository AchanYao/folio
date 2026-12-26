import { rejectHardLimit } from "@shared/reject-policy.js";
import type { DeskAgentActor, FolioActor } from "../../actors.js";
import type { FolioStore } from "../../store/index.js";
import type { TaskRow } from "../../store/tasks.js";
import type { TaskStageRow } from "../../store/workflow.js";
import { observedPermissions, workflowCloseBlocked } from "../../domain/workflow/rules.js";

export const OPEN_RUN: Record<string, true> = {
  running: true,
  waiting_human: true,
  waiting_timer: true,
  awaiting_delivery: true,
  starting: true,
};

type AvailableAction = {
  tool: string;
  when: string;
  required?: Record<string, string | null>;
  note?: string;
};

export function workflowAvailableActions(store: FolioStore, actor: FolioActor, task: TaskRow): AvailableAction[] {
  const stages = store.workflow.listTaskStages(task.id);
  const stageId = task.current_stage_id ?? (actor.kind === "run" ? store.runs.getStageRun(actor.stageRunId)?.task_stage_id ?? null : null);
  const stage: TaskStageRow | null = stageId ? stages.find(({ id }) => id === stageId) ?? store.workflow.getTaskStage(stageId) : null;
  const run = actor.kind === "run"
    ? store.runs.getStageRun(actor.stageRunId)
    : task.current_run_id
      ? store.runs.getStageRun(task.current_run_id)
      : null;
  if (task.closed_at || task.status === "closed" || task.workflow_state === "closed") return [];
  const bound = stages.length > 0;
  const state = task.workflow_state;
  const inject = actor.kind === "agent"
    ? true
    : Boolean(run && run.external_session !== 1 && (!run.connection_id || store.connections.getConnection(run.connection_id)?.inject_folio_mcp !== 0));
  const canReject = Boolean(stage && stages.some(({ position, allow_agent_dispatch }) => position < stage.position && allow_agent_dispatch !== 1));
  const defaultReject = stage?.default_reject_position != null
    ? stages.find(({ position, allow_agent_dispatch }) => position === stage.default_reject_position && position < stage.position && allow_agent_dispatch !== 1)
    : undefined;
  const targetStageId = defaultReject?.id ?? null;
  const currentRunId = task.current_run_id;
  const setupStatus = store.setupProposals.latestSetupProposal(task.id)?.status;
  const setupOpen = setupStatus === "pending_confirmation" || setupStatus === "partial_failed" || setupStatus === "applying";
  const blockingBrief = store.reviewBriefs.getBlockingBriefForTask(task.id, stage?.id ?? task.current_stage_id);
  const briefBlocking = Boolean(blockingBrief);
  const hasNextStage = Boolean(stage && stages.some(({ position }) => position > stage.position));
  const finalStage = Boolean(stage && stages.at(-1)?.id === stage.id);
  const ownOutage = actor.kind === "run" && Boolean(run?.paseo_unreachable_at) && !store.collaboration.humanBlockMarked(task.id);
  const finalDeliveryBlocked = briefBlocking || Boolean(run && finalStage && !ownOutage && (
    task.status === "blocked" || task.workflow_state === "blocked" || task.workflow_state === "failed"
    || task.workflow_state === "waiting_slot"
    || Boolean(run.paseo_unreachable_at) || observedPermissions(store, run).length > 0
  ));
  const rejectLimitReached = task.auto_reject_count >= rejectHardLimit(task.max_rejects);
  const finalApprovalBlocked = briefBlocking || Boolean(stage && finalStage && workflowCloseBlocked(store, task, run ?? undefined));

  if (task.status === "done" || state === "completed") {
    if (actor.kind !== "agent" || !bound || !stage) return [];
    return filterAgentActions(actor, [{
      tool: "reject_stage",
      when: "Reopen a completed workflow by sending the current stage back for rework.",
      required: { taskId: task.id, stageId: stage.id, targetStageId, expectedRunId: currentRunId, reason: null },
      note: "Pass targetStageId for the earlier stage; omitting it restarts the current stage. Send-back reruns the bound stage, host, and directory only; it does not change the project or template.",
    }], { stage, state, finalStage, briefBlocking }).slice(0, 4);
  }

  if (state === "idle") {
    if (actor.kind !== "agent") return [];
    const actions: AvailableAction[] = [{
      tool: "start_workflow",
      when: "Bind and start the task workflow.",
      required: { taskId: task.id },
      note: bound
        ? "Bound stages are already frozen; starting keeps the current stages and does not change the project or template."
        : "Pass templateId or custom stages to choose the workflow; otherwise the task template, project default template, default-project dispatch, or the project's default direct-run environment is used.",
    }];
    if (!bound) {
      actions.push({
        tool: "update_task",
        when: "Change the project, template preference, or other task properties before start.",
        required: { taskId: task.id },
      });
    }
    actions.push({
      tool: "close_task",
      when: "Close a task that will not be done.",
      required: { taskId: task.id, expectedRunId: null, reason: null },
    });
    return filterAgentActions(actor, actions, { stage, state, finalStage, briefBlocking, unstagedAwaitingReview: !bound && task.status === "awaiting_review" }).slice(0, 4);
  }

  if (state === "failed") {
    if (actor.kind !== "agent") return [];
    const actions: AvailableAction[] = [];
    if (stage && !run?.paseo_unreachable_at) {
      if (!rejectLimitReached) {
        actions.push({
          tool: "reject_stage",
          when: "Rerun the failed stage only when its bound stage, host, and directory are correct.",
          required: { taskId: task.id, stageId: stage.id, targetStageId, expectedRunId: currentRunId, reason: null },
          note: "Pass targetStageId for the earlier stage; omitting it restarts the current stage. reject_stage reruns the bound stage, host, and directory only; it never changes the project or template. If the project or template is wrong, do not send back; close and recreate the task.",
        });
      }
      actions.push({
        tool: "patch_task_workflow",
        when: "Adjust later unstarted stages before rerunning.",
        required: { taskId: task.id, ops: null, reason: null, expectedStageId: stage.id, expectedRunId: currentRunId },
      });
    }
    actions.push({
      tool: "close_task",
      when: "Close the task instead of rerunning when the project or template is wrong.",
      required: { taskId: task.id, expectedRunId: currentRunId, reason: null },
    });
    return filterAgentActions(actor, actions, { stage, state, finalStage, briefBlocking, unstagedAwaitingReview: !bound && task.status === "awaiting_review" }).slice(0, 4);
  }

  if (actor.kind === "run") {
    if (!inject || !run || currentRunId !== run.id) return [];
    const open = OPEN_RUN[run.status] === true;
    if (!open) return [];
    if (state === "waiting_timer") return [];
    if (stage?.allow_agent_dispatch === 1) {
      const dispatchActions: AvailableAction[] = [
        {
          tool: "get_dispatch_context",
          when: "Read sanitized projects, hosts, and templates before routing.",
          note: "Read-only; no secrets are returned.",
        },
      ];
      if (!briefBlocking) {
        dispatchActions.push({
          tool: "dispatch_task",
          when: "Route this task in place and deliver the dispatch stage.",
          required: { action: null, reason: null },
          note: "Route with an action and reason; do not call deliver_stage.",
        });
      }
      return dispatchActions;
    }
    const actions: AvailableAction[] = [];
    if (!finalDeliveryBlocked) {
      actions.push({
        tool: "deliver_stage",
        when: "Deliver the current stage when the work is complete.",
        required: { stageRunId: run.id },
        note: "Use your current run ID; human-only stages require authorization.",
      });
    }
    if (canReject && run.status !== "starting" && !rejectLimitReached) {
      actions.push({
        tool: "reject_stage",
        when: "Send the task back to an earlier stage with a reason when the work cannot proceed.",
        required: { reason: null, ...(defaultReject ? {} : { targetStageId: null }) },
        note: defaultReject
          ? "Omitting targetStageId sends the task back to the default earlier stage. Send-back reruns only the bound stage, host, and directory; it does not change the project or template."
          : "Supply targetStageId for an earlier stage. Send-back reruns only the bound stage, host, and directory; it does not change the project or template.",
      });
    }
    if (state === "waiting_human") return actions.slice(0, 4);
    if (stage?.allow_agent_edit_future_stages === 1) {
      actions.push({
        tool: "patch_task_workflow",
        when: "Change only later stages that have not started.",
        required: { ops: null, reason: null, expectedStageId: stage.id, expectedRunId: run.id },
        note: "Do not change this stage, task policy, later human-only stages, or grant the same permission.",
      });
    }
    if (stage?.allow_agent_submit_setup_proposal === 1) {
      actions.push({
        tool: "submit_setup_proposal",
        when: "Submit a setup proposal draft after reading setup context and history.",
        note: "Do not create projects, templates, or project settings yourself; a person confirms the draft in Folio.",
      });
    }
    if (stage?.allow_agent_edit_task === 1 && actions.length < 4) {
      actions.push({
        tool: "update_task",
        when: "Edit the task requirements with an audited reason.",
        required: { reason: null },
        note: "Only title, description, and acceptanceCriteria can change; changes are recorded automatically.",
      });
    }
    return actions.slice(0, 4);
  }

  const actions: AvailableAction[] = [];
  const waitingForStage = state === "waiting_dependencies" || state === "waiting_slot" || state === "blocked";
  const dispatchOpen = Boolean(stage && stage.allow_agent_dispatch === 1 && !hasNextStage && run && OPEN_RUN[run.status] === true && !run.paseo_unreachable_at && !finalDeliveryBlocked);
  if (dispatchOpen && run) {
    return filterAgentActions(actor, [
      {
        tool: "get_dispatch_context",
        when: "Read sanitized projects, hosts, and templates before routing.",
        required: { taskId: task.id },
        note: "Read-only; no secrets are returned.",
      },
      {
        tool: "dispatch_task",
        when: "Route this task in place and deliver the dispatch stage for the agent.",
        required: { taskId: task.id, expectedRunId: run.id, action: null, reason: null },
        note: "Route with an action and reason; do not call deliver_stage.",
      },
    ], { stage, state, finalStage, briefBlocking }).slice(0, 4);
  }
  if (waitingForStage && store.workflow.activeStageWait(task.id)) {
    actions.push({
      tool: "cancel_stage_wait",
      when: "Cancel the active stage wait and resume the current stage.",
      required: { taskId: task.id, expectedRunId: currentRunId },
    });
  }
  if ((state === "running" || state === "awaiting_delivery" || waitingForStage) && run && OPEN_RUN[run.status] === true && stage && !run.paseo_unreachable_at && !finalDeliveryBlocked) {
    actions.push({
      tool: "deliver_stage",
      when: "Deliver the current open stage on behalf of the agent.",
      required: { taskId: task.id, stageRunId: run.id },
    });
  }
  if (canReject && !rejectLimitReached && (state === "running" || state === "awaiting_delivery" || state === "waiting_human" || state === "waiting_timer" || waitingForStage) && stage && (!run || (run.status !== "starting" && !run.paseo_unreachable_at))) {
    actions.push({
      tool: "reject_stage",
      when: "Send the current stage back to an earlier stage with a reason.",
      required: { taskId: task.id, stageId: stage.id, targetStageId, expectedRunId: currentRunId, reason: null },
      note: "Pass targetStageId for the earlier stage; omitting it restarts the current stage. Send-back reruns the bound stage, host, and directory only; it does not change the project or template.",
    });
  }
  const deliveredFinalStage = state === "waiting_human" && Boolean(stage && stage.status === "delivered" && !hasNextStage);
  if ((state === "waiting_human" || state === "waiting_timer") && stage && !setupOpen && !deliveredFinalStage && !finalApprovalBlocked) {
    actions.unshift({
      tool: "approve_stage",
      when: state === "waiting_timer" ? "Skip the timer and advance the task immediately." : "Approve the current stage.",
      required: { taskId: task.id, stageId: stage.id, expectedRunId: currentRunId },
      ...(stage.kind === "human_only" ? { note: "This is a human-only stage; confirm the human decision before approving." } : {}),
    });
  }
  if (bound) {
    actions.push({
      tool: "patch_task_workflow",
      when: "Adjust later unstarted stages or stage configuration.",
      required: { taskId: task.id, ops: null, reason: null, expectedStageId: stage?.id ?? null, expectedRunId: currentRunId },
    });
  }
  actions.push({
    tool: "close_task",
    when: "Close a task that will not be done.",
    required: { taskId: task.id, expectedRunId: currentRunId, reason: null },
  });
  return filterAgentActions(actor, actions, { stage, state, finalStage, briefBlocking }).slice(0, 4);
}

function filterAgentActions(
  actor: DeskAgentActor,
  actions: AvailableAction[],
  ctx: { stage: TaskStageRow | null; state: string; finalStage: boolean; briefBlocking: boolean; unstagedAwaitingReview?: boolean },
): AvailableAction[] {
  const has = (permission: Parameters<typeof actor.permissionSet.has>[0]) => actor.permissionSet.has(permission);
  return actions.filter((action) => {
    switch (action.tool) {
      case "start_workflow":
        return has("workflow:write") && (!ctx.unstagedAwaitingReview || has("tasks:accept"));
      case "close_task":
      case "patch_task_workflow":
      case "cancel_stage_wait":
        return has("workflow:write");
      case "dispatch_task":
        if (ctx.stage?.auto_advance === 0 || ctx.state === "waiting_human") {
          return has("workflow:write") && has("workflow:approve_human");
        }
        return has("workflow:write");
      case "update_task":
        return has("tasks:write");
      case "get_dispatch_context":
        return has("tasks:read") && has("config:read");
      case "reject_stage":
        return has("workflow:write") && (!ctx.briefBlocking || has("briefs:decide"));
      case "deliver_stage":
        if (ctx.stage?.kind === "human_only" || ctx.state === "waiting_human") {
          return has("workflow:approve_human") && (!ctx.finalStage || has("tasks:accept"));
        }
        if (ctx.stage?.kind === "delay") {
          return has("workflow:write") && (!ctx.finalStage || has("tasks:accept"));
        }
        return has("workflow:write");
      case "approve_stage":
        if (ctx.state === "waiting_timer") {
          return has("workflow:write") && (!ctx.finalStage || has("tasks:accept"));
        }
        return has("workflow:approve_human") && (!ctx.finalStage || has("tasks:accept"));
      default:
        return false;
    }
  });
}