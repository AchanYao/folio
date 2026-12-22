import type { TaskTypeRefDto } from "./dto/task.js";
import type { TaskTypeBuiltinKey } from "./vocab.js";

export const TASK_TYPE_MAX_COUNT = 50;
export const TASK_TYPE_NAME_MIN = 1;
export const TASK_TYPE_NAME_MAX = 32;
export const TASK_TYPE_NONE_FILTER = "none";

export type TaskTypeBuiltinSeed = {
  id: string;
  builtinKey: TaskTypeBuiltinKey;
  zhName: string;
  enName: string;
  sortOrder: number;
};

export const TASK_TYPE_BUILTIN_SEEDS: readonly TaskTypeBuiltinSeed[] = [
  { id: "tt_feature", builtinKey: "feature", zhName: "需求", enName: "Feature", sortOrder: 10 },
  { id: "tt_bug", builtinKey: "bug", zhName: "缺陷", enName: "Bug", sortOrder: 20 },
  { id: "tt_improvement", builtinKey: "improvement", zhName: "优化", enName: "Improvement", sortOrder: 30 },
  { id: "tt_research", builtinKey: "research", zhName: "调研", enName: "Research", sortOrder: 40 },
  { id: "tt_chore", builtinKey: "chore", zhName: "事务", enName: "Chore", sortOrder: 50 },
] as const;

export const TASK_TYPE_SEED_BY_KEY: Record<TaskTypeBuiltinKey, TaskTypeBuiltinSeed> = {
  feature: TASK_TYPE_BUILTIN_SEEDS[0]!,
  bug: TASK_TYPE_BUILTIN_SEEDS[1]!,
  improvement: TASK_TYPE_BUILTIN_SEEDS[2]!,
  research: TASK_TYPE_BUILTIN_SEEDS[3]!,
  chore: TASK_TYPE_BUILTIN_SEEDS[4]!,
};

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

export type TaskTypeNameIssue = "empty" | "long" | "control";

export function normalizeTaskTypeName(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function taskTypeNameKey(normalized: string): string {
  return normalized.toLowerCase();
}

export function taskTypeNameIssue(value: string): TaskTypeNameIssue | null {
  if (CONTROL_CHAR_PATTERN.test(value)) return "control";
  const normalized = normalizeTaskTypeName(value);
  if (normalized.length < TASK_TYPE_NAME_MIN) return "empty";
  if (normalized.length > TASK_TYPE_NAME_MAX) return "long";
  return null;
}

export function displayTaskTypeName(
  type: Pick<TaskTypeRefDto, "builtinKey" | "name" | "isCustomName">,
  language: "zh-CN" | "en",
): string {
  if (!type.isCustomName && type.builtinKey) {
    const seed = TASK_TYPE_SEED_BY_KEY[type.builtinKey];
    if (seed) return language === "en" ? seed.enName : seed.zhName;
  }
  return type.name;
}
