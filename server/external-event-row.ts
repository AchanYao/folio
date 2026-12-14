import { refreshEventRunSummary } from "@shared/event-run-summary.js";
import type Database from "better-sqlite3";

export function updateExternalEventStart(
  db: Database.Database,
  id: string,
  startStatus: string | null,
  error: string | null,
  runSummaryJson?: string,
): void {
  const summaryJson = runSummaryJson ?? refreshedSummary(db, id, startStatus, error);
  const summary = summaryJson === undefined ? "" : ", run_summary_json = ?";
  if (error === null) {
    db.prepare(`UPDATE external_events SET start_status = ?${summary} WHERE id = ?`).run(
      ...(summaryJson === undefined ? [startStatus, id] : [startStatus, summaryJson, id]),
    );
    return;
  }
  db.prepare(`UPDATE external_events SET start_status = ?, error = ?${summary} WHERE id = ?`).run(
    ...(summaryJson === undefined ? [startStatus, error, id] : [startStatus, error, summaryJson, id]),
  );
}

export function markLaunchingEventsStarted(db: Database.Database, taskId: string): void {
  const rows = db.prepare("SELECT id FROM external_events WHERE task_id = ? AND start_status = 'launching'").all(taskId) as Array<{ id: string }>;
  for (const row of rows) updateExternalEventStart(db, row.id, "started", null);
}

export function closePendingExternalStarts(db: Database.Database, taskId: string): void {
  const rows = db.prepare("SELECT id FROM external_events WHERE task_id = ? AND start_status IN ('pending', 'launching')").all(taskId) as Array<{ id: string }>;
  for (const row of rows) updateExternalEventStart(db, row.id, "failed", "任务已关闭。");
}

function refreshedSummary(db: Database.Database, id: string, startStatus: string | null, error: string | null): string | undefined {
  const row = db.prepare("SELECT task_id, run_summary_json FROM external_events WHERE id = ?").get(id) as { task_id: string | null; run_summary_json: string | null } | undefined;
  if (!row?.run_summary_json) return undefined;
  const next = refreshEventRunSummary(row.run_summary_json, startStatus, error);
  if (!next) return undefined;
  let previousText: string;
  try {
    previousText = (JSON.parse(row.run_summary_json) as { summaryText?: string }).summaryText ?? "";
  } catch {
    previousText = "";
  }
  if (row.task_id && previousText && previousText !== next.summaryText) {
    db.prepare("UPDATE activity SET body = ? WHERE task_id = ? AND kind = 'event_ingested' AND body = ?").run(next.summaryText, row.task_id, previousText);
  }
  return JSON.stringify(next);
}
