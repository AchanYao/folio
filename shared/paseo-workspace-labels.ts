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

/**
 * Ledger slot identifier. New writes use `"source"` exclusively; `"attention"` is
 * retained only to read and retire legacy rows from earlier trial databases.
 */
export type PaseoWorkspaceLabelSlot = "source" | "attention";

export type PaseoWorkspaceLabelSettings = {
  enabled: boolean;
  sourceLabelName: string;
  sourceLabelColor: PaseoWorkspaceLabelColor;
  version: number;
  updatedAt: string | null;
};

export const PASEO_WORKSPACE_LABEL_NAME_MAX = 40;

export const DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS: PaseoWorkspaceLabelSettings = {
  enabled: true,
  sourceLabelName: "Folio",
  sourceLabelColor: "indigo",
  version: 0,
  updatedAt: null,
};

const COLOR_SET: ReadonlySet<string> = new Set(PASEO_WORKSPACE_LABEL_COLORS);

export function isPaseoWorkspaceLabelColor(value: unknown): value is PaseoWorkspaceLabelColor {
  return typeof value === "string" && COLOR_SET.has(value);
}

export function normalizeWorkspaceLabelName(name: string): string {
  return name.replace(/\s+/g, " ").trim();
}

export function workspaceLabelKey(name: string): string {
  return normalizeWorkspaceLabelName(name).toLowerCase();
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

export function isPaseoWorkspaceLabelSettings(value: unknown): value is PaseoWorkspaceLabelSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (
    typeof record.enabled !== "boolean"
    || typeof record.sourceLabelName !== "string"
    || !isPaseoWorkspaceLabelColor(record.sourceLabelColor)
    || typeof record.version !== "number"
    || !Number.isInteger(record.version)
    || record.version < 0
    || (record.updatedAt !== null && typeof record.updatedAt !== "string")
  ) {
    return false;
  }
  return workspaceLabelNameIssue(record.sourceLabelName) === null;
}
