import type Database from "better-sqlite3";
import { TOKEN_PERMISSIONS } from "@shared/token-permissions.js";
import { ensureColumn } from "./helpers.js";
import type { IncrementalMigration } from "./types.js";

/**
 * Adds fine-grained client token permissions and optional expiry columns to
 * agent_tokens and backfills legacy pre-fine-grained rows without ever reviving
 * revoked tokens.
 */
export const migration: IncrementalMigration = {
  id: "20261224083000-fine-grained-client-tokens",
  up(db: Database.Database) {
    const columns = db.pragma("table_info(agent_tokens)") as Array<{ name: string }>;
    const hadPermissionsColumn = columns.some(({ name }) => name === "permissions_json");
    ensureColumn(db, "agent_tokens", "permissions_json", "permissions_json TEXT");
    ensureColumn(db, "agent_tokens", "expires_at", "expires_at TEXT DEFAULT NULL");
    if (!hadPermissionsColumn) {
      const fullPermissions = JSON.stringify(TOKEN_PERMISSIONS);
      db.prepare(
        `UPDATE agent_tokens
         SET permissions_json = ?, scope = 'admin', can_approve_human_stages = 1
         WHERE permissions_json IS NULL`,
      ).run(fullPermissions);
    }
  },
};
