import type { TaskStatus } from "@shared/types.js";
import type { StageKind, WorkflowState } from "@shared/types.js";
import type { DeskStore, TaskRow } from "../db.js";
import { humanAcceptanceAction } from "./workflow.js";

export type InboxReason = "permission" | "blocked" | "needs_check" | "awaiting_review" | "awaiting_delivery" | "workflow_failed";

const AWAITING_DELIVERY_DETAIL = "代理已经停下，但没有调用交付。可以在 Paseo 里继续对话，或在 Folio 里通过或打回；不会自动进入下一阶段。";

export type InboxItem = {
  taskId: string;
  title: string;
  projectName: string;
  status: TaskStatus;
  reason: InboxReason;
  detail: string;
  updatedAt: string;
  stageKind: StageKind | null;
  stageName: string | null;
  workflowState: WorkflowState;
};

const RANK: Record<InboxReason, number> = {
  permission: 0,
  blocked: 1,
  workflow_failed: 1,
  needs_check: 2,
  awaiting_delivery: 2,
  awaiting_review: 3,
};

type InboxCore = Omit<InboxItem, "stageKind" | "stageName" | "workflowState">;

export function buildInbox(store: DeskStore): InboxItem[] {
  const items: InboxItem[] = [];
  for (const task of store.listTasks({})) {
    if (task.status === "done") continue;
    const dispatches = store.listDispatches(task.id);
    const candidates: InboxCore[] = [];
    if (dispatches.some((row) => row.state === "permission") || task.workflow_state === "blocked") {
      candidates.push(item(task, "permission", "Paseo 权限或回合需要人在 Paseo 里处理，Folio 不会代批。"));
    }
    if (task.workflow_state !== "failed" && task.workflow_state !== "blocked" && task.status === "blocked") {
      candidates.push(item(task, "blocked", "任务受阻。"));
    }
    if (dispatches.some((row) => row.state === "unknown" || row.state === "timeout" || row.state === "error")) {
      candidates.push(item(task, "needs_check", "有一次派发的结果需要人确认。超时和中断都不是完成。"));
    }
    if (task.workflow_state === "failed") {
      candidates.push(item(task, "workflow_failed", "流程失败，可以重试当前阶段。"));
    }
    const currentRun = task.current_run_id ? store.getStageRun(task.current_run_id) : null;
    const currentStage = task.current_stage_id ? store.getTaskStage(task.current_stage_id) : null;
    const parked = currentRun?.auto_reject_parked === 1
      ? `自动打回已达上限（${task.auto_reject_count}/${currentStage?.max_rejects ?? task.auto_reject_count}），需要人工通过或打回。`
      : null;
    if (task.workflow_state === "awaiting_delivery") {
      candidates.push(item(task, "awaiting_delivery", AWAITING_DELIVERY_DETAIL));
    }
    const legacyAgentIdle = currentRun?.kind === "agent"
      && currentRun.status === "waiting_human"
      && currentRun.auto_reject_parked !== 1;
    if (legacyAgentIdle) {
      candidates.push(item(task, "awaiting_delivery", AWAITING_DELIVERY_DETAIL));
    }
    // waiting_timer 是正常的定时等待，不是失败或阻塞，不进收件箱。
    // 末段非人工阶段在 auto_advance=1（或 delay）交付或到期后直接完成，不再为结单进入待验收。
    // 末段显式 auto_advance=0 仍停在 waiting_human，继续出现在待验收。
    if (task.workflow_state === "waiting_human" && !legacyAgentIdle) {
      candidates.push(item(task, "awaiting_review", parked ?? "流程停在人工节点，需要在 Folio 里通过或打回。"));
    }
    if (
      task.workflow_state !== "waiting_slot"
      && currentRun?.status === "starting"
      && currentRun.unreconciled_nonce != null
      && currentRun.unreconciled_nonce === currentRun.spawn_nonce
    ) {
      candidates.push(item(task, "needs_check", "重启后暂未在 Paseo 目录找到原代理，已保留原令牌等待自动对账（如确认未启动可点击重试）。"));
    }
    if (task.status === "awaiting_review") {
      candidates.push(item(task, "awaiting_review", parked ?? `等 ${task.reviewer_name} 验收。回合结束不等于通过。`));
    }
    candidates.sort((a, b) => RANK[a.reason] - RANK[b.reason]);
    const chosen = candidates[0];
    if (chosen) items.push(enrich(store, task, chosen));
  }
  return items.sort((a, b) => RANK[a.reason] - RANK[b.reason] || b.updatedAt.localeCompare(a.updatedAt));
}

function enrich(
  store: DeskStore,
  task: TaskRow,
  chosen: InboxCore,
): InboxItem {
  const stages = store.listTaskStages(task.id);
  const current = stages.find((stage) => stage.id === task.current_stage_id) ?? null;
  const deliveredFinal = chosen.reason === "awaiting_review"
    && stages.at(-1)?.status === "delivered"
    && humanAcceptanceAction(store, task, stages, null)?.kind === "accept_task";
  return {
    ...chosen,
    detail: deliveredFinal ? "最后阶段已交付，等待人工验收。" : chosen.detail,
    stageKind: current?.kind ?? null,
    stageName: current?.name ?? null,
    workflowState: task.workflow_state,
  };
}

function item(
  task: { id: string; title: string; project_name?: string; status: TaskStatus; updated_at: string },
  reason: InboxReason,
  detail: string,
): InboxCore {
  return {
    taskId: task.id,
    title: task.title,
    projectName: task.project_name ?? "",
    status: task.status,
    reason,
    detail,
    updatedAt: task.updated_at,
  };
}
