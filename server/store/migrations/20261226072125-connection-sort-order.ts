import type Database from "better-sqlite3";
import { ensureColumn } from "./helpers.js";
import type { IncrementalMigration } from "./types.js";

/**
 * Adds connections.sort_order so host list display order and unlocked
 * auto-detect dispatch priority share a single persisted ordering.
 * Existing rows are backfilled once by (created_at ASC, id ASC) so restarts
 * never overwrite user-defined order.
 */
export const migration: IncrementalMigration = {
  id: "20261226072125-connection-sort-order",
  up(db: Database.Database) {
    const columns = db.prepare("PRAGMA table_info(connections)").all() as Array<{ name: string }>;
    const hadSortOrder = columns.some((column) => column.name === "sort_order");
    ensureColumn(db, "connections", "sort_order", "sort_order INTEGER NOT NULL DEFAULT 0");
    if (!hadSortOrder) {
      const rows = db.prepare("SELECT id FROM connections ORDER BY created_at ASC, id ASC").all() as Array<{ id: string }>;
      const update = db.prepare("UPDATE connections SET sort_order = ? WHERE id = ?");
      rows.forEach((row, index) => {
        update.run(index, row.id);
      });
    }
  },
};
