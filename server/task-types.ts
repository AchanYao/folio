import {
  TASK_TYPE_MAX_COUNT,
  TASK_TYPE_NONE_FILTER,
  TASK_TYPE_SEED_BY_KEY,
  normalizeTaskTypeName,
  taskTypeNameIssue,
  taskTypeNameKey,
} from "@shared/task-types.js";
import { newId } from "./crypto.js";
import { httpError } from "./errors.js";
import type { FolioStore } from "./store/index.js";
import type { TaskTypeRow } from "./store/task-types.js";

export function parseTaskTypeName(value: unknown): string {
  if (typeof value !== "string") throw httpError(400, "bad_field", "service.task_type_name_type");
  const issue = taskTypeNameIssue(value);
  if (issue === "control") throw httpError(400, "bad_field", "service.task_type_name_control");
  if (issue === "empty") throw httpError(400, "bad_field", "service.task_type_name_empty");
  if (issue === "long") throw httpError(400, "bad_field", "service.task_type_name_long");
  return normalizeTaskTypeName(value);
}

function assertNameAvailable(store: FolioStore, normalizedName: string, excludeId?: string): void {
  const key = taskTypeNameKey(normalizedName);
  const existing = store.taskTypes.getByNameKey(key);
  if (existing && existing.id !== excludeId) {
    throw httpError(409, "duplicate_task_type", "service.task_type_duplicate");
  }
  for (const row of store.taskTypes.listAllRaw()) {
    if (row.id === excludeId || row.is_custom_name !== 0 || !row.builtin_key) continue;
    const seed = TASK_TYPE_SEED_BY_KEY[row.builtin_key];
    if (!seed) continue;
    if (taskTypeNameKey(seed.zhName) === key || taskTypeNameKey(seed.enName) === key) {
      throw httpError(409, "duplicate_task_type", "service.task_type_duplicate");
    }
  }
}

export function createTaskType(store: FolioStore, body: Record<string, unknown>): TaskTypeRow {
  const name = parseTaskTypeName(body.name);
  const nameKey = taskTypeNameKey(name);
  const now = new Date().toISOString();
  return store.transaction(() => {
    assertNameAvailable(store, name);
    if (store.taskTypes.count() >= TASK_TYPE_MAX_COUNT) {
      throw httpError(400, "task_type_limit", "service.task_type_limit");
    }
    const id = newId("tt");
    const sortOrder = store.taskTypes.maxSortOrder() + 10;
    store.taskTypes.insert({
      id,
      builtin_key: null,
      name,
      name_key: nameKey,
      is_custom_name: 1,
      sort_order: sortOrder,
      disabled_at: null,
      created_at: now,
      updated_at: now,
    });
    return store.taskTypes.get(id)!;
  });
}

export function updateTaskType(store: FolioStore, id: string, body: Record<string, unknown>): TaskTypeRow {
  const hasName = body.name !== undefined;
  const hasEnabled = body.enabled !== undefined;
  if (!hasName && !hasEnabled) {
    throw httpError(400, "bad_field", "service.task_type_patch_empty");
  }
  if (hasEnabled && typeof body.enabled !== "boolean") {
    throw httpError(400, "bad_field", "service.task_type_enabled_boolean");
  }
  const nextName = hasName ? parseTaskTypeName(body.name) : undefined;
  const now = new Date().toISOString();
  return store.transaction(() => {
    const current = store.taskTypes.get(id);
    if (!current) throw httpError(404, "not_found", "service.task_type_not_found");
    const patch: {
      name?: string;
      name_key?: string;
      is_custom_name?: number;
      disabled_at?: string | null;
      updated_at: string;
    } = { updated_at: now };
    if (nextName !== undefined) {
      assertNameAvailable(store, nextName, current.id);
      patch.name = nextName;
      patch.name_key = taskTypeNameKey(nextName);
      if (current.builtin_key && nextName !== current.name) {
        patch.is_custom_name = 1;
      } else if (!current.builtin_key) {
        patch.is_custom_name = 1;
      }
    }
    if (hasEnabled) {
      if (body.enabled === true) {
        patch.disabled_at = null;
      } else {
        patch.disabled_at = current.disabled_at ?? now;
      }
    }
    store.taskTypes.update(current.id, patch);
    return store.taskTypes.get(current.id)!;
  });
}

export function taskTypeForCreate(store: FolioStore, value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw httpError(400, "bad_task_type", "service.task_type_unknown");
  const trimmed = value.trim();
  if (!trimmed) return null;
  const row = store.taskTypes.get(trimmed);
  if (!row) throw httpError(400, "bad_task_type", "service.task_type_unknown");
  if (row.disabled_at !== null) throw httpError(400, "task_type_disabled", "service.task_type_disabled");
  return row.id;
}

export function taskTypeForPatch(
  store: FolioStore,
  currentTaskTypeId: string | null,
  value: unknown,
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string") throw httpError(400, "bad_task_type", "service.task_type_unknown");
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed === currentTaskTypeId) return currentTaskTypeId;
  const row = store.taskTypes.get(trimmed);
  if (!row) throw httpError(400, "bad_task_type", "service.task_type_unknown");
  if (row.disabled_at !== null) throw httpError(400, "task_type_disabled", "service.task_type_disabled");
  return row.id;
}

export function parseTaskTypeFilter(store: FolioStore, value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed === TASK_TYPE_NONE_FILTER) return TASK_TYPE_NONE_FILTER;
  if (!store.taskTypes.get(trimmed)) throw httpError(400, "bad_task_type", "service.task_type_unknown");
  return trimmed;
}
