import type Database from "better-sqlite3";

export const SCHEDULING_SETTING_KEY = "scheduling.config.v1";
export const RESOURCE_MIGRATION_SETTING_KEY = "resource.migration.v1";
export const RETIRED_POOL_IDS_SETTING_KEY = "resource.retired_pool_ids.v1";

export class SettingsStore {
  constructor(private readonly db: Database.Database) {}

  getSetting(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }
}