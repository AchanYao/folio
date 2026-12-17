export type FreeSessionSettings = {
  showOnBoard: boolean;
  version: number;
  updatedAt: string | null;
};

export function isFreeSessionSettings(value: unknown): value is FreeSessionSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.showOnBoard === "boolean"
    && typeof record.version === "number"
    && Number.isInteger(record.version)
    && record.version >= 0;
}
