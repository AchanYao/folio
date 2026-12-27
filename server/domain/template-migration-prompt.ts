import type { SharedPromptMetadata } from "@shared/dto/prompt-template.js";
import { composeEffectiveStagePrompt } from "@shared/stage-prompt.js";
import type { TaskTemplateMigrationPreview } from "@shared/dto/workflow.js";
import type { FolioStore } from "../store/index.js";
import type { PromptTemplateRow } from "../store/prompt-templates.js";
import type { WorkflowStageRow } from "../store/templates.js";
import type { TaskStageRow } from "../store/workflow.js";
import { resolveTaskStageEffectivePrompt } from "./workflow/stage-prompt.js";
import type { StageFieldPatch } from "./workflow-patch.js";

export function migrationPromptTemplates(store: FolioStore, stages: WorkflowStageRow[]): Map<string, PromptTemplateRow> | null {
  const prompts = new Map<string, PromptTemplateRow>();
  for (const { shared_prompt_id: id } of stages) {
    if (!id || prompts.has(id)) continue;
    const row = store.promptTemplates.get(id);
    if (!row) return null;
    prompts.set(id, row);
  }
  return prompts;
}

export function migrationPromptBindingChanged(stage: TaskStageRow, target: WorkflowStageRow, prompts: ReadonlyMap<string, PromptTemplateRow>): boolean {
  const row = target.shared_prompt_id ? prompts.get(target.shared_prompt_id) : undefined;
  return stage.shared_prompt_id !== (row?.id ?? null) || stage.shared_prompt_name !== (row?.name ?? null)
    || stage.shared_prompt_version !== (row?.version ?? null) || stage.shared_prompt_content !== (row?.content ?? null);
}

export function migrationPromptDiff(stage: TaskStageRow, fields: StageFieldPatch | undefined, prompts: ReadonlyMap<string, PromptTemplateRow>): TaskTemplateMigrationPreview["stageDiff"][number]["promptDiff"] {
  if (!fields || (!("shared_prompt_id" in fields) && !("prompt_template" in fields))) return null;
  const before = resolveTaskStageEffectivePrompt(stage) ?? "";
  const beforeShared = stage.shared_prompt_id ? {
    sharedPromptId: stage.shared_prompt_id, sharedPromptName: stage.shared_prompt_name, sharedPromptVersion: stage.shared_prompt_version,
  } : undefined;
  const row = typeof fields.shared_prompt_id === "string" ? prompts.get(fields.shared_prompt_id) : undefined;
  const afterShared: SharedPromptMetadata | undefined = row ? { sharedPromptId: row.id, sharedPromptName: row.name, sharedPromptVersion: row.version }
    : fields.shared_prompt_id === null ? undefined : beforeShared;
  const content = fields.shared_prompt_id === undefined ? stage.shared_prompt_content : row?.content;
  return {
    before, after: composeEffectiveStagePrompt(content, fields.prompt_template ?? stage.prompt_template),
    ...(beforeShared ? { beforeShared } : {}), ...(afterShared ? { afterShared } : {}),
  };
}
