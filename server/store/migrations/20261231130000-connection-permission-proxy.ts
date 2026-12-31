import { ensureColumn } from "./helpers.js";
import type { IncrementalMigration } from "./types.js";

export const migration: IncrementalMigration = {
  up(db) {
    ensureColumn(
      db,
      "connections",
      "allow_human_permission_proxy",
      "allow_human_permission_proxy INTEGER NOT NULL DEFAULT 0 CHECK(allow_human_permission_proxy IN (0, 1))",
    );
  },
};
