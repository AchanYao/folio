import type { PromptTemplateDto, PromptTemplateReferencesDto, SharedPromptMetadata } from "@shared/dto/prompt-template";
import { api } from "@/lib/api";
import type { Translator } from "@/lib/language";

export const promptTemplatesPath = "/api/prompt-templates";
export const promptTemplatePath = (id: string) => `${promptTemplatesPath}/${encodeURIComponent(id)}`;

export async function listPromptTemplates() {
  return (await api.request<{ promptTemplates: PromptTemplateDto[] }>(promptTemplatesPath)).promptTemplates;
}

export function promptTemplateReferences(id: string) {
  return api.request<PromptTemplateReferencesDto>(`${promptTemplatePath(id)}/references`);
}

export function sharedPromptLabel(row: SharedPromptMetadata, t: Translator): string {
  const title = row.sharedPromptName ?? row.sharedPromptId ?? "";
  return row.sharedPromptVersion == null ? title : t("promptTemplateVersion", title, row.sharedPromptVersion);
}
