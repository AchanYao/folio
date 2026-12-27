import { createHash } from "node:crypto";
import { PROMPT_TEMPLATE_DESCRIPTION_MAX_LENGTH, PROMPT_TEMPLATE_MAX_COUNT, PROMPT_TEMPLATE_NAME_MAX_LENGTH, type PromptLengthConflicts, type PromptTemplateDto } from "@shared/dto/prompt-template.js";
import { effectiveStagePromptLength, STAGE_PROMPT_MAX_LENGTH } from "@shared/stage-prompt.js";
import type { TokenPermission } from "@shared/token-permissions.js";
import type { StageKind } from "@shared/vocab.js";
import { newId } from "./crypto.js";
import { httpError } from "./errors.js";
import { parseOptimisticVersion } from "./optimistic-version.js";
import type { AdminAuditActor } from "./store/audit.js";
import type { FolioStore } from "./store/index.js";
import type { PromptTemplateRow, PromptTemplatesStore } from "./store/prompt-templates.js";
import { assertPrivilegedStagesPermissions } from "./token-auth.js";

export type PromptTemplateActor = AdminAuditActor & { tokenPermissions?: ReadonlySet<TokenPermission> };

export function presentPromptTemplate(row: ReturnType<PromptTemplatesStore["list"]>[number]): PromptTemplateDto {
  return {
    id: row.id, name: row.name, description: row.description, content: row.content, version: row.version,
    workflowStageCount: row.workflowStageCount, openTaskStageCount: row.openTaskStageCount,
    outdatedTaskStageCount: row.outdatedTaskStageCount, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

export function getPromptTemplate(store: FolioStore, id: string): PromptTemplateDto {
  const row = store.promptTemplates.getWithCounts(id);
  if (!row) throw httpError(404, "not_found", "prompt_template.not_found");
  return presentPromptTemplate(row);
}

export function getPromptTemplateReferences(store: FolioStore, id: string) {
  return store.db.transaction(() => {
    const row = requirePromptTemplate(store, id);
    return store.promptTemplates.references(row.id, row.version);
  })();
}

export function parseSharedPromptId(value: unknown, kind?: StageKind): string | null {
  if (value == null) return null;
  if (typeof value !== "string") throw httpError(400, "bad_field", "stage_config.shared_prompt_id");
  const id = value.trim() || null;
  if (id && kind !== undefined && kind !== "agent") throw httpError(400, "bad_field", "stage_config.shared_prompt_agent_only");
  return id;
}

export function forbidStageTokenPromptBinding(stage: unknown): void {
  if (stage && typeof stage === "object" && Object.hasOwn(stage, "sharedPromptId")) {
    throw httpError(403, "forbidden", "prompt_template.stage_token_forbidden");
  }
}

export function resolvePromptTemplateId(input: Record<string, unknown>): string {
  const id = input.id === undefined ? "" : parseId(input.id);
  const alias = input.promptTemplateId === undefined ? "" : parseId(input.promptTemplateId);
  if (!id && !alias) throw httpError(400, "bad_field", "prompt_template.id_required");
  if (id && alias && id !== alias) throw httpError(400, "bad_field", "prompt_template.id_mismatch");
  return id || alias;
}

export function createPromptTemplate(store: FolioStore, body: Record<string, unknown>, actor: AdminAuditActor): PromptTemplateDto {
  const name = parseName(body.name);
  const description = parseDescription(body.description);
  const content = parseContent(body.content);
  return store.transaction(() => {
    const catalog = store.promptTemplates;
    if (catalog.count() >= PROMPT_TEMPLATE_MAX_COUNT) throw httpError(400, "prompt_template_limit", "prompt_template.limit_reached");
    const nameKey = name.toLowerCase();
    if (catalog.hasName(nameKey)) throw httpError(409, "duplicate_prompt_template", "prompt_template.duplicate_name");
    const now = new Date().toISOString();
    const row = { id: newId("ptpl"), name, name_key: nameKey, description, content, version: 0, created_at: now, updated_at: now };
    catalog.insert(row);
    audit(store, "created", row, null, actor, now);
    return getPromptTemplate(store, row.id);
  });
}

export function updatePromptTemplate(store: FolioStore, id: string, body: Record<string, unknown>, actor: PromptTemplateActor): PromptTemplateDto {
  const expected = parseOptimisticVersion(body.version);
  return store.transaction(() => {
    const catalog = store.promptTemplates;
    const fresh = requirePromptTemplate(store, id);
    if (fresh.version !== expected) throw httpError(409, "conflict", "prompt_template.version_conflict", undefined, { details: { version: fresh.version } });
    if (body.name === undefined && body.description === undefined && body.content === undefined) {
      throw httpError(400, "bad_field", "prompt_template.patch_empty");
    }
    const name = body.name === undefined ? fresh.name : parseName(body.name);
    const nameKey = name.toLowerCase();
    if (nameKey !== fresh.name_key && catalog.hasName(nameKey)) throw httpError(409, "duplicate_prompt_template", "prompt_template.duplicate_name");
    const description = body.description === undefined ? fresh.description : parseDescription(body.description);
    const content = body.content === undefined ? fresh.content : parseContent(body.content);
    const details: PromptLengthConflicts = { conflicts: [], omittedCount: 0 };
    const privileges = { allow_agent_dispatch: 0, allow_agent_submit_setup_proposal: 0 };
    for (const { localPrompt, templateId, templateName, stageId, stageName, allow_agent_dispatch, allow_agent_submit_setup_proposal } of catalog.workflowBindings(id, true)) {
      if (allow_agent_dispatch === 1) privileges.allow_agent_dispatch = 1;
      if (allow_agent_submit_setup_proposal === 1) privileges.allow_agent_submit_setup_proposal = 1;
      const combinedLength = effectiveStagePromptLength(content, localPrompt);
      if (combinedLength <= STAGE_PROMPT_MAX_LENGTH) continue;
      if (details.conflicts.length < 20) details.conflicts.push({ templateId, templateName, stageId, stageName, combinedLength, maxLength: STAGE_PROMPT_MAX_LENGTH });
      else details.omittedCount += 1;
    }
    assertPrivilegedStagesPermissions(actor.tokenPermissions, [privileges]);
    if (details.conflicts.length) throw httpError(400, "prompt_too_long", "prompt_template.combined_too_long", undefined, { details });
    const now = new Date(Math.max(Date.now(), Date.parse(fresh.updated_at) + 1)).toISOString();
    const row = { ...fresh, name, name_key: nameKey, description, content, version: fresh.version + 1, updated_at: now };
    catalog.update(row);
    audit(store, "updated", row, fresh, actor, now);
    return getPromptTemplate(store, id);
  });
}

export function deletePromptTemplate(store: FolioStore, id: string, actor: AdminAuditActor) {
  return store.transaction(() => {
    const row = requirePromptTemplate(store, id);
    const workflowStages = [...store.promptTemplates.workflowBindings(id)];
    if (workflowStages.length) throw httpError(409, "prompt_template_in_use", "prompt_template.in_use", undefined, { details: { workflowStages } });
    store.promptTemplates.delete(id);
    audit(store, "deleted", row, row, actor, new Date().toISOString());
    return { ok: true as const, deleted: { id, name: row.name } };
  });
}

function requirePromptTemplate(store: FolioStore, id: string): PromptTemplateRow {
  const row = store.promptTemplates.get(id);
  if (!row) throw httpError(404, "not_found", "prompt_template.not_found");
  return row;
}

function parseId(value: unknown): string {
  if (typeof value !== "string") throw httpError(400, "bad_field", "prompt_template.id_required");
  return value.trim();
}

function parseName(value: unknown): string {
  if (typeof value !== "string") throw httpError(400, "bad_field", "prompt_template.name_invalid");
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127) throw httpError(400, "bad_field", "prompt_template.name_control");
  }
  const name = value.trim();
  if (!name || name.length > PROMPT_TEMPLATE_NAME_MAX_LENGTH) throw httpError(400, "bad_field", "prompt_template.name_invalid");
  return name;
}

function parseDescription(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length <= PROMPT_TEMPLATE_DESCRIPTION_MAX_LENGTH) return trimmed;
  }
  throw httpError(400, "bad_field", "prompt_template.description_invalid");
}

function parseContent(value: unknown): string {
  if (typeof value !== "string" || value.length > STAGE_PROMPT_MAX_LENGTH || !value.trim()) {
    throw httpError(400, "bad_field", "prompt_template.content_invalid");
  }
  return value;
}

function audit(store: FolioStore, op: string, row: PromptTemplateRow, before: PromptTemplateRow | null, actor: AdminAuditActor, now: string): void {
  const { id, name, version, content } = row;
  store.audit.insert(`prompt_template.${op}`, { id, name }, actor, {
    id, name, version, descriptionChanged: row.description !== (before?.description ?? ""),
    contentChanged: content !== before?.content, contentLength: content.length,
    contentSha256: createHash("sha256").update(content).digest("hex"),
  }, now);
}
