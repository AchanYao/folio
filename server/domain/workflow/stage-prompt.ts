import { renderError } from "@shared/errors.js";
import { composeEffectiveStagePrompt } from "@shared/stage-prompt.js";
import type { TaskStageRow } from "../../store/workflow.js";

export const MISSING_STAGE_PROMPT_SNAPSHOT = renderError("prompt_template.snapshot_missing", "zh");

/** Null means an invalid bound snapshot, not a blank or unbound prompt. */
export function resolveTaskStageEffectivePrompt(stage: Pick<TaskStageRow, "shared_prompt_id" | "shared_prompt_content" | "prompt_template">): string | null {
  if (!stage.shared_prompt_id) return stage.prompt_template;
  if (!stage.shared_prompt_content?.trim()) return null;
  return composeEffectiveStagePrompt(stage.shared_prompt_content, stage.prompt_template);
}

export function stageRunPromptSnapshot(stage: TaskStageRow) {
  return {
    shared_prompt_id: stage.shared_prompt_id ?? null,
    shared_prompt_name: stage.shared_prompt_name ?? null,
    shared_prompt_version: stage.shared_prompt_version ?? null,
  };
}
