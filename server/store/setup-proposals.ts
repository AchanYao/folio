import type Database from "better-sqlite3";
import type * as vocab from "@shared/vocab.js";

export type SetupProposalRow = {
  id: string;
  task_id: string;
  revision: number;
  stage_run_id: string | null;
  status: vocab.SetupProposalStatus;
  summary: string;
  payload_json: string;
  selection_json: string | null;
  results_json: string | null;
  submitted_by_type: string;
  submitted_by_name: string;
  applied_by_name: string | null;
  applied_at: string | null;
  created_at: string;
  updated_at: string;
};

export class SetupProposalsStore {
  constructor(private readonly db: Database.Database) {}

  latestSetupProposal(taskId: string): SetupProposalRow | null {
    return (this.db.prepare("SELECT * FROM task_setup_proposals WHERE task_id = ? ORDER BY revision DESC LIMIT 1").get(taskId) as SetupProposalRow | undefined) ?? null;
  }

  getSetupProposal(id: string): SetupProposalRow | null {
    return (this.db.prepare("SELECT * FROM task_setup_proposals WHERE id = ?").get(id) as SetupProposalRow | undefined) ?? null;
  }

  insertSetupProposal(row: SetupProposalRow): void {
    this.db.prepare(`INSERT INTO task_setup_proposals(
      id, task_id, revision, stage_run_id, status, summary, payload_json, selection_json, results_json,
      submitted_by_type, submitted_by_name, applied_by_name, applied_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.id, row.task_id, row.revision, row.stage_run_id, row.status, row.summary, row.payload_json, row.selection_json, row.results_json,
      row.submitted_by_type, row.submitted_by_name, row.applied_by_name, row.applied_at, row.created_at, row.updated_at,
    );
  }

  supersedeOpenSetupProposals(taskId: string, updatedAt: string): void {
    this.db.prepare(`UPDATE task_setup_proposals SET status = 'superseded', updated_at = ?
      WHERE task_id = ? AND status IN ('pending_confirmation', 'partial_failed')`).run(updatedAt, taskId);
  }

  claimSetupProposal(input: {
    id: string;
    taskId: string;
    revision: number;
    fromStatus: vocab.SetupProposalStatus;
    status: vocab.SetupProposalStatus;
    selectionJson?: string;
    resultsJson: string;
    updatedAt: string;
  }): boolean {
    if (input.selectionJson === undefined) {
      return this.db.prepare(`UPDATE task_setup_proposals SET status = ?, results_json = ?, updated_at = ?
        WHERE id = ? AND task_id = ? AND revision = ? AND status = ?`).run(
        input.status, input.resultsJson, input.updatedAt, input.id, input.taskId, input.revision, input.fromStatus,
      ).changes === 1;
    }
    return this.db.prepare(`UPDATE task_setup_proposals SET status = ?, selection_json = ?, results_json = ?, updated_at = ?
      WHERE id = ? AND task_id = ? AND revision = ? AND status = ?`).run(
      input.status, input.selectionJson, input.resultsJson, input.updatedAt, input.id, input.taskId, input.revision, input.fromStatus,
    ).changes === 1;
  }

  updateSetupProposal(
    id: string,
    patch: Partial<Pick<SetupProposalRow, "status" | "results_json" | "applied_by_name" | "applied_at" | "updated_at">>,
  ): void {
    const current = this.getSetupProposal(id);
    if (!current) return;
    this.db.prepare(`UPDATE task_setup_proposals
      SET status = ?, results_json = ?, applied_by_name = ?, applied_at = ?, updated_at = ? WHERE id = ?`).run(
      patch.status ?? current.status,
      patch.results_json === undefined ? current.results_json : patch.results_json,
      patch.applied_by_name === undefined ? current.applied_by_name : patch.applied_by_name,
      patch.applied_at === undefined ? current.applied_at : patch.applied_at,
      patch.updated_at ?? current.updated_at,
      id,
    );
  }
}