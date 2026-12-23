import type Database from "better-sqlite3";
import type { ModelSwitchOutcome, StageKind, StageRunStatus } from "@shared/vocab.js";

const SQL_IN_CHUNK = 400;

export type InsightsProjectCountsRow = {
  project_id: string;
  created_count: number;
  completed_count: number;
  closed_count: number;
  current_active_count: number;
};

export type InsightsCompletedTaskRow = {
  id: string;
  project_id: string;
  created_at: string;
  completed_at: string;
};

export type InsightsTaskRunRow = {
  task_id: string;
  kind: StageKind;
  status: StageRunStatus;
  started_at: string;
  finished_at: string | null;
};

export type InsightsRejectedRunRow = {
  project_id: string;
  task_id: string;
  stage_name: string | null;
  stage_position: number;
};

export type InsightsWindowRunRow = {
  id: string;
  task_id: string;
  project_id: string;
  kind: StageKind;
  usage_json: string | null;
  fallback_history_json: string | null;
};

export type InsightsModelSwitchEventRow = {
  project_id: string;
  outcome: ModelSwitchOutcome;
  reason_code: string;
  from_provider: string;
};

export type InsightsModelSwitchRetentionRow = {
  total: number;
  oldest_created_at: string | null;
};

export type InsightsQuerySnapshot = {
  projectCounts: InsightsProjectCountsRow[];
  completedTasks: InsightsCompletedTaskRow[];
  completedTaskRuns: InsightsTaskRunRow[];
  rejectedRuns: InsightsRejectedRunRow[];
  windowRuns: InsightsWindowRunRow[];
  modelSwitchEvents: InsightsModelSwitchEventRow[];
  modelSwitchRetention: InsightsModelSwitchRetentionRow;
};

export class InsightsStore {
  constructor(private readonly db: Database.Database) {}

  readSnapshot(projectIds: readonly string[], from: string, to: string): InsightsQuerySnapshot {
    const modelSwitchRetention = (this.db
      .prepare("SELECT COUNT(*) AS total, MIN(created_at) AS oldest_created_at FROM model_switch_events")
      .get() as InsightsModelSwitchRetentionRow | undefined) ?? { total: 0, oldest_created_at: null };

    if (projectIds.length === 0) {
      return {
        projectCounts: [],
        completedTasks: [],
        completedTaskRuns: [],
        rejectedRuns: [],
        windowRuns: [],
        modelSwitchEvents: [],
        modelSwitchRetention,
      };
    }

    const projectCounts: InsightsProjectCountsRow[] = [];
    const completedTasks: InsightsCompletedTaskRow[] = [];
    const rejectedRuns: InsightsRejectedRunRow[] = [];
    const windowRuns: InsightsWindowRunRow[] = [];
    const modelSwitchEvents: InsightsModelSwitchEventRow[] = [];

    for (const chunk of chunksOf(projectIds, SQL_IN_CHUNK)) {
      const placeholders = chunk.map(() => "?").join(", ");
      projectCounts.push(
        ...(this.db
          .prepare(
            `SELECT
               project_id,
               SUM(CASE WHEN created_at >= ? AND created_at <= ? THEN 1 ELSE 0 END) AS created_count,
               SUM(CASE WHEN status = 'done' AND completed_at IS NOT NULL AND completed_at >= ? AND completed_at <= ? THEN 1 ELSE 0 END) AS completed_count,
               SUM(CASE WHEN status = 'closed' AND closed_at IS NOT NULL AND closed_at >= ? AND closed_at <= ? THEN 1 ELSE 0 END) AS closed_count,
               SUM(CASE WHEN status IN ('backlog', 'in_progress', 'blocked', 'awaiting_review') THEN 1 ELSE 0 END) AS current_active_count
             FROM tasks
             WHERE project_id IN (${placeholders})
             GROUP BY project_id`,
          )
          .all(from, to, from, to, from, to, ...chunk) as InsightsProjectCountsRow[]),
      );

      completedTasks.push(
        ...(this.db
          .prepare(
            `SELECT id, project_id, created_at, completed_at
             FROM tasks
             WHERE project_id IN (${placeholders})
               AND status = 'done'
               AND completed_at IS NOT NULL
               AND completed_at >= ? AND completed_at <= ?`,
          )
          .all(...chunk, from, to) as InsightsCompletedTaskRow[]),
      );

      rejectedRuns.push(
        ...(this.db
          .prepare(
            `SELECT
               t.project_id AS project_id,
               sr.task_id AS task_id,
               ts.name AS stage_name,
               ts.position AS stage_position
             FROM stage_runs sr
             INNER JOIN tasks t ON t.id = sr.task_id
             INNER JOIN task_stages ts ON ts.id = sr.task_stage_id
             WHERE sr.status = 'rejected'
               AND sr.finished_at >= ? AND sr.finished_at <= ?
               AND t.project_id IN (${placeholders})
             UNION ALL
             SELECT
               t.project_id AS project_id,
               sr.task_id AS task_id,
               ts.name AS stage_name,
               ts.position AS stage_position
             FROM stage_runs sr
             INNER JOIN tasks t ON t.id = sr.task_id
             INNER JOIN task_stages ts ON ts.id = sr.task_stage_id
             WHERE sr.status = 'rejected'
               AND sr.finished_at IS NULL
               AND sr.updated_at >= ? AND sr.updated_at <= ?
               AND t.project_id IN (${placeholders})`,
          )
          .all(from, to, ...chunk, from, to, ...chunk) as InsightsRejectedRunRow[]),
      );

      windowRuns.push(
        ...(this.db
          .prepare(
            `SELECT
               sr.id AS id,
               sr.task_id AS task_id,
               t.project_id AS project_id,
               sr.kind AS kind,
               sr.usage_json AS usage_json,
               sr.fallback_history_json AS fallback_history_json
             FROM stage_runs sr
             INNER JOIN tasks t ON t.id = sr.task_id
             WHERE sr.started_at >= ? AND sr.started_at <= ?
               AND t.project_id IN (${placeholders})
             ORDER BY sr.started_at ASC, sr.id ASC`,
          )
          .all(from, to, ...chunk) as InsightsWindowRunRow[]),
      );

      modelSwitchEvents.push(
        ...(this.db
          .prepare(
            `SELECT
               t.project_id AS project_id,
               e.outcome AS outcome,
               e.reason_code AS reason_code,
               e.from_provider AS from_provider
             FROM model_switch_events e
             INNER JOIN tasks t ON t.id = e.task_id
             WHERE e.created_at >= ? AND e.created_at <= ?
               AND t.project_id IN (${placeholders})`,
          )
          .all(from, to, ...chunk) as InsightsModelSwitchEventRow[]),
      );
    }

    const completedTaskRuns: InsightsTaskRunRow[] = [];
    if (completedTasks.length > 0) {
      const taskIds = completedTasks.map((task) => task.id);
      for (const chunk of chunksOf(taskIds, SQL_IN_CHUNK)) {
        const placeholders = chunk.map(() => "?").join(", ");
        completedTaskRuns.push(
          ...(this.db
            .prepare(
              `SELECT task_id, kind, status, started_at, finished_at
               FROM stage_runs
               WHERE task_id IN (${placeholders})`,
            )
            .all(...chunk) as InsightsTaskRunRow[]),
        );
      }
    }

    return {
      projectCounts,
      completedTasks,
      completedTaskRuns,
      rejectedRuns,
      windowRuns,
      modelSwitchEvents,
      modelSwitchRetention,
    };
  }
}

function chunksOf<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    result.push(items.slice(i, i + size));
  }
  return result;
}
