export const PASEO_WORKSPACE_LABEL_COLORS = [
  "violet",
  "sky",
  "emerald",
  "orange",
  "pink",
  "indigo",
  "teal",
  "red",
  "amber",
  "blue",
] as const;

export type PaseoWorkspaceLabelColor = (typeof PASEO_WORKSPACE_LABEL_COLORS)[number];

/** Ledger slot identifier: `"source"`, `"attention"`, or any custom rule ID (`wlr_*`). */
export type PaseoWorkspaceLabelSlot = string;

export const PASEO_WORKSPACE_LABEL_PRIORITY_VALUES = ["urgent", "high", "medium", "low"] as const;
export type PaseoWorkspaceLabelPriority = (typeof PASEO_WORKSPACE_LABEL_PRIORITY_VALUES)[number];

export const PASEO_WORKSPACE_LABEL_WORKFLOW_STATES = [
  "running",
  "waiting_timer",
  "waiting_human",
  "awaiting_delivery",
  "blocked",
  "failed",
] as const;
export type PaseoWorkspaceLabelWorkflowState = (typeof PASEO_WORKSPACE_LABEL_WORKFLOW_STATES)[number];

export type PaseoWorkspaceLabelTrigger =
  | { kind: "source" }
  | { kind: "inbox_attention" }
  | { kind: "task_type"; taskTypeId: string }
  | { kind: "priority"; priority: PaseoWorkspaceLabelPriority }
  | { kind: "workflow_state"; workflowState: PaseoWorkspaceLabelWorkflowState };

export type PaseoWorkspaceLabelRule = {
  id: string;
  builtin: boolean;
  enabled: boolean;
  labelName: string;
  labelColor: PaseoWorkspaceLabelColor;
  trigger: PaseoWorkspaceLabelTrigger;
};

export type PaseoWorkspaceLabelSettings = {
  enabled: boolean;
  rules: PaseoWorkspaceLabelRule[];
  version: number;
  updatedAt: string | null;
};

export const PASEO_WORKSPACE_LABEL_NAME_MAX = 40;
export const MAX_PASEO_WORKSPACE_LABEL_RULES = 20;
export const PASEO_WORKSPACE_LABEL_RULE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export const DEFAULT_SOURCE_RULE: PaseoWorkspaceLabelRule = {
  id: "source",
  builtin: true,
  enabled: true,
  labelName: "Folio",
  labelColor: "indigo",
  trigger: { kind: "source" },
};

export const DEFAULT_ATTENTION_RULE: PaseoWorkspaceLabelRule = {
  id: "attention",
  builtin: true,
  enabled: true,
  labelName: "Needs you",
  labelColor: "pink",
  trigger: { kind: "inbox_attention" },
};

export const DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS: PaseoWorkspaceLabelSettings = {
  enabled: true,
  rules: [DEFAULT_SOURCE_RULE, DEFAULT_ATTENTION_RULE],
  version: 0,
  updatedAt: null,
};

const COLOR_SET: ReadonlySet<string> = new Set(PASEO_WORKSPACE_LABEL_COLORS);
const PRIORITY_SET: ReadonlySet<string> = new Set(PASEO_WORKSPACE_LABEL_PRIORITY_VALUES);
const WORKFLOW_STATE_SET: ReadonlySet<string> = new Set(PASEO_WORKSPACE_LABEL_WORKFLOW_STATES);

export function isPaseoWorkspaceLabelColor(value: unknown): value is PaseoWorkspaceLabelColor {
  return typeof value === "string" && COLOR_SET.has(value);
}

export function isPaseoWorkspaceLabelPriority(value: unknown): value is PaseoWorkspaceLabelPriority {
  return typeof value === "string" && PRIORITY_SET.has(value);
}

export function isPaseoWorkspaceLabelWorkflowState(value: unknown): value is PaseoWorkspaceLabelWorkflowState {
  return typeof value === "string" && WORKFLOW_STATE_SET.has(value);
}

export function normalizeWorkspaceLabelName(name: string): string {
  return name.replace(/\s+/g, " ").trim();
}

export function workspaceLabelKey(name: string): string {
  return normalizeWorkspaceLabelName(name).toLowerCase();
}

export function workspaceLabelTriggerKey(trigger: PaseoWorkspaceLabelTrigger): string {
  switch (trigger.kind) {
    case "source":
      return "source";
    case "inbox_attention":
      return "inbox_attention";
    case "task_type":
      return `task_type:${trigger.taskTypeId}`;
    case "priority":
      return `priority:${trigger.priority}`;
    case "workflow_state":
      return `workflow_state:${trigger.workflowState}`;
  }
}

export function hasWorkspaceLabelControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

export type WorkspaceLabelNameIssue = "empty" | "long" | "control";

export function workspaceLabelNameIssue(value: string): WorkspaceLabelNameIssue | null {
  const normalized = normalizeWorkspaceLabelName(value);
  if (!normalized) return "empty";
  if (hasWorkspaceLabelControlChar(value)) return "control";
  if (normalized.length > PASEO_WORKSPACE_LABEL_NAME_MAX) return "long";
  return null;
}

export function isPaseoWorkspaceLabelTrigger(value: unknown): value is PaseoWorkspaceLabelTrigger {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.kind === "source" || record.kind === "inbox_attention") return true;
  if (record.kind === "task_type") {
    return typeof record.taskTypeId === "string" && record.taskTypeId.trim().length > 0;
  }
  if (record.kind === "priority") {
    return isPaseoWorkspaceLabelPriority(record.priority);
  }
  if (record.kind === "workflow_state") {
    return isPaseoWorkspaceLabelWorkflowState(record.workflowState);
  }
  return false;
}

export function isPaseoWorkspaceLabelRule(value: unknown): value is PaseoWorkspaceLabelRule {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== "string"
    || !PASEO_WORKSPACE_LABEL_RULE_ID_PATTERN.test(record.id)
    || typeof record.builtin !== "boolean"
    || typeof record.enabled !== "boolean"
    || typeof record.labelName !== "string"
    || workspaceLabelNameIssue(record.labelName) !== null
    || !isPaseoWorkspaceLabelColor(record.labelColor)
    || !isPaseoWorkspaceLabelTrigger(record.trigger)
  ) {
    return false;
  }
  if (record.trigger.kind === "source") {
    return record.id === "source" && record.builtin === true;
  }
  if (record.trigger.kind === "inbox_attention") {
    return record.id === "attention" && record.builtin === true;
  }
  return record.builtin === false && record.id !== "source" && record.id !== "attention";
}

export function clonePaseoWorkspaceLabelRule(rule: PaseoWorkspaceLabelRule): PaseoWorkspaceLabelRule {
  return {
    ...rule,
    trigger: { ...rule.trigger },
  };
}

export function isPaseoWorkspaceLabelSettings(value: unknown): value is PaseoWorkspaceLabelSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (
    typeof record.enabled !== "boolean"
    || !Array.isArray(record.rules)
    || record.rules.length < 2
    || record.rules.length > MAX_PASEO_WORKSPACE_LABEL_RULES
    || typeof record.version !== "number"
    || !Number.isInteger(record.version)
    || record.version < 0
    || (record.updatedAt !== null && typeof record.updatedAt !== "string")
  ) {
    return false;
  }
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const seenTriggers = new Set<string>();
  let hasSource = false;
  let hasAttention = false;
  for (const item of record.rules) {
    if (!isPaseoWorkspaceLabelRule(item)) return false;
    const nameKey = workspaceLabelKey(item.labelName);
    const triggerKey = workspaceLabelTriggerKey(item.trigger);
    if (seenIds.has(item.id) || seenNames.has(nameKey) || seenTriggers.has(triggerKey)) {
      return false;
    }
    seenIds.add(item.id);
    seenNames.add(nameKey);
    seenTriggers.add(triggerKey);
    if (item.id === "source") hasSource = true;
    if (item.id === "attention") hasAttention = true;
  }
  return hasSource && hasAttention;
}
