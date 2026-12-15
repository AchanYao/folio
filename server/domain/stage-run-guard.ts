import { isOpenStageRunStatus } from "@shared/vocab.js";
import type { FolioStore } from "../store/index.js";
import { httpError } from "../errors.js";

export function assertStageRunCurrent(store: FolioStore, taskId: string, stageRunId: string, tokenId?: string | null): void {
  const token = tokenId ? store.auth.getRunToken(tokenId) : null;
  const task = store.tasks.getTask(taskId);
  const run = store.runs.getStageRun(stageRunId);
  const open = run != null && isOpenStageRunStatus(run.status);
  if (
    !token ||
    token.revoked_at !== null ||
    token.task_id !== taskId ||
    token.stage_run_id !== stageRunId ||
    !task ||
    !run ||
    run.task_id !== taskId ||
    task.current_run_id !== run.id
  ) {
    throw httpError(401, "agent_auth", "agent.token_invalid");
  }
  if (!open) throw httpError(409, "not_active", "workflow.run_ended");
}
