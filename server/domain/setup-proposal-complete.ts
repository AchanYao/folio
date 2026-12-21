import type { FolioStore } from "../store/index.js";
import { HttpError } from "../errors.js";
import { humanAcceptanceAction, type WorkflowActor } from "./workflow/rules.js";

const OPEN_RUN: Record<string, true> = {
  starting: true,
  running: true,
  waiting_human: true,
  waiting_timer: true,
  awaiting_delivery: true,
};

export type SetupProposalAdvanceEngine = {
  approveStage(taskId: string, stageId: string, actor: WorkflowActor, input: { summary: string; expectedRunId?: string | null }): Promise<void>;
  acceptTask(taskId: string, actor: WorkflowActor, expectedRunId: string | null): Promise<void>;
};

export async function completeSetupConfirmation(
  store: FolioStore,
  engine: SetupProposalAdvanceEngine,
  taskId: string,
  actor: WorkflowActor,
  expectedRunId: string | null,
  hasProjects: boolean,
): Promise<{ advanced: boolean; warning: { "zh-CN": string; en: string } | null }> {
  const summary = hasProjects ? "确认并创建所选项" : "确认并创建所选流程";
  try {
    const task = store.tasks.getTask(taskId);
    if (!task) return { advanced: false, warning: null };
    const stages = store.workflow.listTaskStages(taskId);
    const run = task.current_run_id ? store.runs.getStageRun(task.current_run_id) : null;
    if (run && run.kind === "human_only" && OPEN_RUN[run.status] && run.task_stage_id === task.current_stage_id) {
      await engine.approveStage(taskId, run.task_stage_id, actor, { summary, expectedRunId });
      return { advanced: true, warning: null };
    }
    const action = humanAcceptanceAction(store, task, stages, run);
    if (action?.kind === "accept_task") {
      await engine.acceptTask(taskId, actor, action.expectedRunId);
      return { advanced: true, warning: null };
    }
    if (action?.kind === "approve_final_stage" && action.stageId) {
      await engine.approveStage(taskId, action.stageId, actor, { summary, expectedRunId: action.expectedRunId });
      return { advanced: true, warning: null };
    }
    return { advanced: false, warning: null };
  } catch (error) {
    const reason = error instanceof HttpError ? error.message : "阶段没有自动完成。";
    return {
      advanced: false,
      warning: hasProjects
        ? { "zh-CN": `项目和流程已保留，但确认阶段没有自动完成：${reason}`, en: "The projects and workflows were kept, but the confirmation stage did not finish automatically." }
        : { "zh-CN": `流程已保留，但确认阶段没有自动完成：${reason}`, en: "The workflows were kept, but the confirmation stage did not finish automatically." },
    };
  }
}