import type Database from "better-sqlite3";
import type * as vocab from "@shared/vocab.js";

export type ReviewBriefRow = {
  id: string;
  task_id: string;
  task_stage_id: string | null;
  kind: vocab.ReviewBriefKind;
  latest_rev: number;
  next_annotation_seq: number;
  status: vocab.ReviewBriefStatus;
  active_run_id: string | null;
  approval_effect: vocab.ReviewBriefApprovalEffect | null;
  created_at: string;
  updated_at: string;
};

export type ReviewBriefRevisionRow = {
  brief_id: string;
  rev: number;
  task_id: string;
  stage_run_id: string | null;
  approval_effect: vocab.ReviewBriefApprovalEffect | null;
  title: string;
  bottom_line: string;
  sections_json: string;
  decisions_json: string;
  attachment_ids_json: string | null;
  change_summary: string;
  addressed_annotation_ids_json: string;
  outcome: vocab.ReviewBriefRevisionOutcome | null;
  outcome_by: string | null;
  outcome_at: string | null;
  outcome_note: string;
  outcome_comment_id: string | null;
  actor_type: vocab.HumanAgentActorType;
  actor_name: string;
  created_at: string;
};

export type ReviewBriefAnnotationRow = {
  id: string;
  brief_id: string;
  task_id: string;
  short_id: string;
  rev: number;
  anchor_type: vocab.ReviewBriefAnnotationAnchor;
  section_id: string | null;
  section_heading: string;
  quote: string;
  body: string;
  status: vocab.ReviewBriefAnnotationStatus;
  submitted_mode: vocab.ReviewBriefAnnotationMode;
  submitted_comment_id: string | null;
  addressed_in_rev: number | null;
  addressed_at: string | null;
  addressed_by: string | null;
  actor_type: vocab.HumanAgentActorType;
  actor_name: string;
  created_at: string;
  updated_at: string;
};

export type ReviewBriefDecisionRow = {
  brief_id: string;
  rev: number;
  task_id: string;
  decision_id: string;
  option_id: string;
  note: string;
  chosen_by: string;
  actor_type: vocab.HumanAgentActorType;
  updated_at: string;
};

export type ReviewBriefOpRow = {
  brief_id: string;
  task_id: string;
  idempotency_key: string;
  action: vocab.ReviewBriefAction;
  actor_key: string;
  payload_hash: string;
  response_json: string;
  created_at: string;
};

export class ReviewBriefsStore {
  constructor(private readonly db: Database.Database) {}

  getBrief(briefId: string): ReviewBriefRow | null {
    return (this.db.prepare("SELECT * FROM task_review_briefs WHERE id = ?").get(briefId) as ReviewBriefRow | undefined) ?? null;
  }

  listTaskBriefs(taskId: string): ReviewBriefRow[] {
    return this.db
      .prepare("SELECT * FROM task_review_briefs WHERE task_id = ? ORDER BY updated_at DESC, rowid DESC")
      .all(taskId) as ReviewBriefRow[];
  }

  getLiveStageBrief(taskId: string, taskStageId: string): ReviewBriefRow | null {
    return (this.db
      .prepare(
        `SELECT * FROM task_review_briefs
         WHERE task_id = ? AND task_stage_id = ? AND status IN ('pending_review', 'revision_requested')
         ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
      )
      .get(taskId, taskStageId) as ReviewBriefRow | undefined) ?? null;
  }

  getReusableStageBrief(taskId: string, taskStageId: string): ReviewBriefRow | null {
    return (this.db
      .prepare(
        `SELECT * FROM task_review_briefs
         WHERE task_id = ? AND task_stage_id = ? AND status != 'superseded'
         ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
      )
      .get(taskId, taskStageId) as ReviewBriefRow | undefined) ?? null;
  }

  getBlockingBriefForTask(taskId: string, taskStageId?: string | null): ReviewBriefRow | null {
    if (taskStageId) {
      return this.getLiveStageBrief(taskId, taskStageId);
    }
    return (this.db
      .prepare(
        `SELECT * FROM task_review_briefs
         WHERE task_id = ? AND status IN ('pending_review', 'revision_requested')
         ORDER BY CASE status WHEN 'pending_review' THEN 0 ELSE 1 END, updated_at DESC, rowid DESC LIMIT 1`,
      )
      .get(taskId) as ReviewBriefRow | undefined) ?? null;
  }

  getPendingBriefForTask(taskId: string, taskStageId?: string | null): ReviewBriefRow | null {
    if (taskStageId) {
      return (this.db
        .prepare(
          `SELECT * FROM task_review_briefs
           WHERE task_id = ? AND task_stage_id = ? AND status = 'pending_review'
           ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
        )
        .get(taskId, taskStageId) as ReviewBriefRow | undefined) ?? null;
    }
    return (this.db
      .prepare(
        `SELECT * FROM task_review_briefs
         WHERE task_id = ? AND status = 'pending_review'
         ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
      )
      .get(taskId) as ReviewBriefRow | undefined) ?? null;
  }

  insertBrief(row: ReviewBriefRow): void {
    this.db
      .prepare(
        `INSERT INTO task_review_briefs(
           id, task_id, task_stage_id, kind, latest_rev, next_annotation_seq,
           status, active_run_id, approval_effect, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id, row.task_id, row.task_stage_id, row.kind, row.latest_rev, row.next_annotation_seq,
        row.status, row.active_run_id, row.approval_effect, row.created_at, row.updated_at,
      );
  }

  updateBrief(
    briefId: string,
    patch: Partial<Pick<ReviewBriefRow, "kind" | "latest_rev" | "status" | "active_run_id" | "approval_effect" | "updated_at">>,
  ): ReviewBriefRow | null {
    const columns = ["kind", "latest_rev", "status", "active_run_id", "approval_effect", "updated_at"] as const;
    const keys = columns.filter((key) => patch[key] !== undefined);
    if (keys.length === 0) return this.getBrief(briefId);
    const assignments = keys.map((key) => `${key} = ?`).join(", ");
    const values = keys.map((key) => patch[key] ?? null);
    this.db.prepare(`UPDATE task_review_briefs SET ${assignments} WHERE id = ?`).run(...values, briefId);
    return this.getBrief(briefId);
  }

  allocateAnnotationShortIds(briefId: string, count: number): string[] {
    if (count <= 0) return [];
    const row = this.db
      .prepare("UPDATE task_review_briefs SET next_annotation_seq = next_annotation_seq + ? WHERE id = ? RETURNING next_annotation_seq")
      .get(count, briefId) as { next_annotation_seq: number } | undefined;
    if (!row) return [];
    const start = row.next_annotation_seq - count;
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) ids.push(`a${start + i}`);
    return ids;
  }

  supersedeLiveBriefsForStages(taskId: string, stageIds: readonly string[], now: string, actorName?: string): string[] {
    if (stageIds.length === 0) return [];
    const placeholders = stageIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT * FROM task_review_briefs
         WHERE task_id = ? AND task_stage_id IN (${placeholders})
           AND status IN ('pending_review', 'revision_requested')`,
      )
      .all(taskId, ...stageIds) as ReviewBriefRow[];
    for (const row of rows) {
      this.db
        .prepare("UPDATE task_review_briefs SET status = 'superseded', updated_at = ? WHERE id = ?")
        .run(now, row.id);
      this.db
        .prepare(
          `UPDATE task_review_brief_revisions
           SET outcome = 'superseded', outcome_by = COALESCE(outcome_by, ?), outcome_at = COALESCE(outcome_at, ?)
           WHERE brief_id = ? AND rev = ? AND outcome IS NULL`,
        )
        .run(actorName ?? null, now, row.id, row.latest_rev);
    }
    return rows.map((row) => row.id);
  }

  supersedeAllLiveBriefsForTask(taskId: string, now: string, actorName?: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM task_review_briefs
         WHERE task_id = ? AND status IN ('pending_review', 'revision_requested')`,
      )
      .all(taskId) as ReviewBriefRow[];
    for (const row of rows) {
      this.db
        .prepare("UPDATE task_review_briefs SET status = 'superseded', updated_at = ? WHERE id = ?")
        .run(now, row.id);
      this.db
        .prepare(
          `UPDATE task_review_brief_revisions
           SET outcome = 'superseded', outcome_by = COALESCE(outcome_by, ?), outcome_at = COALESCE(outcome_at, ?)
           WHERE brief_id = ? AND rev = ? AND outcome IS NULL`,
        )
        .run(actorName ?? null, now, row.id, row.latest_rev);
    }
    return rows.map((row) => row.id);
  }

  insertRevision(row: ReviewBriefRevisionRow): void {
    this.db
      .prepare(
        `INSERT INTO task_review_brief_revisions(
           brief_id, rev, task_id, stage_run_id, approval_effect,
           title, bottom_line, sections_json, decisions_json, attachment_ids_json, change_summary,
           addressed_annotation_ids_json, outcome, outcome_by, outcome_at,
           outcome_note, outcome_comment_id, actor_type, actor_name, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.brief_id, row.rev, row.task_id, row.stage_run_id, row.approval_effect,
        row.title, row.bottom_line, row.sections_json, row.decisions_json, row.attachment_ids_json ?? null, row.change_summary,
        row.addressed_annotation_ids_json, row.outcome, row.outcome_by, row.outcome_at,
        row.outcome_note, row.outcome_comment_id, row.actor_type, row.actor_name, row.created_at,
      );
  }

  getRevision(briefId: string, rev: number): ReviewBriefRevisionRow | null {
    return (this.db
      .prepare("SELECT * FROM task_review_brief_revisions WHERE brief_id = ? AND rev = ?")
      .get(briefId, rev) as ReviewBriefRevisionRow | undefined) ?? null;
  }

  listRevisions(briefId: string): ReviewBriefRevisionRow[] {
    return this.db
      .prepare("SELECT * FROM task_review_brief_revisions WHERE brief_id = ? ORDER BY rev ASC")
      .all(briefId) as ReviewBriefRevisionRow[];
  }

  *taskAttachmentSnapshots(taskId: string): Iterable<string> {
    yield* this.db.prepare(`
      SELECT r.attachment_ids_json FROM task_review_briefs b
      JOIN task_review_brief_revisions r ON r.brief_id = b.id
      WHERE b.task_id = ? AND r.attachment_ids_json IS NOT NULL
    `).pluck().iterate(taskId) as Iterable<string>;
  }

  updateRevisionOutcome(
    briefId: string,
    rev: number,
    patch: {
      outcome: vocab.ReviewBriefRevisionOutcome;
      outcome_by?: string | null;
      outcome_at?: string | null;
      outcome_note?: string;
      outcome_comment_id?: string | null;
    },
  ): void {
    this.db
      .prepare(
        `UPDATE task_review_brief_revisions
         SET outcome = ?,
             outcome_by = COALESCE(?, outcome_by),
             outcome_at = COALESCE(?, outcome_at),
             outcome_note = CASE WHEN ? IS NOT NULL THEN ? ELSE outcome_note END,
             outcome_comment_id = COALESCE(?, outcome_comment_id)
         WHERE brief_id = ? AND rev = ?`,
      )
      .run(
        patch.outcome,
        patch.outcome_by ?? null,
        patch.outcome_at ?? null,
        patch.outcome_note ?? null,
        patch.outcome_note ?? "",
        patch.outcome_comment_id ?? null,
        briefId,
        rev,
      );
  }

  insertAnnotation(row: ReviewBriefAnnotationRow): void {
    this.db
      .prepare(
        `INSERT INTO task_review_brief_annotations(
           id, brief_id, task_id, short_id, rev, anchor_type, section_id, section_heading,
           quote, body, status, submitted_mode, submitted_comment_id,
           addressed_in_rev, addressed_at, addressed_by,
           actor_type, actor_name, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id, row.brief_id, row.task_id, row.short_id, row.rev, row.anchor_type,
        row.section_id, row.section_heading, row.quote, row.body, row.status,
        row.submitted_mode, row.submitted_comment_id, row.addressed_in_rev,
        row.addressed_at, row.addressed_by, row.actor_type, row.actor_name,
        row.created_at, row.updated_at,
      );
  }

  getAnnotation(briefId: string, annotationIdOrShortId: string): ReviewBriefAnnotationRow | null {
    return (this.db
      .prepare("SELECT * FROM task_review_brief_annotations WHERE brief_id = ? AND (id = ? OR short_id = ?) LIMIT 1")
      .get(briefId, annotationIdOrShortId, annotationIdOrShortId) as ReviewBriefAnnotationRow | undefined) ?? null;
  }

  getAnnotationById(briefId: string, annotationId: string): ReviewBriefAnnotationRow | null {
    return (this.db
      .prepare("SELECT * FROM task_review_brief_annotations WHERE brief_id = ? AND id = ?")
      .get(briefId, annotationId) as ReviewBriefAnnotationRow | undefined) ?? null;
  }

  listAnnotations(briefId: string, filter: "all" | "open" | "addressed" = "all"): ReviewBriefAnnotationRow[] {
    if (filter === "open") {
      return this.db
        .prepare("SELECT * FROM task_review_brief_annotations WHERE brief_id = ? AND status = 'open' ORDER BY rev ASC, rowid ASC")
        .all(briefId) as ReviewBriefAnnotationRow[];
    }
    if (filter === "addressed") {
      return this.db
        .prepare("SELECT * FROM task_review_brief_annotations WHERE brief_id = ? AND status != 'open' ORDER BY rev ASC, rowid ASC")
        .all(briefId) as ReviewBriefAnnotationRow[];
    }
    return this.db
      .prepare("SELECT * FROM task_review_brief_annotations WHERE brief_id = ? ORDER BY rev ASC, rowid ASC")
      .all(briefId) as ReviewBriefAnnotationRow[];
  }

  countAnnotations(briefId: string): { open: number; total: number } {
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN status = 'open' AND submitted_mode != 'approve' THEN 1 ELSE 0 END), 0) AS open
         FROM task_review_brief_annotations WHERE brief_id = ?`,
      )
      .get(briefId) as { total: number; open: number };
    return { open: row.open, total: row.total };
  }

  getLatestApprovedBriefWithOpenApprovalAnnotations(taskId: string, beforeStageId?: string | null): ReviewBriefRow | null {
    const currentStage = beforeStageId
      ? (this.db
          .prepare("SELECT position FROM task_stages WHERE id = ? AND task_id = ? AND archived_at IS NULL")
          .get(beforeStageId, taskId) as { position: number } | undefined) ?? null
      : null;
    if (currentStage) {
      return (this.db
        .prepare(
          `SELECT b.*
             FROM task_review_briefs b
             JOIN task_stages s ON s.id = b.task_stage_id
            WHERE b.task_id = ?
              AND b.status = 'approved'
              AND s.task_id = ?
              AND s.archived_at IS NULL
              AND s.position < ?
              AND EXISTS (
                SELECT 1 FROM task_review_brief_annotations a
                 WHERE a.brief_id = b.id AND a.status = 'open' AND a.submitted_mode = 'approve'
              )
            ORDER BY s.position DESC, b.updated_at DESC, b.rowid DESC
            LIMIT 1`,
        )
        .get(taskId, taskId, currentStage.position) as ReviewBriefRow | undefined) ?? null;
    }
    return (this.db
      .prepare(
        `SELECT b.*
           FROM task_review_briefs b
          WHERE b.task_id = ?
            AND b.status = 'approved'
            AND EXISTS (
              SELECT 1 FROM task_review_brief_annotations a
               WHERE a.brief_id = b.id AND a.status = 'open' AND a.submitted_mode = 'approve'
            )
          ORDER BY b.updated_at DESC, b.rowid DESC
          LIMIT 1`,
      )
      .get(taskId) as ReviewBriefRow | undefined) ?? null;
  }

  updateAnnotationStatus(
    briefId: string,
    annotationId: string,
    patch: {
      status: vocab.ReviewBriefAnnotationStatus;
      addressed_in_rev: number | null;
      addressed_at: string | null;
      addressed_by: string | null;
      updated_at: string;
    },
  ): ReviewBriefAnnotationRow | null {
    const info = this.db
      .prepare(
        `UPDATE task_review_brief_annotations
         SET status = ?, addressed_in_rev = ?, addressed_at = ?, addressed_by = ?, updated_at = ?
         WHERE brief_id = ? AND id = ?`,
      )
      .run(
        patch.status, patch.addressed_in_rev, patch.addressed_at, patch.addressed_by, patch.updated_at,
        briefId, annotationId,
      );
    return info.changes === 1 ? this.getAnnotationById(briefId, annotationId) : null;
  }

  upsertDecision(row: ReviewBriefDecisionRow): void {
    this.db
      .prepare(
        `INSERT INTO task_review_brief_decisions(
           brief_id, rev, task_id, decision_id, option_id, note, chosen_by, actor_type, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(brief_id, rev, decision_id) DO UPDATE SET
           option_id = excluded.option_id,
           note = excluded.note,
           chosen_by = excluded.chosen_by,
           actor_type = excluded.actor_type,
           updated_at = excluded.updated_at`,
      )
      .run(
        row.brief_id, row.rev, row.task_id, row.decision_id, row.option_id,
        row.note, row.chosen_by, row.actor_type, row.updated_at,
      );
  }

  listDecisions(briefId: string, rev: number): ReviewBriefDecisionRow[] {
    return this.db
      .prepare("SELECT * FROM task_review_brief_decisions WHERE brief_id = ? AND rev = ? ORDER BY rowid ASC")
      .all(briefId, rev) as ReviewBriefDecisionRow[];
  }

  getOp(briefId: string, idempotencyKey: string): ReviewBriefOpRow | null {
    return (this.db
      .prepare("SELECT * FROM task_review_brief_ops WHERE brief_id = ? AND idempotency_key = ?")
      .get(briefId, idempotencyKey) as ReviewBriefOpRow | undefined) ?? null;
  }

  insertOp(row: ReviewBriefOpRow): void {
    this.db
      .prepare(
        `INSERT INTO task_review_brief_ops(
           brief_id, task_id, idempotency_key, action, actor_key, payload_hash, response_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.brief_id, row.task_id, row.idempotency_key, row.action,
        row.actor_key, row.payload_hash, row.response_json, row.created_at,
      );
  }

  updateOpResponse(briefId: string, idempotencyKey: string, responseJson: string): void {
    this.db
      .prepare("UPDATE task_review_brief_ops SET response_json = ? WHERE brief_id = ? AND idempotency_key = ?")
      .run(responseJson, briefId, idempotencyKey);
  }
}
