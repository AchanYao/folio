import { analyzeTemplatePrompts, type TemplatePromptCheck } from "@shared/template-prompt-lint.js";
import { effectiveStagePromptLength } from "@shared/stage-prompt.js";
import type { FolioStore } from "../../store/index.js";
import type { WorkflowTemplateRow } from "../../store/templates.js";

function toLintInput(store: FolioStore, row: WorkflowTemplateRow, catalog?: Map<string, string>) {
  return {
    id: row.id,
    name: row.name,
    stages: store.templates.listWorkflowStages(row.id).map((stage) => {
      const id = stage.shared_prompt_id;
      const input = { position: stage.position, name: stage.name, promptTemplate: stage.prompt_template };
      if (!catalog || !id) return input;
      let content = catalog.get(id);
      if (content === undefined) {
        content = store.promptTemplates.get(id)?.content ?? "";
        catalog.set(id, content);
      }
      return { ...input, effectivePromptLength: effectiveStagePromptLength(content, stage.prompt_template) };
    }),
  };
}

export function checkTemplatePrompts(store: FolioStore, row: WorkflowTemplateRow): TemplatePromptCheck {
  const target = toLintInput(store, row, new Map());
  const others = store.templates
    .listWorkflowTemplates()
    .filter((item) => item.id !== row.id)
    .map((item) => toLintInput(store, item));
  return analyzeTemplatePrompts(target, others);
}
