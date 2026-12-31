const STORAGE_KEY = "folio.composer.defaults.v1";

export type ComposerPreference = {
  provider: string;
  modelId: string | null;
  modeId: string | null;
  thinkingOptionId: string | null;
  profileId: string | null;
};

type StoredPrefs = {
  global?: ComposerPreference;
  byConnection?: Record<string, ComposerPreference>;
};

function sanitizeString(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= max ? trimmed : null;
}

function sanitizePreference(raw: unknown): ComposerPreference | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const provider = sanitizeString(rec.provider, 160);
  if (!provider) return null;
  return {
    provider,
    modelId: sanitizeString(rec.modelId, 160),
    modeId: sanitizeString(rec.modeId, 120),
    thinkingOptionId: sanitizeString(rec.thinkingOptionId, 120),
    profileId: sanitizeString(rec.profileId, 120),
  };
}

function readRawStore(): StoredPrefs {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const rec = parsed as Record<string, unknown>;
    const global = sanitizePreference(rec.global) ?? undefined;
    const byConnection: Record<string, ComposerPreference> = {};
    if (rec.byConnection && typeof rec.byConnection === "object" && !Array.isArray(rec.byConnection)) {
      for (const [key, value] of Object.entries(rec.byConnection as Record<string, unknown>)) {
        const cleanKey = sanitizeString(key, 120);
        const pref = sanitizePreference(value);
        if (cleanKey && pref) byConnection[cleanKey] = pref;
      }
    }
    return { global, byConnection };
  } catch {
    return {};
  }
}

export function loadComposerPreference(connectionId?: string | null): ComposerPreference | null {
  const store = readRawStore();
  if (connectionId && store.byConnection?.[connectionId]) {
    return store.byConnection[connectionId]!;
  }
  return store.global ?? null;
}

export function saveComposerPreference(connectionId: string | null | undefined, pref: ComposerPreference): void {
  const clean = sanitizePreference(pref);
  if (!clean) return;
  try {
    const current = readRawStore();
    const byConnection = { ...(current.byConnection ?? {}) };
    if (connectionId?.trim()) {
      byConnection[connectionId.trim()] = clean;
    }
    const next: StoredPrefs = {
      global: clean,
      byConnection,
    };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* Silent fallback when localStorage is unavailable or full (AC3). */
  }
}
