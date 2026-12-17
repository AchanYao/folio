import { httpError } from "./errors.js";

export const FREE_SESSION_SETTING_KEY = "free_session_settings";

export type FreeSessionSettings = {
  showOnBoard: boolean;
  version: number;
  updatedAt: string | null;
};

type ReadableSettings = { settings: { getSetting(key: string): string | null } };

type WritableSettings = ReadableSettings & {
  settings: { setSetting(key: string, value: string): void };
  transaction<T>(fn: () => T): T;
};

function defaultFreeSessionSettings(): FreeSessionSettings {
  return { showOnBoard: false, version: 0, updatedAt: null };
}

export function readFreeSessionSettings(store: ReadableSettings): FreeSessionSettings {
  const raw = store.settings.getSetting(FREE_SESSION_SETTING_KEY);
  if (!raw) return defaultFreeSessionSettings();
  try {
    return normalizeFreeSessionSettings(JSON.parse(raw) as unknown);
  } catch {
    return defaultFreeSessionSettings();
  }
}

export function saveFreeSessionSettings(store: WritableSettings, body: Record<string, unknown>, now: string): FreeSessionSettings {
  if (typeof body.showOnBoard !== "boolean") {
    throw httpError(400, "bad_field", "service.free_session_show_on_board_invalid");
  }
  const showOnBoard = body.showOnBoard;
  const version = versionOf(body.version);
  return store.transaction(() => {
    const current = readFreeSessionSettings(store);
    if (current.version !== version) {
      throw httpError(409, "conflict", "service.free_session_conflict");
    }
    const next: FreeSessionSettings = { showOnBoard, version: version + 1, updatedAt: now };
    store.settings.setSetting(FREE_SESSION_SETTING_KEY, JSON.stringify(next));
    return next;
  });
}

function versionOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw httpError(400, "bad_field", "service.version_non_negative");
  }
  return value;
}

function normalizeFreeSessionSettings(value: unknown): FreeSessionSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return defaultFreeSessionSettings();
  const record = value as Record<string, unknown>;
  if (typeof record.showOnBoard !== "boolean") return defaultFreeSessionSettings();
  const version = record.version;
  return {
    showOnBoard: record.showOnBoard,
    version: typeof version === "number" && Number.isInteger(version) && version >= 0 ? version : 0,
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : null,
  };
}
