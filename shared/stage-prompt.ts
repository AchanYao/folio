export const SHARED_PROCEDURE_HEADER = "Shared procedure:";
export const STAGE_SPECIFIC_HEADER = "Stage-specific instructions:";
export const STAGE_PROMPT_MAX_LENGTH = 20_000;
export const STAGE_PROMPT_WARN_LENGTH = 3_000;

const separator = `\n\n${STAGE_SPECIFIC_HEADER}\n`;
const prefix = `${SHARED_PROCEDURE_HEADER}\n`;

export function composeEffectiveStagePrompt(shared: string | null | undefined, local: string): string {
  if (!shared?.trim()) return local;
  if (!local.trim()) return shared;
  return `${prefix}${shared}${separator}${local}`;
}

export function effectiveStagePromptLength(shared: string | null | undefined, local: string): number {
  if (!shared?.trim()) return local.length;
  if (!local.trim()) return shared.length;
  return prefix.length + shared.length + separator.length + local.length;
}
