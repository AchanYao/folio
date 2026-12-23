import { createHash } from "node:crypto";
import {
  ROLE_DESCRIPTION_MAX_LENGTH,
  ROLE_MAX_COUNT,
  ROLE_NAME_MAX_LENGTH,
  ROLE_SYSTEM_PROMPT_MAX_LENGTH,
  hasRoleControlChars,
  roleNameKey,
  type RoleDto,
  type RoleReferencesDto,
} from "@shared/dto/role.js";
import { newId } from "./crypto.js";
import { httpError } from "./errors.js";
import { parseOptimisticVersion } from "./optimistic-version.js";
import type { AdminAuditActor } from "./store/audit.js";
import type { FolioStore } from "./store/index.js";
import type { RoleRow } from "./store/roles.js";

export function rolePromptHash(systemPrompt: string): string {
  return createHash("sha256").update(systemPrompt.trim()).digest("hex");
}

export function presentRole(row: RoleRow): RoleDto {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    systemPrompt: row.system_prompt,
    version: row.version,
    templateStageCount: row.template_stage_count ?? 0,
    activeTaskStageCount: row.active_task_stage_count ?? 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function parseRoleName(value: unknown): string {
  if (typeof value !== "string") throw httpError(400, "bad_field", "role.name_type");
  if (hasRoleControlChars(value)) throw httpError(400, "bad_field", "role.name_control");
  const trimmed = value.trim();
  if (!trimmed) throw httpError(400, "bad_field", "role.name_empty");
  if (trimmed.length > ROLE_NAME_MAX_LENGTH) throw httpError(400, "bad_field", "role.name_long");
  return trimmed;
}

export function parseRoleDescription(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw httpError(400, "bad_field", "role.description_type");
  const trimmed = value.trim();
  if (trimmed.length > ROLE_DESCRIPTION_MAX_LENGTH) throw httpError(400, "bad_field", "role.description_long");
  return trimmed;
}

export function parseRoleSystemPrompt(value: unknown): string {
  if (typeof value !== "string") throw httpError(400, "bad_field", "role.system_prompt_type");
  const trimmed = value.trim();
  if (!trimmed) throw httpError(400, "bad_field", "role.system_prompt_empty");
  if (trimmed.length > ROLE_SYSTEM_PROMPT_MAX_LENGTH) throw httpError(400, "bad_field", "role.system_prompt_long");
  return trimmed;
}

export function parseOptionalStageRoleId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw httpError(400, "bad_field", "role.bad_role_id");
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Verifies inside an active write transaction that every referenced role still exists. */
export function assertRoleIdsExist(store: FolioStore, roleIds: Iterable<string | null | undefined>): void {
  const checked = new Set<string>();
  for (const id of roleIds) {
    if (!id || checked.has(id)) continue;
    checked.add(id);
    if (!store.roles.getRole(id)) {
      throw httpError(400, "bad_role", "role.not_found");
    }
  }
}

export function resolveRoleIdArg(input: Record<string, unknown>): string {
  const rawId = typeof input.id === "string" ? input.id.trim() : "";
  const rawRoleId = typeof input.roleId === "string" ? input.roleId.trim() : "";
  if (input.id !== undefined && typeof input.id !== "string") throw httpError(400, "bad_field", "role.id_required");
  if (input.roleId !== undefined && typeof input.roleId !== "string") throw httpError(400, "bad_field", "role.id_required");
  if (!rawId && !rawRoleId) throw httpError(400, "bad_field", "role.id_required");
  if (rawId && rawRoleId && rawId !== rawRoleId) throw httpError(400, "bad_field", "role.id_mismatch");
  return rawId || rawRoleId;
}

export function createRole(store: FolioStore, body: Record<string, unknown>, actor: AdminAuditActor): RoleDto {
  const name = parseRoleName(body.name);
  const nameKey = roleNameKey(name);
  const description = parseRoleDescription(body.description);
  const systemPrompt = parseRoleSystemPrompt(body.systemPrompt);
  const now = new Date().toISOString();
  const created = store.transaction(() => {
    if (store.roles.countRoles() >= ROLE_MAX_COUNT) {
      throw httpError(400, "role_limit", "role.limit_reached");
    }
    if (store.roles.getRoleByNameKey(nameKey)) {
      throw httpError(409, "duplicate_role", "role.duplicate_name");
    }
    const id = newId("rol");
    store.roles.insertRole({
      id,
      name,
      name_key: nameKey,
      description,
      system_prompt: systemPrompt,
      version: 0,
      created_at: now,
      updated_at: now,
    });
    store.audit.insert(
      "role.created",
      { id, name },
      actor,
      {
        id,
        name,
        descriptionChanged: description.length > 0,
        systemPromptChanged: true,
        systemPromptLength: systemPrompt.length,
      },
      now,
    );
    return store.roles.getRole(id)!;
  });
  return presentRole(created);
}

export function updateRole(store: FolioStore, id: string, body: Record<string, unknown>, actor: AdminAuditActor): RoleDto {
  const expectedVersion = parseOptimisticVersion(body.version);
  const hasName = body.name !== undefined;
  const hasDescription = body.description !== undefined;
  const hasSystemPrompt = body.systemPrompt !== undefined;
  if (!hasName && !hasDescription && !hasSystemPrompt) {
    throw httpError(400, "bad_field", "role.patch_empty");
  }
  const parsedName = hasName ? parseRoleName(body.name) : undefined;
  const parsedDescription = hasDescription ? parseRoleDescription(body.description) : undefined;
  const parsedSystemPrompt = hasSystemPrompt ? parseRoleSystemPrompt(body.systemPrompt) : undefined;
  const now = new Date().toISOString();
  const updated = store.transaction(() => {
    const fresh = store.roles.getRole(id);
    if (!fresh) throw httpError(404, "not_found", "role.not_found");
    if (fresh.version !== expectedVersion) {
      throw httpError(409, "conflict", "role.version_conflict");
    }
    const nextName = parsedName ?? fresh.name;
    const nextNameKey = roleNameKey(nextName);
    if (nextNameKey !== fresh.name_key) {
      const clash = store.roles.getRoleByNameKey(nextNameKey);
      if (clash && clash.id !== fresh.id) {
        throw httpError(409, "duplicate_role", "role.duplicate_name");
      }
    }
    const nextDescription = parsedDescription ?? fresh.description;
    const nextSystemPrompt = parsedSystemPrompt ?? fresh.system_prompt;
    const previous = Date.parse(fresh.updated_at);
    const timestamp = Date.parse(now) <= previous ? new Date(previous + 1).toISOString() : now;
    store.roles.updateRole(fresh.id, {
      name: nextName,
      name_key: nextNameKey,
      description: nextDescription,
      system_prompt: nextSystemPrompt,
      updated_at: timestamp,
    });
    store.audit.insert(
      "role.updated",
      { id: fresh.id, name: nextName },
      actor,
      {
        id: fresh.id,
        name: nextName,
        descriptionChanged: nextDescription !== fresh.description,
        systemPromptChanged: nextSystemPrompt !== fresh.system_prompt,
        systemPromptLength: nextSystemPrompt.length,
      },
      timestamp,
    );
    return store.roles.getRole(fresh.id)!;
  });
  return presentRole(updated);
}

export function deleteRole(
  store: FolioStore,
  id: string,
  actor: AdminAuditActor,
): { ok: true; deleted: { id: string; name: string } } {
  const now = new Date().toISOString();
  return store.transaction(() => {
    const fresh = store.roles.getRole(id);
    if (!fresh) throw httpError(404, "not_found", "role.not_found");
    const refs = store.roles.getRoleReferences(fresh.id);
    if (refs.templateStages.length > 0 || refs.activeTaskStages.length > 0) {
      throw httpError(409, "role_in_use", "role.in_use");
    }
    store.roles.deleteRole(fresh.id);
    store.audit.insert("role.deleted", { id: fresh.id, name: fresh.name }, actor, { id: fresh.id, name: fresh.name }, now);
    return { ok: true, deleted: { id: fresh.id, name: fresh.name } };
  });
}

export function getRoleReferences(store: FolioStore, id: string): RoleReferencesDto {
  const role = store.roles.getRole(id);
  if (!role) throw httpError(404, "not_found", "role.not_found");
  return store.roles.getRoleReferences(role.id);
}
