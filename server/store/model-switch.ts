import type Database from "better-sqlite3";
import { MODEL_SWITCH_EVENT_LIMIT } from "@shared/model-switch.js";
import type { ModelSwitchOutcome } from "@shared/vocab.js";
import { newId } from "../crypto.js";

export type ModelSwitchCooldownRow = {
  provider: string;
  failed_at: string;
  expires_at: string;
  rule_id: string | null;
  reason: string;
};

export type ModelSwitchEventRow = {
  id: string;
  created_at: string;
  outcome: string;
  task_id: string | null;
  stage_name: string | null;
  from_provider: string | null;
  to_provider: string | null;
  source: string | null;
  mode: string | null;
  rule_id: string | null;
  rule_name: string | null;
  reason_code: string | null;
  error_excerpt: string | null;
};

export type ModelSwitchEventInput = {
  outcome: ModelSwitchOutcome;
  taskId: string | null;
  stageName: string;
  fromProvider: string;
  toProvider: string | null;
  source: string | null;
  mode: string | null;
  ruleId: string | null;
  ruleName: string | null;
  reasonCode: string;
  errorExcerpt: string;
};

export class ModelSwitchStore {
  constructor(private readonly db: Database.Database) {}

  listCooldowns(now: string): ModelSwitchCooldownRow[] {
    return this.db.prepare(
      "SELECT provider, failed_at, expires_at, rule_id, reason FROM model_switch_cooldowns WHERE expires_at > ? ORDER BY expires_at ASC",
    ).all(now) as ModelSwitchCooldownRow[];
  }

  upsertCooldown(row: { provider: string; failedAt: string; expiresAt: string; ruleId: string | null; reason: string }): void {
    if (!row.provider) return;
    this.db.prepare(
      `INSERT INTO model_switch_cooldowns(provider, failed_at, expires_at, rule_id, reason)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(provider) DO UPDATE SET failed_at = excluded.failed_at, expires_at = excluded.expires_at, rule_id = excluded.rule_id, reason = excluded.reason`,
    ).run(row.provider, row.failedAt, row.expiresAt, row.ruleId, row.reason);
  }

  clearCooldowns(provider: string | null): number {
    return provider
      ? this.db.prepare("DELETE FROM model_switch_cooldowns WHERE provider = ?").run(provider).changes
      : this.db.prepare("DELETE FROM model_switch_cooldowns").run().changes;
  }

  listEvents(filter: { outcome: string; taskId: string; limit: number }): ModelSwitchEventRow[] {
    return this.db.prepare(
      `SELECT id, created_at, outcome, task_id, stage_name, from_provider, to_provider, source, mode, rule_id, rule_name, reason_code, error_excerpt
       FROM model_switch_events
       WHERE (? = '' OR outcome = ?) AND (? = '' OR task_id = ?)
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
    ).all(filter.outcome, filter.outcome, filter.taskId, filter.taskId, filter.limit) as ModelSwitchEventRow[];
  }

  insertEvent(event: ModelSwitchEventInput, createdAt: string): string {
    const id = newId("mse");
    this.db.prepare(
      `INSERT INTO model_switch_events(
        id, created_at, outcome, task_id, stage_name, from_provider, to_provider, source, mode, rule_id, rule_name, reason_code, error_excerpt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      createdAt,
      event.outcome,
      event.taskId,
      event.stageName,
      event.fromProvider,
      event.toProvider,
      event.source,
      event.mode,
      event.ruleId,
      event.ruleName,
      event.reasonCode,
      event.errorExcerpt,
    );
    this.db.prepare(
      `DELETE FROM model_switch_events WHERE id NOT IN (
        SELECT id FROM model_switch_events ORDER BY created_at DESC, id DESC LIMIT ?
      )`,
    ).run(MODEL_SWITCH_EVENT_LIMIT);
    return id;
  }
}