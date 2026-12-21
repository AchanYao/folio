import {
  DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS,
  isPaseoWorkspaceLabelColor,
  normalizeWorkspaceLabelName,
  workspaceLabelNameIssue,
  type PaseoWorkspaceLabelColor,
  type PaseoWorkspaceLabelSettings,
} from "@shared/paseo-workspace-labels.js";
import { httpError } from "./errors.js";

export const PASEO_WORKSPACE_LABELS_SETTING_KEY = "paseo_workspace_labels_settings";

export type { PaseoWorkspaceLabelColor, PaseoWorkspaceLabelSettings };

type ReadableSettings = { settings: { getSetting(key: string): string | null } };

type WritableSettings = ReadableSettings & {
  settings: { setSetting(key: string, value: string): void };
  transaction<T>(fn: () => T): T;
};

export function defaultPaseoWorkspaceLabelSettings(): PaseoWorkspaceLabelSettings {
  return { ...DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS };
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
  const enabled = booleanField(body.enabled);
  const sourceLabelName = labelNameField(body.sourceLabelName);
  const sourceLabelColor = labelColorField(body.sourceLabelColor);
  const version = versionOf(body.version);
  return store.transaction(() => {
    const current = readPaseoWorkspaceLabelSettings(store);
    if (current.version !== version) {
      throw httpError(409, "conflict", "service.paseo_workspace_labels_conflict");
    }
    const next: PaseoWorkspaceLabelSettings = {
      enabled,
      sourceLabelName,
      sourceLabelColor,
      version: version + 1,
      updatedAt: now,
    };
    store.settings.setSetting(PASEO_WORKSPACE_LABELS_SETTING_KEY, JSON.stringify(next));
    return next;
  });
}

function booleanField(value: unknown): boolean {
  if (typeof value !== "boolean") {
    throw httpError(400, "bad_field", "service.paseo_workspace_labels_enabled_boolean");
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

function normalizeStoredSettings(value: unknown): PaseoWorkspaceLabelSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return defaultPaseoWorkspaceLabelSettings();
  const record = value as Record<string, unknown>;
  if (
    typeof record.enabled !== "boolean"
    || (record.sourceLabelEnabled !== undefined && typeof record.sourceLabelEnabled !== "boolean")
    || typeof record.sourceLabelName !== "string"
    || !isPaseoWorkspaceLabelColor(record.sourceLabelColor)
  ) {
    return defaultPaseoWorkspaceLabelSettings();
  }
  if (workspaceLabelNameIssue(record.sourceLabelName) !== null) return defaultPaseoWorkspaceLabelSettings();
  const sourceLabelName = normalizeWorkspaceLabelName(record.sourceLabelName);
  const version = record.version;
  return {
    enabled: Boolean(record.enabled && record.sourceLabelEnabled !== false),
    sourceLabelName,
    sourceLabelColor: record.sourceLabelColor,
    version: typeof version === "number" && Number.isInteger(version) && version >= 0 ? version : 0,
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : null,
  };
}
