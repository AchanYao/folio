import type Database from "better-sqlite3";
import * as vocab from "@shared/vocab.js";
import { ensureColumn, sqlInList } from "./helpers.js";

/** Five structured review brief tables and the internal brief-derived comment marker. */
export function ensureReviewBriefTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_review_briefs (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      task_stage_id TEXT REFERENCES task_stages(id) ON DELETE SET NULL,
      kind TEXT NOT NULL DEFAULT 'decision' CHECK(kind IN (${sqlInList(vocab.REVIEW_BRIEF_KINDS)})),
      latest_rev INTEGER NOT NULL DEFAULT 1,
      next_annotation_seq INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'pending_review' CHECK(status IN (${sqlInList(vocab.REVIEW_BRIEF_STATUSES)})),
      active_run_id TEXT REFERENCES stage_runs(id) ON DELETE SET NULL,
      approval_effect TEXT CHECK(approval_effect IS NULL OR approval_effect IN (${sqlInList(vocab.REVIEW_BRIEF_APPROVAL_EFFECTS)})),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_review_briefs_task
      ON task_review_briefs(task_id, updated_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_review_briefs_stage_live
      ON task_review_briefs(task_id, task_stage_id)
      WHERE task_stage_id IS NOT NULL AND status IN ('pending_review', 'revision_requested');

    CREATE TABLE IF NOT EXISTS task_review_brief_revisions (
      brief_id TEXT NOT NULL REFERENCES task_review_briefs(id) ON DELETE CASCADE,
      rev INTEGER NOT NULL,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      stage_run_id TEXT REFERENCES stage_runs(id) ON DELETE SET NULL,
      approval_effect TEXT CHECK(approval_effect IS NULL OR approval_effect IN (${sqlInList(vocab.REVIEW_BRIEF_APPROVAL_EFFECTS)})),
      title TEXT NOT NULL,
      bottom_line TEXT NOT NULL,
      sections_json TEXT NOT NULL,
      decisions_json TEXT NOT NULL,
      change_summary TEXT NOT NULL DEFAULT '',
      addressed_annotation_ids_json TEXT NOT NULL DEFAULT '[]',
      outcome TEXT CHECK(outcome IS NULL OR outcome IN (${sqlInList(vocab.REVIEW_BRIEF_REVISION_OUTCOMES)})),
      outcome_by TEXT,
      outcome_at TEXT,
      outcome_note TEXT NOT NULL DEFAULT '',
      outcome_comment_id TEXT,
      actor_type TEXT NOT NULL CHECK(actor_type IN (${sqlInList(vocab.HUMAN_AGENT_ACTOR_TYPES)})),
      actor_name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (brief_id, rev)
    );

    CREATE TABLE IF NOT EXISTS task_review_brief_annotations (
      id TEXT PRIMARY KEY,
      brief_id TEXT NOT NULL REFERENCES task_review_briefs(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      short_id TEXT NOT NULL,
      rev INTEGER NOT NULL,
      anchor_type TEXT NOT NULL CHECK(anchor_type IN (${sqlInList(vocab.REVIEW_BRIEF_ANNOTATION_ANCHORS)})),
      section_id TEXT,
      section_heading TEXT NOT NULL DEFAULT '',
      quote TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN (${sqlInList(vocab.REVIEW_BRIEF_ANNOTATION_STATUSES)})),
      submitted_mode TEXT NOT NULL CHECK(submitted_mode IN (${sqlInList(vocab.REVIEW_BRIEF_ANNOTATION_MODES)})),
      submitted_comment_id TEXT,
      addressed_in_rev INTEGER,
      addressed_at TEXT,
      addressed_by TEXT,
      actor_type TEXT NOT NULL CHECK(actor_type IN (${sqlInList(vocab.HUMAN_AGENT_ACTOR_TYPES)})),
      actor_name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (brief_id, short_id)
    );
    CREATE INDEX IF NOT EXISTS idx_review_brief_annotations_brief
      ON task_review_brief_annotations(brief_id, status, rev);

    CREATE TABLE IF NOT EXISTS task_review_brief_decisions (
      brief_id TEXT NOT NULL REFERENCES task_review_briefs(id) ON DELETE CASCADE,
      rev INTEGER NOT NULL,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      decision_id TEXT NOT NULL,
      option_id TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      chosen_by TEXT NOT NULL,
      actor_type TEXT NOT NULL CHECK(actor_type IN (${sqlInList(vocab.HUMAN_AGENT_ACTOR_TYPES)})),
      updated_at TEXT NOT NULL,
      PRIMARY KEY (brief_id, rev, decision_id)
    );

    CREATE TABLE IF NOT EXISTS task_review_brief_ops (
      brief_id TEXT NOT NULL REFERENCES task_review_briefs(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      idempotency_key TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN (${sqlInList(vocab.REVIEW_BRIEF_ACTIONS)})),
      actor_key TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      response_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (brief_id, idempotency_key)
    );
  `);
  ensureColumn(db, "comments", "internal_brief_id", "internal_brief_id TEXT");
}
