import {
  clonePaseoWorkspaceLabelRule,
  DEFAULT_ATTENTION_RULE,
  DEFAULT_SOURCE_RULE,
  isPaseoWorkspaceLabelColor,
  isPaseoWorkspaceLabelPriority,
  isPaseoWorkspaceLabelSettings,
  isPaseoWorkspaceLabelWorkflowState,
  MAX_PASEO_WORKSPACE_LABEL_RULES,
  normalizeWorkspaceLabelName,
  PASEO_WORKSPACE_LABEL_RULE_ID_PATTERN,
  workspaceLabelKey,
  workspaceLabelNameIssue,
  workspaceLabelTriggerKey,
  type PaseoWorkspaceLabelColor,
  type PaseoWorkspaceLabelRule,
  type PaseoWorkspaceLabelSettings,
  type PaseoWorkspaceLabelTrigger,
} from "@shared/paseo-workspace-labels.js";
import { newId } from "./crypto.js";
import { httpError } from "./errors.js";
import type { TaskTypeRow } from "./store/task-types.js";

export const PASEO_WORKSPACE_LABELS_SETTING_KEY = "paseo_workspace_labels_settings";

export type { PaseoWorkspaceLabelColor, PaseoWorkspaceLabelRule, PaseoWorkspaceLabelSettings };

type ReadableSettings = { settings: { getSetting(key: string): string | null } };

type WritableSettings = ReadableSettings & {
  settings: { setSetting(key: string, value: string): void };
  taskTypes: { get(id: string): TaskTypeRow | null };
  transaction<T>(fn: () => T): T;
};

export function defaultPaseoWorkspaceLabelSettings(): PaseoWorkspaceLabelSettings {
  return {
    enabled: true,
    rules: [
      clonePaseoWorkspaceLabelRule(DEFAULT_SOURCE_RULE),
      clonePaseoWorkspaceLabelRule(DEFAULT_ATTENTION_RULE),
    ],
    version: 0,
    updatedAt: null,
  };
}

export function readPaseoWorkspaceLabelSettings(store: ReadableSettings): PaseoWorkspaceLabelSettings {
  const raw = store.settings.getSetting(PASEO_WORKSPACE_LABELS_SETTING_KEY);
  if (!raw) return defaultPaseoWorkspaceLabelSettings();
  try {
    return normalizeStoredSettings(JSON.parse(raw) as unknown);
  } catch {
    return defaultPaseoWorkspaceLabelSettings();
  }
}

export function savePaseoWorkspaceLabelSettings(
  store: WritableSettings,
  body: Record<string, unknown>,
  now: string,
): PaseoWorkspaceLabelSettings {
  const enabled = booleanField(body.enabled, "service.paseo_workspace_labels_enabled_boolean");
  const version = versionOf(body.version);
  const parsedRules = parseRulesInput(body.rules);

  return store.transaction(() => {
    const current = readPaseoWorkspaceLabelSettings(store);
    if (current.version !== version) {
      throw httpError(409, "conflict", "service.paseo_workspace_labels_conflict");
    }

    const existingTaskTypeIds = new Set<string>();
    for (const rule of current.rules) {
      if (rule.trigger.kind === "task_type") existingTaskTypeIds.add(rule.trigger.taskTypeId);
    }

    for (const rule of parsedRules) {
      if (rule.trigger.kind !== "task_type") continue;
      const taskType = store.taskTypes.get(rule.trigger.taskTypeId);
      if (!taskType) {
        throw httpError(400, "bad_task_type", "service.task_type_unknown");
      }
      if (taskType.disabled_at !== null && !existingTaskTypeIds.has(taskType.id)) {
        throw httpError(400, "task_type_disabled", "service.task_type_disabled");
      }
    }

    const next: PaseoWorkspaceLabelSettings = {
      enabled,
      rules: parsedRules,
      version: version + 1,
      updatedAt: now,
    };
    store.settings.setSetting(PASEO_WORKSPACE_LABELS_SETTING_KEY, JSON.stringify(next));
    return next;
  });
}

function parseRulesInput(value: unknown): PaseoWorkspaceLabelRule[] {
  if (!Array.isArray(value)) {
    throw httpError(400, "bad_field", "service.paseo_workspace_labels_rules_list");
  }
  if (value.length > MAX_PASEO_WORKSPACE_LABEL_RULES) {
    throw httpError(400, "bad_field", "service.paseo_workspace_labels_rule_limit");
  }

  const rules: PaseoWorkspaceLabelRule[] = [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const seenTriggers = new Set<string>();
  let sourceCount = 0;
  let attentionCount = 0;

  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw httpError(400, "bad_field", "service.paseo_workspace_labels_rule_invalid");
    }
    const record = item as Record<string, unknown>;
    const ruleEnabled = booleanField(record.enabled, "service.paseo_workspace_labels_rule_enabled_boolean");
    const labelName = labelNameField(record.labelName);
    const labelColor = labelColorField(record.labelColor);
    const trigger = parseTrigger(record.trigger);

    const isBuiltinTrigger = trigger.kind === "source" || trigger.kind === "inbox_attention";
    let id: string;
    let builtin: boolean;
    if (isBuiltinTrigger) {
      const expectedId = trigger.kind === "source" ? "source" : "attention";
      if (record.id !== expectedId || record.builtin === false) {
        throw httpError(400, "bad_field", "service.paseo_workspace_labels_builtins_required");
      }
      if (record.builtin !== undefined && typeof record.builtin !== "boolean") {
        throw httpError(400, "bad_field", "service.paseo_workspace_labels_rule_invalid");
      }
      id = expectedId;
      builtin = true;
      if (trigger.kind === "source") sourceCount += 1;
      else attentionCount += 1;
    } else {
      if (record.builtin === true) {
        throw httpError(400, "bad_field", "service.paseo_workspace_labels_rule_id_invalid");
      }
      if (record.builtin !== undefined && typeof record.builtin !== "boolean") {
        throw httpError(400, "bad_field", "service.paseo_workspace_labels_rule_invalid");
      }
      if (record.id === undefined || record.id === null || record.id === "") {
        id = newId("wlr");
      } else if (
        typeof record.id === "string"
        && PASEO_WORKSPACE_LABEL_RULE_ID_PATTERN.test(record.id)
        && record.id !== "source"
        && record.id !== "attention"
      ) {
        id = record.id;
      } else {
        throw httpError(400, "bad_field", "service.paseo_workspace_labels_rule_id_invalid");
      }
      builtin = false;
    }

    const triggerKey = workspaceLabelTriggerKey(trigger);
    if (seenTriggers.has(triggerKey)) {
      throw httpError(400, "bad_field", "service.paseo_workspace_labels_duplicate_trigger");
    }
    if (seenIds.has(id)) {
      throw httpError(400, "bad_field", "service.paseo_workspace_labels_rule_id_invalid");
    }
    const nameKey = workspaceLabelKey(labelName);
    if (seenNames.has(nameKey)) {
      throw httpError(400, "bad_field", "service.paseo_workspace_labels_name_conflict");
    }

    seenIds.add(id);
    seenNames.add(nameKey);
    seenTriggers.add(triggerKey);
    rules.push({ id, builtin, enabled: ruleEnabled, labelName, labelColor, trigger });
  }

  if (sourceCount !== 1 || attentionCount !== 1) {
    throw httpError(400, "bad_field", "service.paseo_workspace_labels_builtins_required");
  }

  return rules;
}

function parseTrigger(value: unknown): PaseoWorkspaceLabelTrigger {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw httpError(400, "bad_field", "service.paseo_workspace_labels_trigger_invalid");
  }
  const record = value as Record<string, unknown>;
  if (record.kind === "source") return { kind: "source" };
  if (record.kind === "inbox_attention") return { kind: "inbox_attention" };
  if (record.kind === "task_type") {
    if (typeof record.taskTypeId !== "string" || record.taskTypeId.trim().length === 0) {
      throw httpError(400, "bad_field", "service.paseo_workspace_labels_trigger_invalid");
    }
    return { kind: "task_type", taskTypeId: record.taskTypeId.trim() };
  }
  if (record.kind === "priority") {
    if (!isPaseoWorkspaceLabelPriority(record.priority)) {
      throw httpError(400, "bad_field", "service.paseo_workspace_labels_trigger_invalid");
    }
    return { kind: "priority", priority: record.priority };
  }
  if (record.kind === "workflow_state") {
    if (!isPaseoWorkspaceLabelWorkflowState(record.workflowState)) {
      throw httpError(400, "bad_field", "service.paseo_workspace_labels_trigger_invalid");
    }
    return { kind: "workflow_state", workflowState: record.workflowState };
  }
  throw httpError(400, "bad_field", "service.paseo_workspace_labels_trigger_invalid");
}

function booleanField(
  value: unknown,
  key: "service.paseo_workspace_labels_enabled_boolean" | "service.paseo_workspace_labels_rule_enabled_boolean",
): boolean {
  if (typeof value !== "boolean") {
    throw httpError(400, "bad_field", key);
  }
  return value;
}

function labelNameField(value: unknown): string {
  if (typeof value !== "string") {
    throw httpError(400, "bad_field", "service.paseo_workspace_labels_name_type");
  }
  const issue = workspaceLabelNameIssue(value);
  if (issue === "empty") throw httpError(400, "bad_field", "service.paseo_workspace_labels_name_empty");
  if (issue === "control") throw httpError(400, "bad_field", "service.paseo_workspace_labels_name_control");
  if (issue === "long") throw httpError(400, "bad_field", "service.paseo_workspace_labels_name_long");
  return normalizeWorkspaceLabelName(value);
}

function labelColorField(value: unknown): PaseoWorkspaceLabelColor {
  if (!isPaseoWorkspaceLabelColor(value)) {
    throw httpError(400, "bad_field", "service.paseo_workspace_labels_color_invalid");
  }
  return value;
}

function versionOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw httpError(400, "bad_field", "service.version_non_negative");
  }
  return value;
}

function pickNonConflictingAttentionName(sourceLabelName: string, preferred?: unknown): string {
  const sourceKey = workspaceLabelKey(sourceLabelName);
  const candidates: string[] = [];
  if (typeof preferred === "string" && workspaceLabelNameIssue(preferred) === null) {
    candidates.push(normalizeWorkspaceLabelName(preferred));
  }
  candidates.push(DEFAULT_ATTENTION_RULE.labelName, "Needs attention", "Folio attention");
  for (const candidate of candidates) {
    if (workspaceLabelKey(candidate) !== sourceKey) return candidate;
  }
  return "Needs attention";
}

function normalizeStoredSettings(value: unknown): PaseoWorkspaceLabelSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return defaultPaseoWorkspaceLabelSettings();
  const record = value as Record<string, unknown>;

  if (Array.isArray(record.rules)) {
    const normalizedRules: unknown[] = record.rules.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return item;
      const r = item as Record<string, unknown>;
      return typeof r.labelName === "string"
        ? { ...r, labelName: normalizeWorkspaceLabelName(r.labelName) }
        : item;
    });
    const candidate = {
      enabled: record.enabled,
      rules: normalizedRules,
      version: typeof record.version === "number" && Number.isInteger(record.version) && record.version >= 0 ? record.version : 0,
      updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : null,
    };
    if (isPaseoWorkspaceLabelSettings(candidate)) {
      return {
        ...candidate,
        rules: candidate.rules.map(clonePaseoWorkspaceLabelRule),
      };
    }
    return defaultPaseoWorkspaceLabelSettings();
  }

  // Seamless read-side upgrade from legacy 5-field JSON or older trial JSON.
  if (
    typeof record.enabled !== "boolean"
    || (record.sourceLabelEnabled !== undefined && typeof record.sourceLabelEnabled !== "boolean")
    || (record.attentionLabelEnabled !== undefined && typeof record.attentionLabelEnabled !== "boolean")
    || typeof record.sourceLabelName !== "string"
    || !isPaseoWorkspaceLabelColor(record.sourceLabelColor)
  ) {
    return defaultPaseoWorkspaceLabelSettings();
  }
  if (workspaceLabelNameIssue(record.sourceLabelName) !== null) return defaultPaseoWorkspaceLabelSettings();

  const sourceLabelName = normalizeWorkspaceLabelName(record.sourceLabelName);
  const sourceEnabled = record.sourceLabelEnabled !== false;
  const attentionEnabled = typeof record.attentionLabelEnabled === "boolean" ? record.attentionLabelEnabled : true;
  const attentionName = pickNonConflictingAttentionName(sourceLabelName, record.attentionLabelName);
  const attentionColor = isPaseoWorkspaceLabelColor(record.attentionLabelColor)
    ? record.attentionLabelColor
    : DEFAULT_ATTENTION_RULE.labelColor;
  const version = record.version;

  return {
    enabled: record.enabled,
    rules: [
      {
        id: "source",
        builtin: true,
        enabled: sourceEnabled,
        labelName: sourceLabelName,
        labelColor: record.sourceLabelColor,
        trigger: { kind: "source" },
      },
      {
        id: "attention",
        builtin: true,
        enabled: attentionEnabled,
        labelName: attentionName,
        labelColor: attentionColor,
        trigger: { kind: "inbox_attention" },
      },
    ],
    version: typeof version === "number" && Number.isInteger(version) && version >= 0 ? version : 0,
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : null,
  };
}
