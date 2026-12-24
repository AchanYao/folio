import type { TaskTypeDto } from "@shared/dto/task";
import { TASK_TYPE_SEED_BY_KEY } from "@shared/task-types";
import { taskPriorityLabel, taskTypeLabel, workflowLabel } from "@/lib/labels";
import { message, translate, type DisplayText, type Language, type MessageKey } from "@/lib/messages";
import {
  clonePaseoWorkspaceLabelRule,
  PASEO_WORKSPACE_LABEL_NAME_MAX,
  isPaseoWorkspaceLabelPriority,
  isPaseoWorkspaceLabelWorkflowState,
  normalizeWorkspaceLabelName,
  workspaceLabelKey,
  workspaceLabelNameIssue,
  workspaceLabelTriggerKey,
  type PaseoWorkspaceLabelColor,
  type PaseoWorkspaceLabelPriority,
  type PaseoWorkspaceLabelRule,
  type PaseoWorkspaceLabelSettings,
  type PaseoWorkspaceLabelTrigger,
  type PaseoWorkspaceLabelWorkflowState,
} from "@/lib/paseo-workspace-labels-settings";

export type AddConditionKind = "task_type" | "priority" | "workflow_state";
export type AddErrorTarget = "value" | "name" | "form" | null;

export type DraftRule = PaseoWorkspaceLabelRule & {
  /** Local key for React rendering; omitted on PATCH when `isNew` is true. */
  isNew?: boolean;
};

export const COLOR_MESSAGE_KEY: Record<PaseoWorkspaceLabelColor, MessageKey> = {
  violet: "paseoLabelColorViolet",
  sky: "paseoLabelColorSky",
  emerald: "paseoLabelColorEmerald",
  orange: "paseoLabelColorOrange",
  pink: "paseoLabelColorPink",
  indigo: "paseoLabelColorIndigo",
  teal: "paseoLabelColorTeal",
  red: "paseoLabelColorRed",
  amber: "paseoLabelColorAmber",
  blue: "paseoLabelColorBlue",
};

const TASK_TYPE_BUILTIN_SUGGESTIONS: Record<string, { labelName: string; labelColor: PaseoWorkspaceLabelColor }> = {
  feature: { labelName: "Feature", labelColor: "blue" },
  bug: { labelName: "Bug", labelColor: "red" },
  improvement: { labelName: "Improvement", labelColor: "emerald" },
  research: { labelName: "Research", labelColor: "violet" },
  chore: { labelName: "Chore", labelColor: "teal" },
};

const PRIORITY_SUGGESTIONS: Record<PaseoWorkspaceLabelPriority, { labelName: string; labelColor: PaseoWorkspaceLabelColor }> = {
  urgent: { labelName: "Urgent", labelColor: "orange" },
  high: { labelName: "High", labelColor: "red" },
  medium: { labelName: "Medium", labelColor: "amber" },
  low: { labelName: "Low", labelColor: "sky" },
};

const WORKFLOW_STATE_SUGGESTIONS: Record<PaseoWorkspaceLabelWorkflowState, { labelName: string; labelColor: PaseoWorkspaceLabelColor }> = {
  running: { labelName: "Running", labelColor: "blue" },
  waiting_timer: { labelName: "Timed wait", labelColor: "violet" },
  waiting_human: { labelName: "Waiting human", labelColor: "amber" },
  awaiting_delivery: { labelName: "Awaiting delivery", labelColor: "orange" },
  blocked: { labelName: "Blocked", labelColor: "red" },
  failed: { labelName: "Failed", labelColor: "red" },
};

export function labelNameErrorKey(value: string): MessageKey | null {
  const issue = workspaceLabelNameIssue(value);
  if (issue === "empty") return "paseoWorkspaceLabelsNameEmpty";
  if (issue === "control") return "paseoWorkspaceLabelsNameControl";
  if (issue === "long") return "paseoWorkspaceLabelsNameTooLong";
  return null;
}

export function suggestForTrigger(
  kind: AddConditionKind,
  value: string,
  taskTypeById: ReadonlyMap<string, TaskTypeDto>,
): { labelName: string; labelColor: PaseoWorkspaceLabelColor } {
  if (kind === "task_type") {
    const taskType = taskTypeById.get(value);
    if (taskType) {
      if (!taskType.isCustomName && taskType.builtinKey) {
        const preset = TASK_TYPE_BUILTIN_SUGGESTIONS[taskType.builtinKey];
        if (preset) return preset;
        const seed = TASK_TYPE_SEED_BY_KEY[taskType.builtinKey];
        if (seed) return { labelName: seed.enName, labelColor: "sky" };
      }
      const normalized = normalizeWorkspaceLabelName(taskType.name).slice(0, PASEO_WORKSPACE_LABEL_NAME_MAX);
      return { labelName: normalized || "Type", labelColor: "amber" };
    }
    return { labelName: "", labelColor: "sky" };
  }
  if (kind === "priority" && isPaseoWorkspaceLabelPriority(value)) {
    return PRIORITY_SUGGESTIONS[value];
  }
  if (kind === "workflow_state" && isPaseoWorkspaceLabelWorkflowState(value)) {
    return WORKFLOW_STATE_SUGGESTIONS[value];
  }
  return { labelName: "", labelColor: "indigo" };
}

export function cloneDraftRules(rules: readonly PaseoWorkspaceLabelRule[]): DraftRule[] {
  return rules.map((rule) => clonePaseoWorkspaceLabelRule(rule));
}

export function areSettingsEqual(
  persisted: PaseoWorkspaceLabelSettings | null,
  enabled: boolean,
  rules: readonly DraftRule[],
): boolean {
  if (!persisted) return true;
  if (persisted.enabled !== enabled) return false;
  if (persisted.rules.length !== rules.length) return false;
  for (let index = 0; index < rules.length; index += 1) {
    const left = persisted.rules[index]!;
    const right = rules[index]!;
    if (
      right.isNew
      || left.id !== right.id
      || left.enabled !== right.enabled
      || left.labelName !== right.labelName
      || left.labelColor !== right.labelColor
      || workspaceLabelTriggerKey(left.trigger) !== workspaceLabelTriggerKey(right.trigger)
    ) {
      return false;
    }
  }
  return true;
}

export function triggerTitleText(
  trigger: PaseoWorkspaceLabelTrigger,
  lang: Language,
  taskTypeById: ReadonlyMap<string, TaskTypeDto>,
): string {
  switch (trigger.kind) {
    case "source":
      return translate(lang, "paseoWorkspaceLabelsTriggerSource");
    case "inbox_attention":
      return translate(lang, "paseoWorkspaceLabelsTriggerAttention");
    case "task_type": {
      const taskType = taskTypeById.get(trigger.taskTypeId);
      return taskType
        ? translate(lang, "paseoWorkspaceLabelsTriggerTaskType", taskTypeLabel(taskType, lang))
        : translate(lang, "paseoWorkspaceLabelsTriggerTaskTypeUnknown", trigger.taskTypeId);
    }
    case "priority":
      return translate(lang, "paseoWorkspaceLabelsTriggerPriority", taskPriorityLabel(trigger.priority, lang));
    case "workflow_state":
      return translate(lang, "paseoWorkspaceLabelsTriggerWorkflowState", workflowLabel(trigger.workflowState, lang));
  }
}

export function bilingualRuleMessage(
  key: MessageKey,
  trigger: PaseoWorkspaceLabelTrigger,
  taskTypeById: ReadonlyMap<string, TaskTypeDto>,
): DisplayText {
  return {
    "zh-CN": translate("zh-CN", key, triggerTitleText(trigger, "zh-CN", taskTypeById)),
    en: translate("en", key, triggerTitleText(trigger, "en", taskTypeById)),
  };
}

export function sanitizeDraftOnDisable(
  draft: readonly DraftRule[],
  persisted: PaseoWorkspaceLabelSettings,
): DraftRule[] {
  const persistedById = new Map(persisted.rules.map((item) => [item.id, item]));
  const next = draft.map((rule) => {
    if (labelNameErrorKey(rule.labelName) === null) return rule;
    const fallback = persistedById.get(rule.id);
    return fallback ? { ...rule, labelName: fallback.labelName } : rule;
  });
  const seen = new Set<string>();
  return next.map((rule) => {
    const key = workspaceLabelKey(rule.labelName);
    if (!seen.has(key)) {
      seen.add(key);
      return rule;
    }
    const fallback = persistedById.get(rule.id);
    if (fallback && !seen.has(workspaceLabelKey(fallback.labelName))) {
      seen.add(workspaceLabelKey(fallback.labelName));
      return { ...rule, labelName: fallback.labelName };
    }
    return rule;
  });
}

export function validateDraftRules(
  draft: readonly DraftRule[],
  taskTypeById: ReadonlyMap<string, TaskTypeDto>,
): Record<string, DisplayText> {
  const errors: Record<string, DisplayText> = {};
  const firstByKey = new Map<string, DraftRule>();
  for (const rule of draft) {
    const nameIssue = labelNameErrorKey(rule.labelName);
    if (nameIssue) {
      errors[rule.id] = message(nameIssue);
      continue;
    }
    const key = workspaceLabelKey(rule.labelName);
    const existing = firstByKey.get(key);
    if (existing) {
      errors[rule.id] = bilingualRuleMessage("paseoWorkspaceLabelsNameDuplicate", existing.trigger, taskTypeById);
    } else {
      firstByKey.set(key, rule);
    }
  }
  return errors;
}
