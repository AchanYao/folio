import { analyzeTemplatePrompts, type TemplatePromptCheck } from "@shared/template-prompt-lint.js";
import type { FolioStore } from "../../store/index.js";
import type { WorkflowTemplateRow } from "../../store/templates.js";

function toLintInput(store: FolioStore, row: WorkflowTemplateRow) {
  return {
    id: row.id,
    name: row.name,
    stages: store.templates.listWorkflowStages(row.id).map((stage) => ({
      position: stage.position,
      name: stage.name,
      promptTemplate: stage.prompt_template,
    })),
  };
}

export function checkTemplatePrompts(store: FolioStore, row: WorkflowTemplateRow): TemplatePromptCheck {
  const target = toLintInput(store, row);
  const others = store.templates
    .listWorkflowTemplates()
    .filter((item) => item.id !== row.id)
    .map((item) => toLintInput(store, item));
  return analyzeTemplatePrompts(target, others);
}
