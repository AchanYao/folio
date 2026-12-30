import { ensureColumn } from "./helpers.js";
import type { IncrementalMigration } from "./types.js";

/** Adds explicit prompt delivery channels; legacy rows stay NULL (unknown, never native). */
export const migration: IncrementalMigration = {
  up(db) {
    ensureColumn(db, "stage_runs", "pending_stage_prompt_delivery", "pending_stage_prompt_delivery TEXT");
    ensureColumn(db, "stage_prompt_confirmations", "stage_prompt_delivery", "stage_prompt_delivery TEXT");
  },
};
