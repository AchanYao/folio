import { createHash } from "node:crypto";
import { renderError } from "@shared/errors.js";
import { composeEffectiveStagePrompt } from "@shared/stage-prompt.js";
import { supportsNativeSystemPrompt, type StagePromptDelivery } from "@shared/system-prompt-support.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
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

export function stagePromptHash(record: string): string {
  return createHash("sha256").update(record, "utf8").digest("hex");
}

/**
 * Stage prompt reuse truth table: only a confirmed non-empty native prompt whose
 * record is unchanged on a native target may continue the session, while a
 * confirmed empty record may stay empty on any delivery channel.
 */
export function stagePromptCompatible(
  confirmed: { prompt: string; stagePromptDelivery: StagePromptDelivery | null } | null,
  currentRecord: string,
  targetProvider: string,
): boolean {
  if (!confirmed || confirmed.stagePromptDelivery == null) return false;
  if (currentRecord === "") return confirmed.prompt === "";
  return confirmed.stagePromptDelivery === "native"
    && supportsNativeSystemPrompt(targetProvider)
    && stagePromptHash(confirmed.prompt) === stagePromptHash(currentRecord);
}

/**
 * Terminal cleanup: an unresolved create replacement keeps its snapshot for the
 * read-only provenance view; an unconfirmed reuse or unarmed run clears pending
 * prompt state, while a confirmed session keeps its reused_body_hash.
 */
export function clearTerminalStagePrompt(
  store: FolioStore,
  run: Pick<StageRunRow, "id" | "unreconciled_nonce" | "reuse_dispatch_json" | "paseo_agent_id">,
): void {
  if (run.reuse_dispatch_json == null && (run.unreconciled_nonce != null || run.paseo_agent_id != null)) return;
  store.runs.clearPendingStagePrompt(run.id);
}
