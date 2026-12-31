import type Database from "better-sqlite3";
import type { CommentNotification } from "@shared/dto/collaboration.js";
import type * as vocab from "@shared/vocab.js";
import { newId } from "../crypto.js";

export type ArtifactRow = {
  id: string;
  task_id: string;
  label: string;
  href: string;
  created_by: string;
  created_at: string;
};

export type ActivityRow = {
  id: string;
  task_id: string;
  actor_type: vocab.ActorType;
  actor_name: string;
  kind: string;
  body: string;
  created_at: string;
};

export type StoredCommentNotification = CommentNotification & { submissionDigest?: string };

export type CommentRow = {
  id: string;
  task_id: string;
  stage_run_id: string | null;
  actor_type: vocab.ActorType;
  actor_name: string;
  body: string;
  created_at: string;
  notification_json?: string | null;
  mentions_json?: string | null;
  seq?: number | null;
  kind?: vocab.CommentKind;
  status?: vocab.CommentStatus | null;
  scope?: vocab.CommentScope;
  scope_stage_id?: string | null;
  summary?: string | null;
  parent_comment_id?: string | null;
  target_item_id?: string | null;
  items_json?: string | null;
  resolved_by?: string | null;
  resolved_at?: string | null;
  resolved_by_comment_id?: string | null;
  superseded_by_comment_id?: string | null;
  idempotency_key?: string | null;
  attachment_ids_json?: string | null;
  artifact_ids_json?: string | null;
  annotations_json?: string | null;
  refs_json?: string | null;
  internal_brief_id?: string | null;
};

export type AttachmentRow = {
  id: string;
  task_id: string;
  stage_run_id: string | null;
  filename: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  storage_backend: vocab.AttachmentStorageBackend;
  storage_key: string;
  uploaded_by_type: vocab.HumanAgentActorType;
  uploaded_by_name: string;
  created_at: string;
};

export type CommentTurnRunRef = {
  id: string;
  connection_id: string | null;
  paseo_endpoint_generation: number | null;
  paseo_agent_id: string | null;
};

export type PendingAttachmentDeleteRow = {
  id: string;
  storage_backend: string;
  storage_key: string;
};

export type AcceptanceCheckRow = {
  item_key: string;
  checked_by: string;
  checked_at: string;
};

export type EvidenceInsertRow = {
  id: string;
  task_id: string;
  task_stage_id: string | null;
  stage_run_id: string | null;
  kind: string;
  status: string;
  payload_json: string;
  actor_type: string;
  actor_name: string;
  created_at: string;
};

export type EvidenceRow = EvidenceInsertRow & {
  stage_name: string | null;
  run_attempt: number | null;
  criteria_links_json: string | null;
};

export class CollaborationStore {
  constructor(private readonly db: Database.Database) {}

  listArtifacts(taskId: string): ArtifactRow[] {
    return this.db
      .prepare("SELECT * FROM artifacts WHERE task_id = ? ORDER BY created_at DESC")
      .all(taskId) as ArtifactRow[];
  }

  insertArtifact(row: ArtifactRow): void {
    this.db
      .prepare("INSERT INTO artifacts(id, task_id, label, href, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(row.id, row.task_id, row.label, row.href, row.created_by, row.created_at);
  }

  listActivity(taskId: string): ActivityRow[] {
    return this.db
      .prepare("SELECT * FROM activity WHERE task_id = ? ORDER BY created_at DESC")
      .all(taskId) as ActivityRow[];
  }

  hasActivity(taskId: string, id: string, kind: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM activity WHERE id = ? AND task_id = ? AND kind = ?").get(id, taskId, kind));
  }

  insertActivity(row: ActivityRow): void {
    this.db
      .prepare(
        "INSERT INTO activity(id, task_id, actor_type, actor_name, kind, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(row.id, row.task_id, row.actor_type, row.actor_name, row.kind, row.body, row.created_at);
  }

  humanBlockMarked(taskId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT kind FROM activity
         WHERE task_id = ? AND kind IN ('human_blocked', 'human_unblocked')
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(taskId) as { kind: string } | undefined;
    return row?.kind === "human_blocked";
  }

  noteHumanBlock(taskId: string, at: string, body = "看板上的受阻在权限等待期间保留，直到人把状态改离受阻。"): void {
    if (this.humanBlockMarked(taskId)) return;
    this.insertActivity({
      id: newId("act"),
      task_id: taskId,
      actor_type: "system",
      actor_name: "Folio",
      kind: "human_blocked",
      body,
      created_at: at,
    });
  }

  listComments(taskId: string): CommentRow[] {
    return this.db.prepare("SELECT * FROM comments WHERE task_id = ? ORDER BY created_at ASC, rowid ASC").all(taskId) as CommentRow[];
  }

  listInternalBriefCommentIds(taskId: string): string[] {
    return this.db.prepare("SELECT id FROM comments WHERE task_id = ? AND internal_brief_id IS NOT NULL").pluck().all(taskId) as string[];
  }

  getComment(id: string): CommentRow | null {
    return (this.db.prepare("SELECT * FROM comments WHERE id = ?").get(id) as CommentRow | undefined) ?? null;
  }

  getCommentBySubmission(taskId: string, submissionId: string): CommentRow | null {
    return (this.db.prepare("SELECT * FROM comments WHERE task_id = ? AND notify_submission_id = ?")
      .get(taskId, submissionId) as CommentRow | undefined) ?? null;
  }

  getCommentByIdempotency(taskId: string, idempotencyKey: string): CommentRow | null {
    return (this.db.prepare("SELECT * FROM comments WHERE task_id = ? AND idempotency_key = ?")
      .get(taskId, idempotencyKey) as CommentRow | undefined) ?? null;
  }

  setCommentNotifications(id: string, notifications: StoredCommentNotification[]): void {
    this.db.prepare("UPDATE comments SET notification_json = ? WHERE id = ?").run(JSON.stringify(notifications), id);
  }

  recordCommentTurnDispatch(run: CommentTurnRunRef, messageId: string): void {
    this.db.prepare(`INSERT INTO comment_turn_dispatches (run_id, connection_id, endpoint_generation, agent_id, message_id)
      VALUES (?, ?, ?, ?, ?)`).run(run.id, run.connection_id, run.paseo_endpoint_generation ?? 0, run.paseo_agent_id, messageId);
  }

  removeCommentTurnDispatch(runId: string, messageId: string): void {
    this.db.prepare("DELETE FROM comment_turn_dispatches WHERE run_id = ? AND message_id = ?").run(runId, messageId);
  }

  hasCommentTurnDispatch(run: CommentTurnRunRef, messageId?: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM comment_turn_dispatches
      WHERE run_id = ? AND connection_id = ? AND endpoint_generation = ? AND agent_id = ?
      ${messageId === undefined ? "" : "AND message_id = ?"} LIMIT 1`)
      .get(run.id, run.connection_id, run.paseo_endpoint_generation ?? 0, run.paseo_agent_id, ...(messageId === undefined ? [] : [messageId])));
  }

  settleInterruptedCommentNotifications(): void {
    // Nothing resumes these requests. A crash before dispatch is not an unknown delivery.
    this.db.transaction(() => {
      this.db.exec(`UPDATE comments SET notification_json = json_array(json(notification_json))
        WHERE json_type(notification_json) = 'object'`);
      this.db.exec(`UPDATE comments SET notification_json = (
        SELECT json_group_array(json(CASE WHEN json_extract(receipt.value, '$.status') = 'pending' THEN
          json_remove(json_set(receipt.value,
            '$.status', CASE json_extract(receipt.value, '$.phase') WHEN 'sending' THEN 'unknown' ELSE 'skipped' END,
            '$.reason', CASE json_extract(receipt.value, '$.phase') WHEN 'sending' THEN 'unconfirmed' ELSE 'inspection_failed' END), '$.phase')
          ELSE receipt.value END) ORDER BY receipt.key)
        FROM json_each(comments.notification_json) AS receipt
      ) WHERE EXISTS (SELECT 1 FROM json_each(comments.notification_json) WHERE json_extract(value, '$.status') = 'pending')`);
    }).immediate();
  }

  insertComment(row: CommentRow, notifySubmissionId?: string): void {
    let seq = row.seq ?? null;
    if (seq === null) {
      const allocated = this.db.prepare("UPDATE tasks SET next_comment_seq = next_comment_seq + 1 WHERE id = ? RETURNING next_comment_seq")
        .get(row.task_id) as { next_comment_seq: number } | undefined;
      seq = allocated ? allocated.next_comment_seq - 1 : null;
    } else {
      this.db.prepare("UPDATE tasks SET next_comment_seq = MAX(next_comment_seq, ?) WHERE id = ?").run(seq + 1, row.task_id);
    }
    this.db
      .prepare(
        `INSERT INTO comments(
           id, task_id, stage_run_id, actor_type, actor_name, body, created_at, notification_json, notify_submission_id,
           mentions_json, seq, kind, status, scope, scope_stage_id, summary, parent_comment_id, target_item_id, items_json,
           resolved_by, resolved_at, resolved_by_comment_id, superseded_by_comment_id, idempotency_key,
           attachment_ids_json, artifact_ids_json, annotations_json, refs_json, internal_brief_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id, row.task_id, row.stage_run_id, row.actor_type, row.actor_name, row.body, row.created_at,
        row.notification_json ?? null, notifySubmissionId ?? null, row.mentions_json ?? null, seq,
        row.kind ?? "note", row.status ?? null, row.scope ?? "task", row.scope_stage_id ?? null,
        row.summary ?? null, row.parent_comment_id ?? null, row.target_item_id ?? null, row.items_json ?? null,
        row.resolved_by ?? null, row.resolved_at ?? null, row.resolved_by_comment_id ?? null,
        row.superseded_by_comment_id ?? null, row.idempotency_key ?? null,
        row.attachment_ids_json ?? null, row.artifact_ids_json ?? null,
        row.annotations_json ?? null, row.refs_json ?? null, row.internal_brief_id ?? null,
      );
  }

  updateCommentSemantics(taskId: string, commentId: string, patch: Partial<CommentRow>): CommentRow | null {
    const columns = [
      "mentions_json", "status", "items_json", "resolved_by", "resolved_at", "resolved_by_comment_id",
      "superseded_by_comment_id", "notification_json",
    ] as const;
    const keys = columns.filter((key) => patch[key] !== undefined);
    if (keys.length === 0) return this.getComment(commentId);
    const assignments = keys.map((key) => `${key} = ?`).join(", ");
    const values = keys.map((key) => patch[key] ?? null);
    const info = this.db.prepare(`UPDATE comments SET ${assignments} WHERE id = ? AND task_id = ?`)
      .run(...values, commentId, taskId);
    return info.changes === 1 ? this.getComment(commentId) : null;
  }

  listAttachments(taskId: string, limit = -1): AttachmentRow[] {
    return this.db.prepare("SELECT * FROM attachments WHERE task_id = ? ORDER BY created_at ASC LIMIT ?").all(taskId, limit) as AttachmentRow[];
  }

  listAttachmentsByIds(taskId: string, ids: readonly string[]): AttachmentRow[] {
    if (ids.length === 0) return [];
    const marks = ids.map(() => "?").join(", ");
    return this.db
      .prepare(`SELECT * FROM attachments WHERE task_id = ? AND id IN (${marks})`)
      .all(taskId, ...ids) as AttachmentRow[];
  }

  countAttachments(taskId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM attachments WHERE task_id = ?").get(taskId) as { count: number };
    return row.count;
  }

  getAttachment(id: string): AttachmentRow | null {
    return (this.db.prepare("SELECT * FROM attachments WHERE id = ?").get(id) as AttachmentRow | undefined) ?? null;
  }

  insertAttachment(row: AttachmentRow): void {
    this.db
      .prepare(
        `INSERT INTO attachments(
          id, task_id, stage_run_id, filename, mime_type, size_bytes, sha256, storage_backend, storage_key,
          uploaded_by_type, uploaded_by_name, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.task_id,
        row.stage_run_id,
        row.filename,
        row.mime_type,
        row.size_bytes,
        row.sha256,
        row.storage_backend,
        row.storage_key,
        row.uploaded_by_type,
        row.uploaded_by_name,
        row.created_at,
      );
  }

  deleteAttachment(id: string): void {
    this.db.prepare("DELETE FROM attachments WHERE id = ?").run(id);
  }

  enqueuePendingAttachmentDeletes(rows: Array<{ storage_backend: vocab.AttachmentStorageBackend; storage_key: string }>): void {
    const now = new Date().toISOString();
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO pending_attachment_deletes(
        id, storage_backend, storage_key, attempts, last_error, created_at, updated_at
      ) VALUES (?, ?, ?, 0, NULL, ?, ?)`,
    );
    for (const row of rows) {
      if (!row.storage_key) continue;
      insert.run(newId("pad"), row.storage_backend, row.storage_key, now, now);
    }
  }

  enqueuePendingAttachmentDelete(storageBackend: vocab.AttachmentStorageBackend, storageKey: string): void {
    this.enqueuePendingAttachmentDeletes([{ storage_backend: storageBackend, storage_key: storageKey }]);
  }

  listPendingAttachmentDeletes(backend: vocab.AttachmentStorageBackend, limit: number): PendingAttachmentDeleteRow[] {
    return this.db
      .prepare(
        "SELECT id, storage_backend, storage_key FROM pending_attachment_deletes WHERE storage_backend = ? ORDER BY attempts ASC, updated_at ASC, id ASC LIMIT ?",
      )
      .all(backend, limit) as PendingAttachmentDeleteRow[];
  }

  countPendingAttachmentDeletes(backend: vocab.AttachmentStorageBackend): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM pending_attachment_deletes WHERE storage_backend = ?").get(backend) as { n: number };
    return row.n;
  }

  deletePendingAttachmentDelete(id: string): void {
    this.db.prepare("DELETE FROM pending_attachment_deletes WHERE id = ?").run(id);
  }

  recordPendingAttachmentDeleteFailure(id: string, lastError: string): void {
    this.db
      .prepare("UPDATE pending_attachment_deletes SET attempts = attempts + 1, last_error = ?, updated_at = ? WHERE id = ?")
      .run(lastError.slice(0, 200), new Date().toISOString(), id);
  }

  latestEvidenceCycleStart(taskId: string): string | null {
    const row = this.db.prepare(`SELECT MAX(at) AS since FROM (
      SELECT MAX(finished_at) AS at FROM stage_runs WHERE task_id = ? AND status = 'rejected'
      UNION ALL SELECT MAX(created_at) AS at FROM activity WHERE task_id = ? AND kind IN ('rejected', 'stage_rejected')
    )`).get(taskId, taskId) as { since: string | null };
    return row.since;
  }

  getEvidenceSummary(taskId: string, since: string | null): { total: number; currentCycleTotal: number } {
    return this.db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(? IS NULL OR created_at >= ?), 0) AS currentCycleTotal
      FROM task_evidences WHERE task_id = ?`).get(since, since, taskId) as { total: number; currentCycleTotal: number };
  }

  listEvidenceRows(taskId: string): EvidenceRow[] {
    return this.db.prepare(`SELECT e.*, s.name AS stage_name, r.attempt AS run_attempt,
      (SELECT json_group_object(l.ref_position, l.item_key) FROM task_evidence_criteria_links l
       WHERE l.evidence_id = e.id AND l.item_key IS NOT NULL) AS criteria_links_json
      FROM task_evidences e LEFT JOIN task_stages s ON s.id = e.task_stage_id LEFT JOIN stage_runs r ON r.id = e.stage_run_id
      WHERE e.task_id = ? ORDER BY e.created_at DESC, e.rowid DESC`).all(taskId) as EvidenceRow[];
  }

  insertEvidenceRow(row: EvidenceInsertRow, itemKeys: string[]): void {
    this.db.prepare(`INSERT INTO task_evidences (id, task_id, task_stage_id, stage_run_id, kind, status, payload_json, actor_type, actor_name, created_at)
      VALUES (@id, @task_id, @task_stage_id, @stage_run_id, @kind, @status, @payload_json, @actor_type, @actor_name, @created_at)`).run(row);
    if (itemKeys.length === 0) return;
    this.db.prepare(`INSERT INTO task_evidence_criteria_links(evidence_id, ref_position, item_key)
      SELECT ?, key, value FROM json_each(?)`).run(row.id, JSON.stringify(itemKeys));
  }

  hasMappedEvidenceCriteriaLinks(taskId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM task_evidence_criteria_links l
      JOIN task_evidences e ON e.id = l.evidence_id WHERE e.task_id = ? AND l.item_key IS NOT NULL LIMIT 1`).get(taskId));
  }

  remapEvidenceCriteriaLinks(taskId: string, mappingJson: string): void {
    this.db.prepare(`UPDATE task_evidence_criteria_links SET item_key = json_extract(?, '$."' || item_key || '"')
      WHERE item_key IS NOT NULL AND evidence_id IN (SELECT id FROM task_evidences WHERE task_id = ?)`).run(mappingJson, taskId);
  }

  listAcceptanceChecks(taskId: string): AcceptanceCheckRow[] {
    return this.db.prepare("SELECT item_key, checked_by, checked_at FROM task_acceptance_checks WHERE task_id = ?").all(taskId) as AcceptanceCheckRow[];
  }

  upsertAcceptanceCheck(taskId: string, itemKey: string, checkedBy: string, checkedAt: string): void {
    this.db.prepare(`INSERT INTO task_acceptance_checks (task_id, item_key, checked_by, checked_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(task_id, item_key) DO NOTHING`).run(taskId, itemKey, checkedBy, checkedAt);
  }

  deleteAcceptanceCheck(taskId: string, itemKey: string): void {
    this.db.prepare("DELETE FROM task_acceptance_checks WHERE task_id = ? AND item_key = ?").run(taskId, itemKey);
  }

  clearAcceptanceChecks(taskId: string): void {
    this.db.prepare("DELETE FROM task_acceptance_checks WHERE task_id = ?").run(taskId);
  }

  updateActivityBody(id: string, body: string): void {
    this.db.prepare("UPDATE activity SET body = ? WHERE id = ?").run(body, id);
  }
}
