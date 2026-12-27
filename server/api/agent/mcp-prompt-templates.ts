import type { DeskAgentActor } from "../../actors.js";
import { createPromptTemplate, deletePromptTemplate, getPromptTemplate, getPromptTemplateReferences, presentPromptTemplate, resolvePromptTemplateId, updatePromptTemplate, type PromptTemplateActor } from "../../prompt-templates.js";
import type { FolioStore } from "../../store/index.js";

export function callPromptTemplateTool(store: FolioStore, actor: DeskAgentActor, name: string, args: Record<string, unknown>): unknown {
  const audit: PromptTemplateActor = { actorType: "agent", actorName: actor.name, actorTokenId: actor.tokenId, entry: "mcp", tokenPermissions: actor.permissionSet };
  switch (name) {
    case "list_prompt_templates": return { promptTemplates: store.promptTemplates.list().map(presentPromptTemplate) };
    case "get_prompt_template": {
      const id = resolvePromptTemplateId(args);
      return store.db.transaction(() => ({ promptTemplate: getPromptTemplate(store, id), references: getPromptTemplateReferences(store, id) }))();
    }
    case "create_prompt_template": return { promptTemplate: createPromptTemplate(store, args, audit) };
    case "update_prompt_template": return { promptTemplate: updatePromptTemplate(store, resolvePromptTemplateId(args), args, audit) };
    case "delete_prompt_template": return deletePromptTemplate(store, resolvePromptTemplateId(args), audit);
  }
}
