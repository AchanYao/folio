import { resolveTaskStageEffectivePrompt } from "../../domain/workflow/stage-prompt.js";
import { httpError } from "../../errors.js";
import type { ReadRedactor } from "../../read-redact.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";
import type { TaskStageRow } from "../../store/workflow.js";
import { presentSharedPromptMetadata } from "../present.js";
import { OPEN_RUN } from "./available-actions.js";

export function omittedStagePromptGuidance(runId: string): string {
  return `Re-read this run's dispatched stage prompt with get_task_context (mode="stage", runId="${runId}", includeOmitted=true). mode="full" shows the current stage configuration, not the prompt dispatched for this run.`;
}

export function stagePromptContext(store: FolioStore, task: TaskRow, stage: TaskStageRow | null, run: StageRunRow | null, includeOmitted: boolean, redactor: ReadRedactor) {
  const active = Boolean(run && run.id === task.current_run_id && OPEN_RUN[run.status]);
  const delivered = run ? store.runs.dispatchedStagePrompt(run, active) : null;
  const runPromptFields = run ? presentSharedPromptMetadata(delivered ?? run, redactor) : {};
  if (!stage) return { omitPrompt: false, fields: {}, runPromptFields };
  // Explicit rereads and historical reads use the dispatch, even after migration.
  // Ordinary compact reads on an open, local-only stage can still show edits.
  const dispatched = delivered && (includeOmitted || delivered.shared_prompt_id || stage.shared_prompt_id || !active) ? delivered : null;
  const effective = dispatched?.prompt ?? resolveTaskStageEffectivePrompt(stage);
  if (effective === null) throw httpError(409, "bad_prompt_snapshot", "prompt_template.snapshot_missing");
  const omitPrompt = !includeOmitted && delivered?.prompt === effective && effective.trim() !== "";
  return {
    omitPrompt,
    runPromptFields,
    fields: {
      ...presentSharedPromptMetadata(dispatched ?? stage, redactor),
      ...(omitPrompt ? { promptTemplateInPrompt: true, promptTemplateLength: effective.length } : { promptTemplate: redactor.text(effective) }),
    },
  };
}
