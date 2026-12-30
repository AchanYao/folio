import { ensureColumn } from "./helpers.js";
import type { IncrementalMigration } from "./types.js";

export const migration: IncrementalMigration = {
  up(db) {
    ensureColumn(db, "connections", "driver_type", "driver_type TEXT NOT NULL DEFAULT 'paseo'");
    ensureColumn(db, "connections", "driver_config_json", "driver_config_json TEXT NOT NULL DEFAULT '{}'");
    ensureColumn(db, "stage_runs", "driver_type", "driver_type TEXT NOT NULL DEFAULT 'paseo'");
    ensureColumn(db, "stage_runs", "driver_dispatch_json", "driver_dispatch_json TEXT");
  },
};
