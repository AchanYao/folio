import type Database from "better-sqlite3";

export type IncrementalMigrationMode = "transactional" | "outside_transaction";

export interface IncrementalMigration {
  /** Optional explicit identifier; when provided it must match the file stem (YYYYMMDDHHMMSS-<slug>). */
  id?: string;
  /** Execution mode. Defaults to "transactional"; use "outside_transaction" only for FK-off table rebuilds. */
  mode?: IncrementalMigrationMode;
  /**
   * Strictly synchronous, idempotent migration body safe to run on both empty and upgraded databases.
   * Return type `undefined` rejects `async` functions and Promise/thenable returns at compile time.
   */
  up: (db: Database.Database) => undefined;
}

export interface LoadedIncrementalMigration {
  id: string;
  file: string;
  mode: IncrementalMigrationMode;
  up: (db: Database.Database) => void;
}
