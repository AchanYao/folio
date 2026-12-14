import { mkdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { retainedAcceptanceKeys } from "@shared/acceptance-checklist.js";
import { DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME } from "@shared/default-project.js";
import { HUMAN_ACTOR_NAME } from "@shared/human-identity.js";
import type {
  CommentNotification,
  DispatchState,
  LinkRelation,
  ModelCatalogProvider,
  ModelCatalogSnapshot,
  PaseoSessionFailure,
  RunStatus,
  StageKind,
  StageRunStatus,
  TaskStageStatus,
  TaskStatus,
  TaskPriority,
  TimeoutEscalationMode,
  WorkflowState,
} from "@shared/types.js";
import * as vocab from "@shared/vocab.js";
import { newId } from "./crypto.js";
import { SCHEDULING_SETTING_KEY } from "./scheduling-settings.js";
import {
  listTaskEventRows,
  matchStageWaitEvent,
  maxTaskEventSeq,
  presentTaskEvent,
  redactEventPayload,
  refreshStageWaitStates,
  type TaskEventDto,
  type TaskEventFilter,
  type TaskEventRow,
} from "./domain/task-events.js";
import { HttpError } from "./errors.js";
import {
  logWorkflowTemplateDeleted,
  stripTemplateIdFromRules,
  type TemplateDeleteAudit,
  type TemplateDeleteResult,
  type TemplateReferencePreview,
  type TemplateReferences,
} from "./template-deletion.js";

export type ProjectRow = {
  id: string;
  name: string;
  summary: string;
  default_template_id: string | null;
  default_connection_id: string | null;
  default_cwd: string;
  max_concurrency: number;
  worktree_base: string | null;
  worktree_enabled: number;
  created_at: string;
  updated_at: string;
};

export type TaskRow = {
  id: string;
  project_id: string;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  owner_type: vocab.HumanAgentActorType;
  owner_name: string;
  owner_agent_key: string | null;
  reviewer_name: string;
  next_action: string;
  acceptance_criteria: string;
  acceptance_checklist_revision: number;
  template_id: string | null;
  archive_agent_on_stage_deliver: number;
  archive_workspace_on_workflow_complete: number;
  reuse_stage_agent: number;
  current_stage_id: string | null;
  workflow_state: WorkflowState;
  completed_at: string | null;
  closed_at: string | null;
  closed_by: string | null;
  close_reason: string | null;
  external_ref: string | null;
  external_url: string;
  external_source_id: string | null;
  external_namespace: string | null;
  created_at: string;
  updated_at: string;
  current_run_id: string | null;
  max_rejects: number;
  reject_limit_prompt: string;
  auto_reject_count: number;
  auto_reject_source_stage_id: string | null;
  worktree_enabled: number | null;
  worktree_base: string | null;
  pending_stage_rejection_json?: string | null;
  project_name?: string;
};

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

export type ScheduleRunImportTask = {
  connection_id: string;
  schedule_id: string;
  run_id: string;
  task_id: string;
  created_at: string;
  title: string;
  project_id: string;
  project_name: string;
  status: TaskStatus;
  workflow_state: WorkflowState;
};

export type ConnectionRow = {
  id: string;
  name: string;
  url: string;
  transport: string;
  relay_security: string | null;
  watch_enabled: number;
  inject_folio_mcp: number;
  server_id: string | null;
  endpoint_generation: number;
  created_at: string;
  updated_at: string;
};

export type TokenRow = {
  id: string;
  name: string;
  token_hash: string;
  token_prefix: string;
  scope: "admin";
  can_approve_human_stages: 1;
  created_at: string;
  revoked_at: string | null;
};

const CLIENT_TOKEN_COLUMNS = `
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'admin',
  can_approve_human_stages INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  revoked_at TEXT
`;

type SessionRow = {
  id: string;
  csrf: string;
  created_at: string;
  expires_at: string;
};

export type AssociationRow = {
  id: string;
  task_id: string;
  connection_id: string;
  agent_id: string;
  agent_title: string;
  created_at: string;
};

export type DispatchRow = {
  id: string;
  task_id: string;
  connection_id: string;
  agent_id: string;
  agent_title: string;
  idempotency_key: string;
  message_id: string;
  prompt: string;
  state: DispatchState;
  paseo_status: RunStatus | null;
  last_message: string | null;
  error: string | null;
  allow_interrupt: number;
  created_at: string;
  updated_at: string;
};

type ObservationRow = {
  connection_id: string;
  agent_id: string;
  payload_json: string;
  observed_at: string;
};

type WorkflowPolicyInput = Partial<Pick<WorkflowTemplateRow, "archive_agent_on_stage_deliver" | "archive_workspace_on_workflow_complete" | "reuse_stage_agent">>;

export type WorkflowTemplateRow = {
  id: string;
  name: string;
  description: string;
  catalog_connection_id: string | null;
  max_rejects: number;
  reject_limit_prompt: string;
  archive_agent_on_stage_deliver: number;
  archive_workspace_on_workflow_complete: number;
  reuse_stage_agent: number;
  created_at: string;
  updated_at: string;
};

export type WorkflowStageRow = {
  id: string;
  template_id: string;
  position: number;
  name: string;
  kind: StageKind;
  prompt_template: string;
  connection_id: string | null;
  cwd: string | null;
  provider: string | null;
  mode_id: string | null;
  thinking_option_id: string | null;
  model_candidates_json: string;
  isolate_workspace: number;
  delay_seconds: number | null;
  timeout_seconds: number | null;
  timeout_escalation: TimeoutEscalationMode | null;
  wait_until: string | null;
  wait_until_time: string | null;
  wait_timezone: string | null;
  auto_advance: number;
  default_reject_position: number | null;
  allow_agent_edit_task: number;
  allow_agent_spawn_tasks: number;
  allow_agent_edit_future_stages: number;
  allow_agent_submit_setup_proposal: number;
  max_concurrency: number | null;
  concurrency_key: string | null;
  created_at: string;
  updated_at: string;
};

export type TaskStageRow = {
  id: string;
  task_id: string;
  source_stage_id: string | null;
  position: number;
  name: string;
  kind: StageKind;
  prompt_template: string;
  connection_id: string | null;
  cwd: string | null;
  provider: string | null;
  mode_id: string | null;
  thinking_option_id: string | null;
  model_candidates_json: string;
  isolate_workspace: number;
  delay_seconds: number | null;
  timeout_seconds: number | null;
  timeout_escalation: TimeoutEscalationMode | null;
  wait_until: string | null;
  wait_until_time: string | null;
  wait_timezone: string | null;
  auto_advance: number;
  default_reject_position: number | null;
  allow_agent_edit_task: number;
  allow_agent_spawn_tasks: number;
  allow_agent_edit_future_stages: number;
  allow_agent_submit_setup_proposal: number;
  max_concurrency: number | null;
  concurrency_key: string | null;
  status: TaskStageStatus;
  archived_at: string | null;
  carried_workspace_run_id: string | null;
  previous_agent_stage_id: string | null;
  created_at: string;
  updated_at: string;
};

export type StageRunRow = {
  id: string;
  task_id: string;
  task_stage_id: string;
  attempt: number;
  kind: StageKind;
  status: StageRunStatus;
  connection_id: string | null;
  paseo_agent_id: string | null;
  paseo_agent_title: string | null;
  paseo_workspace_id: string | null;
  paseo_endpoint_generation: number | null;
  workspace_created_by_folio: number;
  workspace_creation_nonce: string | null;
  workspace_creation_cwd: string | null;
  provider: string | null;
  candidate_index: number;
  fallback_history_json: string;
  spawn_nonce: string | null;
  unreconciled_nonce: string | null;
  create_retry_count: number;
  pending_switch_json: string | null;
  rejection_json?: string | null;
  handoff_json?: string | null;
  reuse_dispatch_json?: string | null;
  pending_stage_prompt?: string | null;
  reuse_baseline_json?: string | null;
  agent_token_id?: string | null;
  cwd: string | null;
  wake_at: string | null;
  delivery_summary: string | null;
  delivered_by: string | null;
  last_message: string | null;
  error: string | null;
  workspace_restore_suggested?: number;
  paseo_session_failure?: PaseoSessionFailure | null;
  paseo_runtime_collected?: number;
  paseo_unreachable_at?: string | null;
  paseo_unreachable_reason?: string | null;
  started_at: string;
  finished_at: string | null;
  updated_at: string;
  auto_reject_parked: number;
  usage_json?: string | null;
  timeout_escalated_at?: string | null;
  timeout_snoozed_until?: string | null;
  timeout_escalation_count?: number;
  external_session?: number;
};

export type StageRejection = {
  commentId: string;
  sourceRunId: string | null;
  sourceStageId: string;
  sourceStageName: string;
  actorType: vocab.HumanAgentActorType;
  actorName: string;
  reason: string;
  at: string;
  candidateIndex?: number;
};

export type ModelRespawnHandoff = {
  kind: "model_switch_respawn";
  fromProvider: string;
  toProvider: string;
  fromCandidateIndex: number;
  toCandidateIndex: number;
  reason: string;
  lastMessage: string | null;
  previousAgentId: string | null;
  switchedAt: string;
};

export function isUnreconciledRun(run: StageRunRow | null): boolean {
  return run?.status === "starting" && run.unreconciled_nonce != null && run.unreconciled_nonce === run.spawn_nonce;
}

type RunTokenRow = {
  id: string;
  stage_run_id: string;
  task_id: string;
  token_hash: string;
  actor_name: string;
  created_at: string;
  revoked_at: string | null;
};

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
};

export type TaskShareLinkRow = {
  id: string;
  task_id: string;
  token_hash: string;
  include_comments: number;
  include_workflow: number;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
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

export type TaskLinkRow = {
  id: string;
  source_task_id: string;
  target_task_id: string;
  relation: LinkRelation;
  unlock_stage_id: string | null;
  created_by: string;
  created_at: string;
};

export type EventSourceRow = {
  id: string;
  name: string;
  source_type: string;
  enabled: number;
  default_project_id: string | null;
  default_template_id: string | null;
  auto_start: number;
  routing_rules_json: string;
  created_at: string;
  updated_at: string;
};

export type ExternalEventRow = {
  id: string;
  source_id: string | null;
  source_namespace: string;
  source_type: string;
  external_key: string;
  delivery_id: string | null;
  event_type: string;
  title: string;
  body: string;
  external_url: string;
  author: string;
  labels_json: string;
  payload_json: string;
  task_id: string | null;
  status: vocab.ExternalEventStatus;
  start_status: "not_requested" | "pending" | "skipped_no_template" | "launching" | "started" | "queued" | "failed" | null;
  error: string | null;
  created_at: string;
};

export type WorkflowStageInput = {
  id?: string;
  position: number;
  name: string;
  kind: StageKind;
  prompt_template: string;
  connection_id: string | null;
  cwd: string | null;
  provider: string | null;
  mode_id: string | null;
  thinking_option_id: string | null;
  model_candidates_json: string;
  isolate_workspace: number;
  delay_seconds: number | null;
  timeout_seconds?: number | null;
  timeout_escalation?: TimeoutEscalationMode | null;
  wait_until: string | null;
  wait_until_time: string | null;
  wait_timezone: string | null;
  auto_advance: number;
  default_reject_position: number | null;
  allow_agent_edit_task: number;
  allow_agent_spawn_tasks?: number;
  allow_agent_edit_future_stages: number;
  allow_agent_submit_setup_proposal?: number;
  max_concurrency?: number | null;
  concurrency_key?: string | null;
};

export type StageWaitRow = {
  id: string;
  task_id: string;
  task_stage_id: string;
  stage_run_id: string;
  reason: string;
  status: vocab.StageWaitStatus;
  created_after_seq: number;
  resumed_run_id: string | null;
  created_at: string;
  updated_at: string;
  satisfied_at: string | null;
  canceled_at: string | null;
};

export type StageWaitConditionRow = {
  id: string;
  wait_id: string;
  target_task_id: string;
  target_title: string;
  target_stage_id: string | null;
  event_type: string;
  satisfied_at: string | null;
  event_seq: number | null;
  event_at: string | null;
  summary_json: string | null;
};

export const STAGE_CONFIG_COLUMNS = [
  "name", "kind", "prompt_template", "connection_id", "cwd", "provider", "mode_id", "thinking_option_id",
  "model_candidates_json", "isolate_workspace", "delay_seconds", "wait_until", "wait_until_time", "wait_timezone",
  "timeout_seconds", "timeout_escalation",
  "auto_advance", "default_reject_position", "allow_agent_edit_task", "allow_agent_spawn_tasks",
  "allow_agent_edit_future_stages", "allow_agent_submit_setup_proposal", "max_concurrency", "concurrency_key",
] as const satisfies readonly (keyof WorkflowStageInput & keyof TaskStageRow & keyof WorkflowStageRow)[];

type ProjectInsert = {
  id: string;
  name: string;
  summary: string;
  created_at: string;
  updated_at: string;
  default_template_id?: string | null;
  default_connection_id?: string | null;
  default_cwd?: string;
  max_concurrency?: number;
  worktree_base?: string | null;
  worktree_enabled?: number;
};

type TaskInsert = {
  id: string;
  project_id: string;
  title: string;
  description: string;
  status: TaskStatus;
  owner_type: vocab.HumanAgentActorType;
  owner_name: string;
  owner_agent_key: string | null;
  reviewer_name: string;
  next_action: string;
  acceptance_criteria: string;
  created_at: string;
  updated_at: string;
  completed_at?: string | null;
  template_id?: string | null;
  archive_agent_on_stage_deliver?: number;
  archive_workspace_on_workflow_complete?: number;
  reuse_stage_agent?: number;
  current_stage_id?: string | null;
  workflow_state?: WorkflowState;
  max_rejects?: number;
  reject_limit_prompt?: string;
  external_ref?: string | null;
  external_url?: string;
  external_source_id?: string | null;
  external_namespace?: string | null;
  worktree_enabled?: number | null;
  worktree_base?: string | null;
  priority?: TaskPriority;
};

function sqlInList(values: readonly string[]): string { return values.map((value) => `'${value}'`).join(", "); }

const STAGE_COLUMNS = {
  workflow_stages: `
        id TEXT PRIMARY KEY,
        template_id TEXT NOT NULL REFERENCES workflow_templates(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN (${sqlInList(vocab.STAGE_KINDS)})),
        prompt_template TEXT NOT NULL DEFAULT '',
        connection_id TEXT,
        cwd TEXT,
        provider TEXT,
        mode_id TEXT,
        thinking_option_id TEXT,
        model_candidates_json TEXT NOT NULL DEFAULT '[]',
        isolate_workspace INTEGER NOT NULL DEFAULT 0,
        delay_seconds INTEGER,
        timeout_seconds INTEGER,
        timeout_escalation TEXT,
        wait_until TEXT,
        wait_until_time TEXT,
        wait_timezone TEXT,
        auto_advance INTEGER NOT NULL DEFAULT 1,
        default_reject_position INTEGER,
        allow_agent_edit_task INTEGER NOT NULL DEFAULT 0,
        allow_agent_spawn_tasks INTEGER NOT NULL DEFAULT 0,
        allow_agent_edit_future_stages INTEGER NOT NULL DEFAULT 0,
       allow_agent_submit_setup_proposal INTEGER NOT NULL DEFAULT 0,
        max_concurrency INTEGER,
        concurrency_key TEXT,
        archived_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL`,
  task_stages: `
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        source_stage_id TEXT,
        position INTEGER NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN (${sqlInList(vocab.STAGE_KINDS)})),
        prompt_template TEXT NOT NULL DEFAULT '',
        connection_id TEXT,
        cwd TEXT,
        provider TEXT,
        mode_id TEXT,
        thinking_option_id TEXT,
        model_candidates_json TEXT NOT NULL DEFAULT '[]',
        isolate_workspace INTEGER NOT NULL DEFAULT 0,
        delay_seconds INTEGER,
        timeout_seconds INTEGER,
        timeout_escalation TEXT,
        wait_until TEXT,
        wait_until_time TEXT,
        wait_timezone TEXT,
        auto_advance INTEGER NOT NULL DEFAULT 1,
        default_reject_position INTEGER,
        allow_agent_edit_task INTEGER NOT NULL DEFAULT 0,
        allow_agent_spawn_tasks INTEGER NOT NULL DEFAULT 0,
        allow_agent_edit_future_stages INTEGER NOT NULL DEFAULT 0,
        allow_agent_submit_setup_proposal INTEGER NOT NULL DEFAULT 0,
        max_concurrency INTEGER,
        concurrency_key TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN (${sqlInList(vocab.TASK_STAGE_STATUSES)})),
        archived_at TEXT,
        carried_workspace_run_id TEXT,
        previous_agent_stage_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL`,
  stage_runs: `
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        task_stage_id TEXT NOT NULL REFERENCES task_stages(id) ON DELETE CASCADE,
        attempt INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN (${sqlInList(vocab.STAGE_KINDS)})),
        status TEXT NOT NULL CHECK(status IN (${sqlInList(vocab.STAGE_RUN_STATUSES)})),
        connection_id TEXT,
        paseo_agent_id TEXT,
        paseo_agent_title TEXT,
        paseo_workspace_id TEXT,
        paseo_endpoint_generation INTEGER,
        workspace_created_by_folio INTEGER NOT NULL DEFAULT 0,
        workspace_creation_nonce TEXT,
        workspace_creation_cwd TEXT,
        provider TEXT,
        candidate_index INTEGER NOT NULL DEFAULT 0,
        fallback_history_json TEXT NOT NULL DEFAULT '[]',
        spawn_nonce TEXT,
        unreconciled_nonce TEXT,
        create_retry_count INTEGER NOT NULL DEFAULT 0,
        pending_switch_json TEXT,
        rejection_json TEXT,
        handoff_json TEXT,
        reuse_dispatch_json TEXT,
        pending_stage_prompt TEXT,
        reuse_baseline_json TEXT,
        agent_token_id TEXT,
        usage_json TEXT,
        timeout_escalated_at TEXT,
        timeout_snoozed_until TEXT,
        timeout_escalation_count INTEGER NOT NULL DEFAULT 0,
        cwd TEXT,
        wake_at TEXT,
        delivery_summary TEXT,
        delivered_by TEXT,
        last_message TEXT,
        error TEXT,
        paseo_session_failure TEXT,
        paseo_runtime_collected INTEGER NOT NULL DEFAULT 0,
        workspace_restore_suggested INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        updated_at TEXT NOT NULL,
        auto_reject_parked INTEGER NOT NULL DEFAULT 0,
        external_session INTEGER NOT NULL DEFAULT 0`,
} as const;

const STAGE_INDEXES: Record<"workflow_stages" | "task_stages" | "stage_runs", string[]> = {
  workflow_stages: ["CREATE INDEX IF NOT EXISTS idx_workflow_stages_template ON workflow_stages(template_id, position)"],
  task_stages: ["CREATE INDEX IF NOT EXISTS idx_task_stages_task ON task_stages(task_id, position)"],
  stage_runs: [
    "CREATE INDEX IF NOT EXISTS idx_stage_runs_task ON stage_runs(task_id, started_at)",
    "CREATE INDEX IF NOT EXISTS idx_stage_runs_stage ON stage_runs(task_stage_id, attempt)",
    "CREATE INDEX IF NOT EXISTS idx_stage_runs_timer ON stage_runs(status, wake_at)",
    "CREATE INDEX IF NOT EXISTS idx_stage_runs_open_agent ON stage_runs(connection_id, paseo_endpoint_generation, paseo_agent_id)",
  ],
};

export class DeskStore {
  readonly db: Database.Database;
  private knownSecretSource: () => readonly string[] = () => [];
  private commitLayers: Array<{ events: TaskEventRow[]; readyTaskIds: string[] }> = [];
  private commitListeners = new Set<(batch: { events: TaskEventDto[]; readyTaskIds: string[] }) => void>();

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.pragma("busy_timeout = 3000");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    const apply = this.db.transaction(() => {
      this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        default_template_id TEXT,
        default_connection_id TEXT,
        default_cwd TEXT NOT NULL DEFAULT '',
        max_concurrency INTEGER NOT NULL DEFAULT 0,
        worktree_base TEXT,
        worktree_enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        priority TEXT NOT NULL DEFAULT 'none',
        owner_type TEXT NOT NULL,
        owner_name TEXT NOT NULL,
        owner_agent_key TEXT,
        reviewer_name TEXT NOT NULL,
        next_action TEXT NOT NULL DEFAULT '',
        acceptance_criteria TEXT NOT NULL DEFAULT '',
        acceptance_checklist_revision INTEGER NOT NULL DEFAULT 0,
        template_id TEXT,
        archive_agent_on_stage_deliver INTEGER NOT NULL DEFAULT 0,
        archive_workspace_on_workflow_complete INTEGER NOT NULL DEFAULT 0,
        reuse_stage_agent INTEGER NOT NULL DEFAULT 0,
        current_stage_id TEXT,
        workflow_state TEXT NOT NULL DEFAULT 'idle',
        completed_at TEXT,
        closed_at TEXT,
        closed_by TEXT,
        close_reason TEXT,
        pending_stage_rejection_json TEXT,
        max_rejects INTEGER NOT NULL DEFAULT 3,
        reject_limit_prompt TEXT NOT NULL DEFAULT '',
        external_ref TEXT,
        external_url TEXT NOT NULL DEFAULT '',
        external_source_id TEXT,
        worktree_enabled INTEGER,
        worktree_base TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        label TEXT NOT NULL,
        href TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS activity (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        actor_type TEXT NOT NULL,
        actor_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_activity_task ON activity(task_id, created_at);
      CREATE TABLE IF NOT EXISTS task_evidences (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        task_stage_id TEXT,
        stage_run_id TEXT,
        kind TEXT NOT NULL CHECK(kind IN (${sqlInList(vocab.EVIDENCE_KINDS)})),
        status TEXT NOT NULL CHECK(status IN (${sqlInList(vocab.EVIDENCE_STATUSES)})),
        payload_json TEXT NOT NULL,
        actor_type TEXT NOT NULL CHECK(actor_type IN (${sqlInList(vocab.ACTOR_TYPES)})),
        actor_name TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_task_evidences_task ON task_evidences(task_id, created_at);
      CREATE TABLE IF NOT EXISTS task_evidence_criteria_links (
        evidence_id TEXT NOT NULL REFERENCES task_evidences(id) ON DELETE CASCADE,
        ref_position INTEGER NOT NULL,
        item_key TEXT,
        PRIMARY KEY(evidence_id, ref_position)
      );
      CREATE TABLE IF NOT EXISTS task_acceptance_checks (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        item_key TEXT NOT NULL,
        checked_by TEXT NOT NULL,
        checked_at TEXT NOT NULL,
        PRIMARY KEY(task_id, item_key)
      );
      CREATE TABLE IF NOT EXISTS connections (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        transport TEXT NOT NULL DEFAULT 'direct',
        relay_security TEXT,
        watch_enabled INTEGER NOT NULL DEFAULT 0,
        inject_folio_mcp INTEGER NOT NULL DEFAULT 1,
        server_id TEXT,
        endpoint_generation INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_observations (
        connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        PRIMARY KEY (connection_id, agent_id)
      );
      -- Last redacted model list. providers_json/fetched_at stay null until a fetch succeeds.
      -- issued_seq orders overlapping fetches; source_seq is the success currently stored.
      -- Projects and workspaces are not stored. Endpoint changes delete the row.
      CREATE TABLE IF NOT EXISTS connection_model_catalogs (
        connection_id TEXT PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
        endpoint_generation INTEGER NOT NULL,
        providers_json TEXT,
        fetched_at TEXT,
        source_seq INTEGER NOT NULL DEFAULT 0,
        issued_seq INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS agent_tokens (${CLIENT_TOKEN_COLUMNS});
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        csrf TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS associations (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        connection_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent_title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(task_id, connection_id, agent_id)
      );
      CREATE TABLE IF NOT EXISTS dispatches (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        connection_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent_title TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        message_id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        state TEXT NOT NULL,
        paseo_status TEXT,
        last_message TEXT,
        error TEXT,
        allow_interrupt INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workflow_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        catalog_connection_id TEXT,
        max_rejects INTEGER NOT NULL DEFAULT 3,
        reject_limit_prompt TEXT NOT NULL DEFAULT '',
        archive_agent_on_stage_deliver INTEGER NOT NULL DEFAULT 0,
        archive_workspace_on_workflow_complete INTEGER NOT NULL DEFAULT 0,
        reuse_stage_agent INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workflow_stages (
        ${STAGE_COLUMNS.workflow_stages}
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_stages_template ON workflow_stages(template_id, position);
      CREATE TABLE IF NOT EXISTS task_stages (
        ${STAGE_COLUMNS.task_stages}
      );
      CREATE INDEX IF NOT EXISTS idx_task_stages_task ON task_stages(task_id, position);
      CREATE TABLE IF NOT EXISTS stage_runs (
        ${STAGE_COLUMNS.stage_runs}
      );
      CREATE INDEX IF NOT EXISTS idx_stage_runs_task ON stage_runs(task_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_stage_runs_stage ON stage_runs(task_stage_id, attempt);
      CREATE TABLE IF NOT EXISTS run_tokens (
        id TEXT PRIMARY KEY,
        stage_run_id TEXT NOT NULL REFERENCES stage_runs(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        actor_name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_run_tokens_run ON run_tokens(stage_run_id);
      CREATE TABLE IF NOT EXISTS comments (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        stage_run_id TEXT REFERENCES stage_runs(id) ON DELETE SET NULL,
        actor_type TEXT NOT NULL CHECK(actor_type IN (${sqlInList(vocab.ACTOR_TYPES)})),
        actor_name TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_comments_task ON comments(task_id, created_at);
      CREATE TABLE IF NOT EXISTS task_share_links (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        include_comments INTEGER NOT NULL CHECK(include_comments IN (0, 1)),
        include_workflow INTEGER NOT NULL CHECK(include_workflow IN (0, 1)),
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_task_share_links_task ON task_share_links(task_id, created_at);
      CREATE TABLE IF NOT EXISTS comment_turn_dispatches (
        run_id TEXT NOT NULL REFERENCES stage_runs(id) ON DELETE CASCADE,
        connection_id TEXT NOT NULL,
        endpoint_generation INTEGER NOT NULL,
        agent_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        PRIMARY KEY (run_id, connection_id, endpoint_generation, agent_id, message_id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        stage_run_id TEXT REFERENCES stage_runs(id) ON DELETE SET NULL,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        storage_backend TEXT NOT NULL CHECK(storage_backend IN (${sqlInList(vocab.ATTACHMENT_STORAGE_BACKENDS)})),
        storage_key TEXT NOT NULL,
        uploaded_by_type TEXT NOT NULL CHECK(uploaded_by_type IN (${sqlInList(vocab.HUMAN_AGENT_ACTOR_TYPES)})),
        uploaded_by_name TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_attachments_task ON attachments(task_id, created_at);
      CREATE TABLE IF NOT EXISTS task_links (
        id TEXT PRIMARY KEY,
        source_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        target_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        relation TEXT NOT NULL CHECK(relation IN (${sqlInList(vocab.LINK_RELATIONS)})),
        unlock_stage_id TEXT REFERENCES task_stages(id) ON DELETE SET NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(source_task_id, target_task_id, relation),
        CHECK(source_task_id <> target_task_id)
      );
      CREATE INDEX IF NOT EXISTS idx_task_links_source ON task_links(source_task_id);
      CREATE INDEX IF NOT EXISTS idx_task_links_target ON task_links(target_task_id);
      CREATE TABLE IF NOT EXISTS pending_attachment_deletes (
        id TEXT PRIMARY KEY,
        storage_backend TEXT NOT NULL,
        storage_key TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(storage_backend, storage_key)
      );
      CREATE TABLE IF NOT EXISTS event_sources (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        source_type TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        default_project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        default_template_id TEXT REFERENCES workflow_templates(id) ON DELETE SET NULL,
        auto_start INTEGER NOT NULL DEFAULT 0,
        routing_rules_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS admin_audit_logs (
        id TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        subject_name TEXT NOT NULL,
        actor_type TEXT NOT NULL CHECK(actor_type IN (${sqlInList(vocab.HUMAN_AGENT_ACTOR_TYPES)})),
        actor_name TEXT NOT NULL,
        actor_token_id TEXT,
        entry TEXT NOT NULL CHECK(entry IN (${sqlInList(vocab.ADMIN_AUDIT_ENTRIES)})),
        affected_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS external_events (
        id TEXT PRIMARY KEY,
        source_id TEXT REFERENCES event_sources(id) ON DELETE SET NULL,
        source_type TEXT NOT NULL,
        external_key TEXT NOT NULL,
        delivery_id TEXT,
        event_type TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        external_url TEXT NOT NULL DEFAULT '',
        author TEXT NOT NULL DEFAULT '',
        labels_json TEXT NOT NULL DEFAULT '[]',
        payload_json TEXT NOT NULL DEFAULT '{}',
        task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        status TEXT NOT NULL CHECK(status IN (${sqlInList(vocab.EXTERNAL_EVENT_STATUSES)})),
        error TEXT,
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_external_events_delivery
        ON external_events(source_id, delivery_id) WHERE delivery_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_external_events_key ON external_events(source_type, external_key);
      CREATE TABLE IF NOT EXISTS model_switch_cooldowns (
        provider TEXT PRIMARY KEY,
        failed_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        rule_id TEXT,
        reason TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS model_switch_events (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK(outcome IN (${sqlInList(vocab.MODEL_SWITCH_OUTCOMES)})),
        task_id TEXT,
        stage_name TEXT NOT NULL DEFAULT '',
        from_provider TEXT NOT NULL DEFAULT '',
        to_provider TEXT,
        source TEXT,
        mode TEXT,
        rule_id TEXT,
        rule_name TEXT,
        reason_code TEXT NOT NULL,
        error_excerpt TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_model_switch_events_created ON model_switch_events(created_at, id);
    `);
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS schedule_run_imports (
          connection_id TEXT NOT NULL,
          schedule_id TEXT NOT NULL,
          run_id TEXT NOT NULL,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          created_at TEXT NOT NULL,
          PRIMARY KEY (connection_id, schedule_id, run_id)
        );
      `);
      this.ensureConnectionColumns();
      this.ensureWorkflowColumns();
      this.ensureColumn("comments", "notification_json", "notification_json TEXT");
      this.ensureColumn("comments", "mentions_json", "mentions_json TEXT");
      this.ensureColumn("comments", "notify_submission_id", "notify_submission_id TEXT");
      this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_comments_notify_submission
        ON comments(task_id, notify_submission_id) WHERE notify_submission_id IS NOT NULL`);
      this.ensureColumn("tasks", "completed_at", "completed_at TEXT");
      this.ensureColumn("tasks", "acceptance_checklist_revision", "acceptance_checklist_revision INTEGER NOT NULL DEFAULT 0");
      this.db.exec(`
        UPDATE tasks SET status = 'backlog' WHERE status = 'ready'; UPDATE tasks SET status = 'awaiting_review' WHERE workflow_state = 'waiting_timer' AND status = 'in_progress';
        UPDATE tasks SET completed_at = COALESCE((
          SELECT created_at FROM activity
          WHERE task_id = tasks.id AND kind = 'accepted' ORDER BY rowid DESC LIMIT 1
        ), updated_at)
        WHERE status = 'done' AND completed_at IS NULL
      `);
      this.migrateClientTokens();
      this.backfillLegacyModelCandidates();
      this.archiveOpenBlockers();
      this.dropAllowAgentRejectColumn();
      this.migrateRejectBudget();
      this.migrateSchedulingPolicy();
    });
    apply();
    this.rebuildLegacyStageChecks();
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_stage_runs_timer ON stage_runs(status, wake_at)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_stage_runs_workspace ON stage_runs(connection_id, paseo_workspace_id)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_stage_runs_open_agent ON stage_runs(connection_id, paseo_endpoint_generation, paseo_agent_id)");
    this.convergeOpenStageRuns();
  }

  private migrateClientTokens(): void {
    this.ensureColumn("agent_tokens", "scope", "scope TEXT NOT NULL DEFAULT 'admin'");
    this.ensureColumn("agent_tokens", "can_approve_human_stages", "can_approve_human_stages INTEGER NOT NULL DEFAULT 1");
    this.ensureColumn("tasks", "owner_agent_key", "owner_agent_key TEXT");
    const tokenColumns = this.db.pragma("table_info(agent_tokens)") as Array<{ name: string }>;
    if (tokenColumns.some(({ name }) => name === "agent_key")) {
      // Remove the legacy token key, including any FK, before dropping the identity table.
      this.db.exec(`
        CREATE TABLE agent_tokens_new (${CLIENT_TOKEN_COLUMNS});
        INSERT INTO agent_tokens_new (id, name, token_hash, token_prefix, created_at, revoked_at)
          SELECT id, name, token_hash, token_prefix, created_at, revoked_at FROM agent_tokens;
        DROP TABLE agent_tokens;
        ALTER TABLE agent_tokens_new RENAME TO agent_tokens;
      `);
    } else {
      this.db.exec(`UPDATE agent_tokens SET scope = 'admin', can_approve_human_stages = 1
        WHERE scope IS NOT 'admin' OR can_approve_human_stages IS NOT 1`);
    }
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_identities'").get()) {
      this.db.exec(`UPDATE tasks SET owner_name = COALESCE(
        (SELECT display_name FROM agent_identities WHERE agent_key = tasks.owner_agent_key), owner_name)
        WHERE (owner_type = 'agent' OR owner_agent_key IS NOT NULL) AND TRIM(owner_name) = ''`);
    }
    this.db.exec(`
      UPDATE tasks SET owner_type = 'human', owner_agent_key = NULL
        WHERE owner_type = 'agent' OR owner_agent_key IS NOT NULL;
      DROP TABLE IF EXISTS agent_identities;
    `);
  }

  private rebuildLegacyStageChecks(): void {
    const names = ["workflow_stages", "task_stages", "stage_runs"] as const;
    const stale = names.filter((name) => {
      const row = this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as { sql: string } | undefined;
      return row != null && (!row.sql.includes("'delay'") || row.sql.includes("'agent_auto'"));
    });
    if (stale.length === 0) return;
    this.db.pragma("foreign_keys = OFF");
    try {
      const run = this.db.transaction(() => {
        for (const name of stale) this.rebuildStageTable(name);
        const violations = this.db.pragma("foreign_key_check") as unknown[];
        if (violations.length > 0) {
          throw new Error(`foreign_key_check failed after stage rebuild: ${JSON.stringify(violations)}`);
        }
      });
      run();
    } finally {
      this.db.pragma("foreign_keys = ON");
    }
  }

  private rebuildStageTable(name: "workflow_stages" | "task_stages" | "stage_runs"): void {
    const temp = `${name}_delay_rebuild`;
    this.db.exec(`DROP TABLE IF EXISTS "${temp}"`);
    this.db.exec(`CREATE TABLE "${temp}" (${STAGE_COLUMNS[name]})`);
    const oldCols = new Set(
      (this.db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>).map((column) => column.name),
    );
    const newCols = (this.db.prepare(`PRAGMA table_info("${temp}")`).all() as Array<{ name: string }>).map((column) => column.name);
    const shared = newCols.filter((column) => oldCols.has(column));
    const quoted = (column: string) => `"${column.replaceAll('"', '""')}"`;
    const list = shared.map(quoted).join(", ");
    const selectList = shared.map((column) => {
      const quotedColumn = quoted(column);
      if (column !== "kind") return quotedColumn;
      return `CASE ${quotedColumn} WHEN 'agent_auto' THEN 'agent' WHEN 'agent_human' THEN 'agent' ELSE ${quotedColumn} END`;
    }).join(", ");
    this.db.exec(`INSERT INTO "${temp}" (${list}) SELECT ${selectList} FROM "${name}"`);
    this.db.exec(`DROP TABLE "${name}"`);
    this.db.exec(`ALTER TABLE "${temp}" RENAME TO "${name}"`);
    for (const sql of STAGE_INDEXES[name]) this.db.exec(sql);
  }

  private backfillLegacyModelCandidates(): void {
    for (const table of ["workflow_stages", "task_stages"]) {
      const columns = new Set(
        (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name),
      );
      if (!columns.has("provider") || !columns.has("model_candidates_json")) continue;
      const mode = columns.has("mode_id") ? "mode_id" : "NULL";
      const thinking = columns.has("thinking_option_id") ? "thinking_option_id" : "NULL";
      this.db.exec(`
        UPDATE ${table}
        SET model_candidates_json = json_array(json_object(
          'provider', provider,
          'modeId', ${mode},
          'thinkingOptionId', ${thinking}
        ))
        WHERE provider IS NOT NULL
          AND length(trim(provider)) > 0
          AND (
            model_candidates_json IS NULL
            OR model_candidates_json = '[]'
            OR model_candidates_json = ''
          )
      `);
    }
  }

  private ensureWorkflowColumns(): void {
    this.ensureColumn("projects", "default_template_id", "default_template_id TEXT");
    this.ensureColumn("projects", "default_connection_id", "default_connection_id TEXT");
    this.ensureColumn("projects", "default_cwd", "default_cwd TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("projects", "max_concurrency", "max_concurrency INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("projects", "worktree_base", "worktree_base TEXT");
    this.ensureColumn("projects", "worktree_enabled", "worktree_enabled INTEGER NOT NULL DEFAULT 1");
    this.ensureColumn("tasks", "template_id", "template_id TEXT");
    this.ensureColumn("tasks", "current_stage_id", "current_stage_id TEXT");
    this.ensureColumn("tasks", "workflow_state", "workflow_state TEXT NOT NULL DEFAULT 'idle'");
    this.ensureColumn("tasks", "closed_at", "closed_at TEXT");
    this.ensureColumn("tasks", "closed_by", "closed_by TEXT");
    this.ensureColumn("tasks", "close_reason", "close_reason TEXT");
    this.ensureColumn("tasks", "external_ref", "external_ref TEXT");
    this.ensureColumn("tasks", "external_url", "external_url TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("tasks", "external_source_id", "external_source_id TEXT");
    this.ensureColumn("tasks", "current_run_id", "current_run_id TEXT");
    this.ensureColumn("tasks", "pending_stage_rejection_json", "pending_stage_rejection_json TEXT");
    this.ensureColumn("tasks", "external_namespace", "external_namespace TEXT");
    this.ensureColumn("external_events", "source_namespace", "source_namespace TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("external_events", "start_status", "start_status TEXT");
    this.db.exec(`
      UPDATE external_events
      SET source_namespace = CASE
        WHEN source_id IS NOT NULL AND length(source_id) > 0 THEN 'src:' || source_id
        ELSE 'legacy:' || source_type || ':' || id
      END
      WHERE source_namespace IS NULL OR source_namespace = ''
    `);
    const taskIdentityReady = this.db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'index' AND name = 'idx_tasks_unique_external'").get();
    if (!taskIdentityReady) {
      this.db.exec(`
      UPDATE tasks
      SET external_namespace = 'src:' || external_source_id
      WHERE external_namespace IS NULL
        AND external_source_id IS NOT NULL
        AND length(external_source_id) > 0
      `);
      this.db.exec(`
      UPDATE tasks
      SET external_namespace = 'direct:' || substr(external_ref, 1, instr(external_ref, ':') - 1)
      WHERE external_namespace IS NULL
        AND external_ref IS NOT NULL
        AND instr(external_ref, ':') > 1
        AND (external_source_id IS NULL OR length(external_source_id) = 0)
      `);
    }
    this.releaseDuplicateExternalTasks();
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_external_events_ns_delivery ON external_events(source_namespace, delivery_id) WHERE delivery_id IS NOT NULL");
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_unique_external ON tasks(project_id, external_namespace, external_ref) WHERE external_namespace IS NOT NULL AND external_ref IS NOT NULL");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_project_ext ON tasks(project_id, external_namespace, external_ref)");
    this.ensureColumn("workflow_stages", "model_candidates_json", "model_candidates_json TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("task_stages", "model_candidates_json", "model_candidates_json TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("workflow_stages", "isolate_workspace", "isolate_workspace INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("task_stages", "isolate_workspace", "isolate_workspace INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("stage_runs", "candidate_index", "candidate_index INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("stage_runs", "fallback_history_json", "fallback_history_json TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("stage_runs", "spawn_nonce", "spawn_nonce TEXT");
    this.ensureColumn("stage_runs", "unreconciled_nonce", "unreconciled_nonce TEXT");
    this.ensureColumn("stage_runs", "create_retry_count", "create_retry_count INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("stage_runs", "paseo_unreachable_at", "paseo_unreachable_at TEXT");
    this.ensureColumn("stage_runs", "paseo_unreachable_reason", "paseo_unreachable_reason TEXT");
    this.ensureColumn("stage_runs", "pending_switch_json", "pending_switch_json TEXT");
    this.ensureColumn("stage_runs", "rejection_json", "rejection_json TEXT");
    this.ensureColumn("stage_runs", "handoff_json", "handoff_json TEXT");
    this.ensureColumn("workflow_stages", "delay_seconds", "delay_seconds INTEGER");
    this.ensureColumn("workflow_stages", "wait_until", "wait_until TEXT");
    this.ensureColumn("workflow_stages", "wait_until_time", "wait_until_time TEXT");
    this.ensureColumn("workflow_stages", "wait_timezone", "wait_timezone TEXT");
    this.ensureColumn("task_stages", "delay_seconds", "delay_seconds INTEGER");
    this.ensureColumn("task_stages", "wait_until", "wait_until TEXT");
    this.ensureColumn("task_stages", "wait_until_time", "wait_until_time TEXT");
    this.ensureColumn("task_stages", "wait_timezone", "wait_timezone TEXT");
    this.ensureColumn("stage_runs", "wake_at", "wake_at TEXT");
    this.ensureColumn("workflow_stages", "default_reject_position", "default_reject_position INTEGER");
    this.ensureColumn("task_stages", "default_reject_position", "default_reject_position INTEGER");
    this.ensureColumn("workflow_stages", "allow_agent_edit_task", "allow_agent_edit_task INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("task_stages", "allow_agent_edit_task", "allow_agent_edit_task INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("workflow_stages", "allow_agent_spawn_tasks", "allow_agent_spawn_tasks INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("task_stages", "allow_agent_spawn_tasks", "allow_agent_spawn_tasks INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("workflow_stages", "max_concurrency", "max_concurrency INTEGER");
    this.ensureColumn("task_stages", "max_concurrency", "max_concurrency INTEGER");
    this.ensureColumn("workflow_stages", "concurrency_key", "concurrency_key TEXT");
    this.ensureColumn("task_stages", "concurrency_key", "concurrency_key TEXT");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS task_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL,
        task_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        stage_id TEXT,
        stage_run_id TEXT,
        at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_task_events_task_seq ON task_events(task_id, seq);
      CREATE TABLE IF NOT EXISTS stage_waits (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        task_stage_id TEXT NOT NULL,
        stage_run_id TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK(status IN (${sqlInList(vocab.STAGE_WAIT_STATUSES)})),
        created_after_seq INTEGER NOT NULL,
        resumed_run_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        satisfied_at TEXT,
        canceled_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_stage_waits_task_status ON stage_waits(task_id, status);
      CREATE TABLE IF NOT EXISTS stage_wait_conditions (
        id TEXT PRIMARY KEY,
        wait_id TEXT NOT NULL REFERENCES stage_waits(id) ON DELETE CASCADE,
        target_task_id TEXT NOT NULL,
        target_title TEXT NOT NULL DEFAULT '',
        target_stage_id TEXT,
        event_type TEXT NOT NULL,
        satisfied_at TEXT,
        event_seq INTEGER,
        event_at TEXT,
        summary_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_stage_wait_conditions_target ON stage_wait_conditions(target_task_id, satisfied_at);
      CREATE TABLE IF NOT EXISTS stage_run_children (
        stage_run_id TEXT NOT NULL,
        child_task_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (stage_run_id, child_task_id)
      );
    `);
    this.ensureColumn("stage_wait_conditions", "target_title", "target_title TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("workflow_stages", "allow_agent_edit_future_stages", "allow_agent_edit_future_stages INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("task_stages", "allow_agent_edit_future_stages", "allow_agent_edit_future_stages INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("workflow_stages", "allow_agent_submit_setup_proposal", "allow_agent_submit_setup_proposal INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("task_stages", "allow_agent_submit_setup_proposal", "allow_agent_submit_setup_proposal INTEGER NOT NULL DEFAULT 0");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS task_setup_proposals (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        stage_run_id TEXT REFERENCES stage_runs(id) ON DELETE SET NULL,
        status TEXT NOT NULL CHECK(status IN (${sqlInList(vocab.SETUP_PROPOSAL_STATUSES)})),
        summary TEXT NOT NULL DEFAULT '',
        payload_json TEXT NOT NULL,
        selection_json TEXT,
        results_json TEXT,
        submitted_by_type TEXT NOT NULL,
        submitted_by_name TEXT NOT NULL,
        applied_by_name TEXT,
        applied_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(task_id, revision)
      );
      CREATE INDEX IF NOT EXISTS idx_task_setup_proposals_task ON task_setup_proposals(task_id, revision DESC);
    `);
    this.reconcileInterruptedSetupProposals();
    this.ensureColumn("workflow_stages", "archived_at", "archived_at TEXT");
    this.ensureColumn("task_stages", "archived_at", "archived_at TEXT");
    this.ensureColumn("task_stages", "carried_workspace_run_id", "carried_workspace_run_id TEXT");
    this.ensureColumn("task_stages", "previous_agent_stage_id", "previous_agent_stage_id TEXT");
    this.ensureColumn("tasks", "auto_reject_count", "auto_reject_count INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("tasks", "auto_reject_source_stage_id", "auto_reject_source_stage_id TEXT");
    this.ensureColumn("tasks", "priority", "priority TEXT NOT NULL DEFAULT 'none'");
    this.ensureColumn("stage_runs", "auto_reject_parked", "auto_reject_parked INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("stage_runs", "paseo_workspace_id", "paseo_workspace_id TEXT");
    this.ensureColumn("stage_runs", "paseo_endpoint_generation", "paseo_endpoint_generation INTEGER");
    this.ensureColumn("stage_runs", "workspace_created_by_folio", "workspace_created_by_folio INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("stage_runs", "workspace_creation_nonce", "workspace_creation_nonce TEXT");
    this.ensureColumn("stage_runs", "workspace_restore_suggested", "workspace_restore_suggested INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("stage_runs", "workspace_creation_cwd", "workspace_creation_cwd TEXT");
    this.ensureColumn("stage_runs", "paseo_session_failure", "paseo_session_failure TEXT");
    this.ensureColumn("stage_runs", "paseo_runtime_collected", "paseo_runtime_collected INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("stage_runs", "reuse_dispatch_json", "reuse_dispatch_json TEXT");
    this.ensureColumn("stage_runs", "pending_stage_prompt", "pending_stage_prompt TEXT");
    this.ensureColumn("stage_runs", "reuse_baseline_json", "reuse_baseline_json TEXT");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS stage_prompt_confirmations (
        id INTEGER PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        task_stage_id TEXT NOT NULL,
        stage_run_id TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        endpoint_generation INTEGER NOT NULL,
        agent_id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_stage_prompt_confirmations_lookup
        ON stage_prompt_confirmations(task_id, agent_id, id);
    `);
    const confirmationSql = this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'stage_prompt_confirmations'").get() as { sql: string } | undefined;
    if (confirmationSql && !/REFERENCES\s+tasks\s*\(/i.test(confirmationSql.sql)) {
      this.db.exec(`
        CREATE TABLE stage_prompt_confirmations_fk (
          id INTEGER PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          task_stage_id TEXT NOT NULL,
          stage_run_id TEXT NOT NULL,
          connection_id TEXT NOT NULL,
          endpoint_generation INTEGER NOT NULL,
          agent_id TEXT NOT NULL,
          prompt TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        INSERT INTO stage_prompt_confirmations_fk(
          id, task_id, task_stage_id, stage_run_id, connection_id, endpoint_generation, agent_id, prompt, created_at
        )
        SELECT id, task_id, task_stage_id, stage_run_id, connection_id, endpoint_generation, agent_id, prompt, created_at
        FROM stage_prompt_confirmations
        WHERE EXISTS (SELECT 1 FROM tasks WHERE tasks.id = stage_prompt_confirmations.task_id);
        DROP TABLE stage_prompt_confirmations;
        ALTER TABLE stage_prompt_confirmations_fk RENAME TO stage_prompt_confirmations;
        CREATE INDEX IF NOT EXISTS idx_stage_prompt_confirmations_lookup
          ON stage_prompt_confirmations(task_id, agent_id, id);
      `);
    }
    this.ensureColumn("stage_runs", "agent_token_id", "agent_token_id TEXT");
    this.ensureColumn("stage_runs", "usage_json", "usage_json TEXT");
    this.ensureColumn("stage_runs", "timeout_escalated_at", "timeout_escalated_at TEXT");
    this.ensureColumn("stage_runs", "timeout_snoozed_until", "timeout_snoozed_until TEXT");
    this.ensureColumn("stage_runs", "timeout_escalation_count", "timeout_escalation_count INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("stage_runs", "external_session", "external_session INTEGER NOT NULL DEFAULT 0");
    for (const table of ["workflow_stages", "task_stages"]) {
      this.ensureColumn(table, "timeout_seconds", "timeout_seconds INTEGER");
      this.ensureColumn(table, "timeout_escalation", "timeout_escalation TEXT");
    }
    this.ensureColumn("task_links", "unlock_stage_id", "unlock_stage_id TEXT REFERENCES task_stages(id) ON DELETE SET NULL");
    this.ensureColumn("workflow_templates", "catalog_connection_id", "catalog_connection_id TEXT");
    for (const table of ["workflow_templates", "tasks"]) {
      this.ensureColumn(table, "reject_limit_prompt", "reject_limit_prompt TEXT NOT NULL DEFAULT ''");
      this.ensureColumn(table, "archive_agent_on_stage_deliver", "archive_agent_on_stage_deliver INTEGER NOT NULL DEFAULT 0");
      this.ensureColumn(table, "archive_workspace_on_workflow_complete", "archive_workspace_on_workflow_complete INTEGER NOT NULL DEFAULT 0");
      this.ensureColumn(table, "reuse_stage_agent", "reuse_stage_agent INTEGER NOT NULL DEFAULT 0");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_external_ref ON tasks(external_ref)");
    this.db.exec(`
      UPDATE tasks
      SET current_run_id = (
        SELECT id FROM stage_runs
        WHERE stage_runs.task_id = tasks.id
          AND status IN ('starting', 'running', 'waiting_human', 'waiting_timer', 'awaiting_delivery')
        ORDER BY started_at DESC, id DESC
        LIMIT 1
      )
      WHERE current_run_id IS NULL
        AND EXISTS (
          SELECT 1 FROM stage_runs
          WHERE stage_runs.task_id = tasks.id
            AND status IN ('starting', 'running', 'waiting_human', 'waiting_timer', 'awaiting_delivery')
        )
    `);
    this.ensureTaskWorktreeColumns();
  }

  private ensureTaskWorktreeColumns(): void {
    const columns = this.db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
    const hadEnabled = columns.some((column) => column.name === "worktree_enabled");
    this.ensureColumn("tasks", "worktree_enabled", "worktree_enabled INTEGER");
    this.ensureColumn("tasks", "worktree_base", "worktree_base TEXT");
    if (hadEnabled) return;
    this.db.exec(`
      UPDATE tasks SET worktree_enabled = 1
      WHERE workflow_state != 'idle'
         OR EXISTS (
           SELECT 1 FROM task_stages
           WHERE task_stages.task_id = tasks.id AND task_stages.archived_at IS NULL
         )
    `);
  }

  private convergeOpenStageRuns(): void {
    const open = this.db
      .prepare(
        `SELECT id, task_id FROM stage_runs
         WHERE status IN ('starting', 'running', 'waiting_human', 'waiting_timer', 'awaiting_delivery')
         ORDER BY task_id ASC, started_at DESC, id DESC`,
      )
      .all() as Array<{ id: string; task_id: string }>;
    const seen = new Set<string>();
    const now = new Date().toISOString();
    const keep = this.db.prepare("UPDATE tasks SET current_run_id = ? WHERE id = ?");
    const cancel = this.db.prepare(
      "UPDATE stage_runs SET status = 'canceled', timeout_escalated_at = NULL, timeout_snoozed_until = NULL, finished_at = COALESCE(finished_at, ?), updated_at = ? WHERE id = ?",
    );
    const revoke = this.db.prepare("UPDATE run_tokens SET revoked_at = ? WHERE stage_run_id = ? AND revoked_at IS NULL");
    for (const run of open) {
      if (!seen.has(run.task_id)) {
        seen.add(run.task_id);
        keep.run(run.id, run.task_id);
        continue;
      }
      cancel.run(now, now, run.id);
      revoke.run(now, run.id);
    }
  }

  private ensureColumn(table: string, name: string, definition: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === name)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
    }
  }

  private dropAllowAgentRejectColumn(): void {
    for (const table of ["workflow_stages", "task_stages"]) {
      const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (columns.some((column) => column.name === "allow_agent_reject")) {
        this.db.exec(`ALTER TABLE ${table} DROP COLUMN allow_agent_reject`);
      }
    }
  }

  private migrateRejectBudget(): void {
    for (const [owner, stages, foreignKey] of [
      ["workflow_templates", "workflow_stages", "template_id"],
      ["tasks", "task_stages", "task_id"],
    ]) {
      this.ensureColumn(owner, "max_rejects", "max_rejects INTEGER NOT NULL DEFAULT 3");
      const columns = this.db.prepare(`PRAGMA table_info(${stages})`).all() as Array<{ name: string }>;
      if (!columns.some((column) => column.name === "max_rejects")) continue;
      // The older CHECK constraints (and agent kind aliases) are rebuilt after this transaction.
      this.db.exec(`
        UPDATE ${owner} SET max_rejects = MIN(20, MAX(1, COALESCE((
          SELECT MAX(max_rejects) FROM ${stages}
          WHERE ${stages}.${foreignKey} = ${owner}.id AND kind IN ('agent', 'agent_auto', 'agent_human')
        ), 3)));
        ALTER TABLE ${stages} DROP COLUMN max_rejects;
      `);
    }
    this.db.exec("UPDATE tasks SET auto_reject_source_stage_id = NULL WHERE auto_reject_source_stage_id IS NOT NULL");
  }

  private migrateSchedulingPolicy(): void {
    const columns = this.db.prepare("PRAGMA table_info(projects)").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "scheduling_policy")) return;
    if (this.getSetting(SCHEDULING_SETTING_KEY) === null) {
      const earlier = this.db.prepare("SELECT 1 AS ok FROM projects WHERE scheduling_policy = 'earlier_first' LIMIT 1").get();
      this.setSetting(SCHEDULING_SETTING_KEY, JSON.stringify({
        schedulingPolicy: earlier ? "earlier_first" : "continue_current",
        version: 1,
        updatedAt: new Date().toISOString(),
      }));
    }
    this.db.exec("ALTER TABLE projects DROP COLUMN scheduling_policy");
  }

  private releaseDuplicateExternalTasks(): void {
    const groups = this.db
      .prepare(
        `SELECT project_id, external_namespace, external_ref
         FROM tasks
         WHERE external_namespace IS NOT NULL AND external_ref IS NOT NULL
         GROUP BY project_id, external_namespace, external_ref
         HAVING COUNT(*) > 1`,
      )
      .all() as Array<{ project_id: string; external_namespace: string; external_ref: string }>;
    const list = this.db.prepare(
      `SELECT id FROM tasks
       WHERE project_id = ? AND external_namespace = ? AND external_ref = ?
       ORDER BY updated_at DESC, id DESC`,
    );
    const clear = this.db.prepare("UPDATE tasks SET external_namespace = NULL WHERE id = ?");
    for (const group of groups) {
      const rows = list.all(group.project_id, group.external_namespace, group.external_ref) as Array<{ id: string }>;
      for (const row of rows.slice(1)) clear.run(row.id);
    }
  }

  private ensureConnectionColumns(): void {
    const columns = this.db.prepare("PRAGMA table_info(connections)").all() as Array<{ name: string }>;
    const names = new Set(columns.map((column) => column.name));
    if (!names.has("transport")) {
      this.db.exec("ALTER TABLE connections ADD COLUMN transport TEXT NOT NULL DEFAULT 'direct'");
    }
    if (!names.has("relay_security")) {
      this.db.exec("ALTER TABLE connections ADD COLUMN relay_security TEXT");
    }
    if (!names.has("inject_folio_mcp")) {
      this.db.exec("ALTER TABLE connections ADD COLUMN inject_folio_mcp INTEGER NOT NULL DEFAULT 1");
    }
    this.ensureColumn("connections", "server_id", "server_id TEXT");
    this.ensureColumn("connections", "endpoint_generation", "endpoint_generation INTEGER NOT NULL DEFAULT 0");
  }

  getSetting(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  listProjects(): ProjectRow[] {
    return this.db.prepare("SELECT * FROM projects ORDER BY updated_at DESC").all() as ProjectRow[];
  }

  getProject(id: string): ProjectRow | null {
    return (this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as ProjectRow | undefined) ?? null;
  }

  /** Inserts the default project once. An existing row keeps its name, settings, and timestamps. */
  ensureDefaultProject(): ProjectRow {
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT OR IGNORE INTO projects(
        id, name, summary, default_template_id, default_connection_id, default_cwd,
        max_concurrency, worktree_base, worktree_enabled, created_at, updated_at
      ) VALUES (?, ?, '', NULL, NULL, '', 0, NULL, 1, ?, ?)`,
    ).run(DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME, now, now);
    const row = this.getProject(DEFAULT_PROJECT_ID);
    if (!row) throw new Error("default project missing");
    return row;
  }

  getDefaultProject(): ProjectRow | null {
    return this.getProject(DEFAULT_PROJECT_ID);
  }

  insertProject(row: ProjectInsert): void {
    this.db
     .prepare(
      `INSERT INTO projects(id, name, summary, default_template_id, default_connection_id, default_cwd, max_concurrency, worktree_base, worktree_enabled, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
     )
      .run(
        row.id,
        row.name,
        row.summary,
        row.default_template_id ?? null,
        row.default_connection_id ?? null,
        row.default_cwd ?? "",
        row.max_concurrency ?? 0,
        row.worktree_base ?? null,
        row.worktree_enabled ?? 1,
        row.created_at,
        row.updated_at,
      );
  }

  updateProject(
    id: string,
    patch: {
      name: string;
      summary: string;
      updated_at: string;
      default_template_id?: string | null;
      default_connection_id?: string | null;
      default_cwd?: string;
      max_concurrency?: number;
      worktree_base?: string | null;
      worktree_enabled?: number;
    },
  ): void {
    const current = this.getProject(id);
    if (!current) return;
    this.db
     .prepare(
      `UPDATE projects SET name = ?, summary = ?, default_template_id = ?, default_connection_id = ?, default_cwd = ?, max_concurrency = ?, worktree_base = ?, worktree_enabled = ?, updated_at = ? WHERE id = ?`,
     )
      .run(
        patch.name,
        patch.summary,
        patch.default_template_id === undefined ? current.default_template_id : patch.default_template_id,
        patch.default_connection_id === undefined ? current.default_connection_id : patch.default_connection_id,
        patch.default_cwd === undefined ? current.default_cwd : patch.default_cwd,
        patch.max_concurrency === undefined ? current.max_concurrency : patch.max_concurrency,
        patch.worktree_base === undefined ? current.worktree_base : patch.worktree_base,
        patch.worktree_enabled === undefined ? current.worktree_enabled : patch.worktree_enabled,
        patch.updated_at,
        id,
      );
  }

  touchProject(id: string, updatedAt: string): boolean {
    return this.db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(updatedAt, id).changes === 1;
  }

  deleteProject(id: string): void {
    const tx = this.db.transaction(() => {
      const tasks = this.listTasks({ projectId: id });
      for (const task of tasks) this.enqueuePendingAttachmentDeletes(this.listAttachments(task.id));
      this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
    });
    tx();
  }

  countTasks(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number };
    return row.n;
  }

  listTasks(filter: {
    projectId?: string;
    status?: string;
    workflowState?: WorkflowState;
    q?: string;
    priority?: TaskPriority;
  }): TaskRow[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.projectId) {
      where.push("t.project_id = ?");
      args.push(filter.projectId);
    }
    if (filter.status) {
      where.push("t.status = ?");
      args.push(filter.status);
    }
    if (filter.priority) {
      where.push("t.priority = ?");
      args.push(filter.priority);
    }
    if (filter.workflowState) {
      where.push("t.workflow_state = ?");
      args.push(filter.workflowState);
    }
    if (filter.q) {
      where.push("(t.title LIKE ? OR t.description LIKE ? OR t.next_action LIKE ? OR p.name LIKE ?)");
      const like = `%${filter.q.replace(/[\\%_]/g, "\\$&")}%`;
      args.push(like, like, like, like);
    }
    const sql = `
      SELECT t.*, p.name AS project_name
      FROM tasks t JOIN projects p ON p.id = t.project_id
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY t.updated_at DESC
    `;
    return this.db.prepare(sql).all(...args) as TaskRow[];
  }

  listTasksByTemplate(templateId: string): TaskRow[] {
    return this.db.prepare(
      `SELECT t.*, p.name AS project_name
       FROM tasks t JOIN projects p ON p.id = t.project_id
       WHERE t.template_id = ?
       ORDER BY t.created_at ASC, t.id ASC`,
    ).all(templateId) as TaskRow[];
  }

  getTask(id: string): TaskRow | null {
    return (
      (this.db
        .prepare(
          `SELECT t.*, p.name AS project_name FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.id = ?`,
        )
        .get(id) as TaskRow | undefined) ?? null
    );
  }

  insertTask(row: TaskInsert): void {
    this.db
      .prepare(
        `INSERT INTO tasks(
          id, project_id, title, description, status, priority, owner_type, owner_name, owner_agent_key,
          reviewer_name, next_action, acceptance_criteria, template_id, current_stage_id, workflow_state,
          external_ref, external_url, external_source_id, external_namespace, max_rejects, reject_limit_prompt, created_at, updated_at,
          archive_agent_on_stage_deliver, archive_workspace_on_workflow_complete, reuse_stage_agent, completed_at,
          worktree_enabled, worktree_base
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.project_id,
        row.title,
        row.description,
        row.status,
        row.priority ?? "none",
        row.owner_type,
        row.owner_name,
        row.owner_agent_key,
        row.reviewer_name,
        row.next_action,
        row.acceptance_criteria,
        row.template_id ?? null,
        row.current_stage_id ?? null,
        row.workflow_state ?? "idle",
        row.external_ref ?? null,
        row.external_url ?? "",
        row.external_source_id ?? null,
        row.external_namespace ?? null,
        row.max_rejects ?? 3,
        row.reject_limit_prompt ?? "",
        row.created_at,
        row.updated_at,
        row.archive_agent_on_stage_deliver ?? 0,
        row.archive_workspace_on_workflow_complete ?? 0,
        row.reuse_stage_agent ?? 0,
        row.status === "done" ? row.completed_at ?? null : null,
        row.worktree_enabled ?? null,
        row.worktree_base ?? null,
      );
  }

  getScheduleRunImport(connectionId: string, scheduleId: string, runId: string): ScheduleRunImportTask | null {
    const row = this.scheduleRunImportQuery("AND i.run_id = ?").get(connectionId, scheduleId, runId) as ScheduleRunImportTask | undefined;
    return row ?? null;
  }

  listScheduleRunImports(connectionId: string, scheduleId: string): ScheduleRunImportTask[] {
    return this.scheduleRunImportQuery("").all(connectionId, scheduleId) as ScheduleRunImportTask[];
  }

  insertScheduleRunImport(row: { connection_id: string; schedule_id: string; run_id: string; task_id: string; created_at: string }): void {
    this.db.prepare(
      "INSERT INTO schedule_run_imports(connection_id, schedule_id, run_id, task_id, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(row.connection_id, row.schedule_id, row.run_id, row.task_id, row.created_at);
  }

  private scheduleRunImportQuery(extra: string) {
    return this.db.prepare(
      `SELECT i.connection_id, i.schedule_id, i.run_id, i.task_id, i.created_at,
              t.title, t.project_id, t.status, t.workflow_state, p.name AS project_name
       FROM schedule_run_imports i
       JOIN tasks t ON t.id = i.task_id
       JOIN projects p ON p.id = t.project_id
       WHERE i.connection_id = ? AND i.schedule_id = ? ${extra}`,
    );
  }

  updateTask(id: string, patch: Partial<Omit<TaskRow, "id" | "created_at" | "project_name" | "acceptance_checklist_revision">> & { updated_at: string }): void {
    if (patch.acceptance_criteria !== undefined && !this.db.inTransaction) {
      this.transaction(() => this.updateTask(id, patch));
      return;
    }
    const current = this.getTask(id);
    if (!current) return;
    const next = { ...current, ...patch };
    // A pending rejection belongs only to the queued entry into this stage.
    const waitingToEnter = next.current_run_id === null && next.current_stage_id !== null
      && (next.workflow_state === "waiting_slot" || next.workflow_state === "waiting_dependencies");
    const pendingRejection = patch.pending_stage_rejection_json !== undefined
      ? patch.pending_stage_rejection_json
      : current.current_stage_id === next.current_stage_id ? current.pending_stage_rejection_json : null;
    this.db
      .prepare(
        `UPDATE tasks SET project_id = ?, title = ?, description = ?, status = ?, priority = ?, owner_type = ?, owner_name = ?,
         owner_agent_key = ?, reviewer_name = ?, next_action = ?, acceptance_criteria = ?, template_id = ?, current_stage_id = ?,
         workflow_state = ?, current_run_id = ?, auto_reject_count = ?, auto_reject_source_stage_id = ?, max_rejects = ?, reject_limit_prompt = ?,
         archive_agent_on_stage_deliver = ?, archive_workspace_on_workflow_complete = ?, reuse_stage_agent = ?,
         completed_at = ?, closed_at = ?, closed_by = ?, close_reason = ?, pending_stage_rejection_json = ?,
         worktree_enabled = ?, worktree_base = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        next.project_id,
        next.title,
        next.description,
        next.status,
        next.priority,
        next.owner_type,
        next.owner_name,
        next.owner_agent_key,
        next.reviewer_name,
        next.next_action,
        next.acceptance_criteria,
        next.template_id,
        next.current_stage_id,
        next.workflow_state,
        next.current_run_id ?? null,
        next.auto_reject_count ?? 0,
        next.auto_reject_source_stage_id ?? null,
        next.max_rejects,
        next.reject_limit_prompt,
        next.archive_agent_on_stage_deliver,
        next.archive_workspace_on_workflow_complete,
        next.reuse_stage_agent,
        next.status === "done" ? next.completed_at : null,
        next.closed_at,
        next.closed_by,
        next.close_reason,
        waitingToEnter ? pendingRejection ?? null : null,
        next.worktree_enabled ?? null,
        next.worktree_base ?? null,
        next.updated_at,
        id,
      );
    this.recordTaskChanges(current, next);
    if (current.status === "blocked" && next.status !== "blocked" && this.humanBlockMarked(id)) {
      this.insertActivity({
        id: newId("act"),
        task_id: id,
        actor_type: "system",
        actor_name: "Folio",
        kind: "human_unblocked",
        body: "任务状态已离开受阻。",
        created_at: next.updated_at,
      });
    }
    if (patch.acceptance_criteria !== undefined && next.acceptance_criteria !== current.acceptance_criteria) {
      const checks = this.db.prepare("SELECT item_key, checked_by, checked_at FROM task_acceptance_checks WHERE task_id = ?").all(id) as
        { item_key: string; checked_by: string; checked_at: string }[];
      const evidenceLinks = this.db.prepare(`SELECT 1 FROM task_evidence_criteria_links l
        JOIN task_evidences e ON e.id = l.evidence_id WHERE e.task_id = ? AND l.item_key IS NOT NULL LIMIT 1`).get(id);
      this.resetAcceptanceChecks(id);
      if (checks.length || evidenceLinks) {
        const retained = retainedAcceptanceKeys(current.acceptance_criteria, next.acceptance_criteria);
        if (checks.length) {
          const insert = this.db.prepare("INSERT INTO task_acceptance_checks(task_id, item_key, checked_by, checked_at) VALUES (?, ?, ?, ?)");
          for (const row of checks) {
            const key = retained.get(row.item_key);
            if (key !== undefined) insert.run(id, key, row.checked_by, row.checked_at);
          }
        }
        if (evidenceLinks) {
          // A missing match is detached permanently; it must not revive if the same text is added later.
          this.db.prepare(`UPDATE task_evidence_criteria_links SET item_key = json_extract(?, '$."' || item_key || '"')
            WHERE item_key IS NOT NULL AND evidence_id IN (SELECT id FROM task_evidences WHERE task_id = ?)`)
            .run(JSON.stringify(Object.fromEntries(retained)), id);
        }
      }
    }
  }

  resetAcceptanceChecks(taskId: string): void {
    if (!this.db.inTransaction) {
      this.transaction(() => this.resetAcceptanceChecks(taskId));
      return;
    }
    this.db.prepare("DELETE FROM task_acceptance_checks WHERE task_id = ?").run(taskId);
    this.db.prepare("UPDATE tasks SET acceptance_checklist_revision = acceptance_checklist_revision + 1 WHERE id = ?").run(taskId);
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

  deleteTask(id: string): void {
    const tx = this.db.transaction(() => {
      this.enqueuePendingAttachmentDeletes(this.listAttachments(id));
      this.db.prepare("DELETE FROM stage_prompt_confirmations WHERE task_id = ?").run(id);
      this.db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
    });
    tx();
  }

  listArtifacts(taskId: string): ArtifactRow[] {
    return this.db
      .prepare("SELECT * FROM artifacts WHERE task_id = ? ORDER BY created_at DESC")
      .all(taskId) as ArtifactRow[];
  }

  private archiveOpenBlockers(): void {
    const exists = this.db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'blockers'").get();
    if (!exists) return;
    const rows = this.db.prepare(`
      SELECT body, source, actor_name, task_id
      FROM blockers
      WHERE resolved_at IS NULL
        AND EXISTS (SELECT 1 FROM tasks WHERE tasks.id = blockers.task_id)
      ORDER BY created_at ASC
    `).all() as Array<{ body: string; source: string; actor_name: string; task_id: string }>;
    const now = new Date().toISOString();
    const insert = this.db.prepare(
      "INSERT INTO activity(id, task_id, actor_type, actor_name, kind, body, created_at) VALUES (?, ?, 'system', 'Folio', 'blocker_archived', ?, ?)",
    );
    for (const row of rows) {
      const actorName = row.source === "human" ? HUMAN_ACTOR_NAME : row.actor_name;
      insert.run(newId("act"), row.task_id, `归档未解除阻塞（${row.source}/${actorName}）：${row.body}`, now);
    }
    this.db.exec("DROP TABLE IF EXISTS blockers");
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

  isCurrentWorkflowCompletion(taskId: string, completionId: string): boolean {
    // Acceptance activities are inserted with the completion transaction. Insertion
    // order distinguishes completions even when their timestamps are identical.
    return Boolean(this.db.prepare(`SELECT 1 FROM tasks WHERE id = ? AND status = 'done' AND workflow_state = 'completed'
      AND (SELECT id FROM activity WHERE task_id = tasks.id AND kind = 'accepted' ORDER BY rowid DESC LIMIT 1) = ?`).get(taskId, completionId));
  }

  insertActivity(row: ActivityRow): void {
    this.db
      .prepare(
        "INSERT INTO activity(id, task_id, actor_type, actor_name, kind, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(row.id, row.task_id, row.actor_type, row.actor_name, row.kind, row.body, row.created_at);
  }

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

  reconcileInterruptedSetupProposals(): void {
    const stuck = this.db.prepare("SELECT * FROM task_setup_proposals WHERE status = 'applying'").all() as SetupProposalRow[];
    if (stuck.length === 0) return;
    const now = new Date().toISOString();
    const update = this.db.prepare("UPDATE task_setup_proposals SET status = 'partial_failed', results_json = ?, updated_at = ? WHERE id = ? AND status = 'applying'");
    for (const row of stuck) update.run(JSON.stringify(interruptedSetupResults(row)), now, row.id);
  }

  listConnections(): ConnectionRow[] {
    return this.db.prepare("SELECT * FROM connections ORDER BY created_at ASC").all() as ConnectionRow[];
  }

  getConnection(id: string): ConnectionRow | null {
    return (this.db.prepare("SELECT * FROM connections WHERE id = ?").get(id) as ConnectionRow | undefined) ?? null;
  }

  insertConnection(row: ConnectionRow): void {
    this.db
      .prepare(
        "INSERT INTO connections(id, name, url, transport, relay_security, watch_enabled, inject_folio_mcp, server_id, endpoint_generation, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        row.id,
        row.name,
        row.url,
        row.transport,
        row.relay_security,
        row.watch_enabled,
        row.inject_folio_mcp,
        row.server_id,
        row.endpoint_generation,
        row.created_at,
        row.updated_at,
      );
  }

  updateConnection(
    id: string,
    patch: {
      name?: string;
      url?: string;
      transport?: string;
      relay_security?: string | null;
      watch_enabled?: number;
      inject_folio_mcp?: number;
      server_id?: string | null;
      endpoint_generation?: number;
      updated_at: string;
    },
  ): void {
    const current = this.getConnection(id);
    if (!current) return;
    this.db
      .prepare(
        "UPDATE connections SET name = ?, url = ?, transport = ?, relay_security = ?, watch_enabled = ?, inject_folio_mcp = ?, server_id = ?, endpoint_generation = ?, updated_at = ? WHERE id = ?",
      )
      .run(
        patch.name ?? current.name,
        patch.url ?? current.url,
        patch.transport ?? current.transport,
        patch.relay_security === undefined ? current.relay_security : patch.relay_security,
        patch.watch_enabled ?? current.watch_enabled,
        patch.inject_folio_mcp ?? current.inject_folio_mcp,
        patch.server_id === undefined ? current.server_id : patch.server_id,
        patch.endpoint_generation ?? current.endpoint_generation,
        patch.updated_at,
        id,
      );
  }

  deleteConnection(id: string): void {
    const tx = this.db.transaction(() => {
      this.db.prepare("UPDATE workflow_templates SET catalog_connection_id = NULL WHERE catalog_connection_id = ?").run(id);
      this.db.prepare("DELETE FROM connections WHERE id = ?").run(id);
    });
    tx();
  }

  replaceObservations(connectionId: string, rows: ObservationRow[]): void {
    const tx = this.db.transaction(() => {
      this.db.prepare("DELETE FROM agent_observations WHERE connection_id = ?").run(connectionId);
      const insert = this.db.prepare(
        "INSERT INTO agent_observations(connection_id, agent_id, payload_json, observed_at) VALUES (?, ?, ?, ?)",
      );
      for (const row of rows) insert.run(row.connection_id, row.agent_id, row.payload_json, row.observed_at);
    });
    tx();
  }

  listObservations(connectionId: string): ObservationRow[] {
    return this.db
      .prepare("SELECT * FROM agent_observations WHERE connection_id = ?")
      .all(connectionId) as ObservationRow[];
  }

  getObservation(connectionId: string, agentId: string): ObservationRow | null {
    return (this.db
      .prepare("SELECT * FROM agent_observations WHERE connection_id = ? AND agent_id = ?")
      .get(connectionId, agentId) as ObservationRow | undefined) ?? null;
  }

  clearObservations(connectionId: string): void {
    this.db.prepare("DELETE FROM agent_observations WHERE connection_id = ?").run(connectionId);
  }

  /**
   * Number this fetch before the host call. A later success stores a higher
   * seq and an earlier success must not overwrite it; a later failure stores
   * nothing, so the earlier success can still land.
   */
  reserveModelCatalogFetch(connectionId: string, endpointGeneration: number): number | null {
    return this.transaction(() => {
      const connection = this.getConnection(connectionId);
      if (!connection || connection.endpoint_generation !== endpointGeneration) return null;
      const existing = this.db.prepare(
        "SELECT endpoint_generation FROM connection_model_catalogs WHERE connection_id = ?",
      ).get(connectionId) as { endpoint_generation: number } | undefined;
      if (!existing) {
        this.db.prepare(
          `INSERT INTO connection_model_catalogs(connection_id, endpoint_generation, providers_json, fetched_at, source_seq, issued_seq)
           VALUES (?, ?, NULL, NULL, 0, 0)`,
        ).run(connectionId, endpointGeneration);
      } else if (existing.endpoint_generation !== endpointGeneration) {
        this.db.prepare(
          `UPDATE connection_model_catalogs
           SET endpoint_generation = ?, providers_json = NULL, fetched_at = NULL, source_seq = 0, issued_seq = 0
           WHERE connection_id = ?`,
        ).run(endpointGeneration, connectionId);
      }
      const row = this.db.prepare(
        `UPDATE connection_model_catalogs
         SET issued_seq = issued_seq + 1
         WHERE connection_id = ? AND endpoint_generation = ?
         RETURNING issued_seq`,
      ).get(connectionId, endpointGeneration) as { issued_seq: number } | undefined;
      return row?.issued_seq ?? null;
    });
  }

  saveModelCatalog(input: {
    connectionId: string;
    endpointGeneration: number;
    seq: number;
    providers: ModelCatalogProvider[];
    fetchedAt: string;
  }): boolean {
    return this.transaction(() => {
      const connection = this.getConnection(input.connectionId);
      if (!connection || connection.endpoint_generation !== input.endpointGeneration) return false;
      const info = this.db.prepare(
        `UPDATE connection_model_catalogs
         SET providers_json = ?, fetched_at = ?, source_seq = ?
         WHERE connection_id = ? AND endpoint_generation = ? AND source_seq <= ?`,
      ).run(
        JSON.stringify(input.providers),
        input.fetchedAt,
        input.seq,
        input.connectionId,
        input.endpointGeneration,
        input.seq,
      );
      return info.changes === 1;
    });
  }

  getModelCatalog(connectionId: string): ModelCatalogSnapshot | null {
    const connection = this.getConnection(connectionId);
    if (!connection) return null;
    const row = this.db.prepare(
      "SELECT endpoint_generation, providers_json, fetched_at FROM connection_model_catalogs WHERE connection_id = ?",
    ).get(connectionId) as { endpoint_generation: number; providers_json: string | null; fetched_at: string | null } | undefined;
    if (!row || row.providers_json == null || row.fetched_at == null) return null;
    if (row.endpoint_generation !== connection.endpoint_generation) return null;
    let providers: unknown;
    try {
      providers = JSON.parse(row.providers_json);
    } catch {
      return null;
    }
    if (!Array.isArray(providers)) return null;
    return { providers: providers as ModelCatalogProvider[], fetchedAt: row.fetched_at };
  }

  clearModelCatalog(connectionId: string): void {
    this.db.prepare("DELETE FROM connection_model_catalogs WHERE connection_id = ?").run(connectionId);
  }

  listTokens(): TokenRow[] {
    return this.db.prepare("SELECT * FROM agent_tokens ORDER BY created_at DESC").all() as TokenRow[];
  }

  insertToken(row: TokenRow): void {
    this.db
      .prepare(
        `INSERT INTO agent_tokens(
          id, name, token_hash, token_prefix, scope, can_approve_human_stages, created_at, revoked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.name,
        row.token_hash,
        row.token_prefix,
        row.scope,
        row.can_approve_human_stages,
        row.created_at,
        row.revoked_at,
      );
  }

  revokeToken(id: string, revokedAt: string): void {
    this.db.prepare("UPDATE agent_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(revokedAt, id);
  }

  findTokenByHash(hash: string): TokenRow | null {
    return (
      (this.db.prepare("SELECT * FROM agent_tokens WHERE token_hash = ? AND revoked_at IS NULL").get(hash) as
        | TokenRow
        | undefined) ?? null
    );
  }

  insertSession(row: SessionRow): void {
    this.db
      .prepare("INSERT INTO sessions(id, csrf, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .run(row.id, row.csrf, row.created_at, row.expires_at);
  }

  getSession(id: string): SessionRow | null {
    return (this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | undefined) ?? null;
  }

  deleteSession(id: string): void {
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  }

  listAssociations(taskId: string): AssociationRow[] {
    return this.db
      .prepare("SELECT * FROM associations WHERE task_id = ? ORDER BY created_at DESC")
      .all(taskId) as AssociationRow[];
  }

  getAssociation(taskId: string, connectionId: string, agentId: string): AssociationRow | null {
    return (
      (this.db
        .prepare("SELECT * FROM associations WHERE task_id = ? AND connection_id = ? AND agent_id = ?")
        .get(taskId, connectionId, agentId) as AssociationRow | undefined) ?? null
    );
  }

  insertAssociation(row: AssociationRow): void {
    this.db
      .prepare(
        "INSERT INTO associations(id, task_id, connection_id, agent_id, agent_title, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(row.id, row.task_id, row.connection_id, row.agent_id, row.agent_title, row.created_at);
  }

  deleteAssociation(id: string): void {
    this.db.prepare("DELETE FROM associations WHERE id = ?").run(id);
  }

  getDispatchByKey(key: string): DispatchRow | null {
    return (
      (this.db.prepare("SELECT * FROM dispatches WHERE idempotency_key = ?").get(key) as DispatchRow | undefined) ??
      null
    );
  }

  getDispatch(id: string): DispatchRow | null {
    return (this.db.prepare("SELECT * FROM dispatches WHERE id = ?").get(id) as DispatchRow | undefined) ?? null;
  }

  listDispatches(taskId: string): DispatchRow[] {
    return this.db
      .prepare("SELECT * FROM dispatches WHERE task_id = ? ORDER BY created_at DESC")
      .all(taskId) as DispatchRow[];
  }

  listDispatchesByStates(states: DispatchState[]): DispatchRow[] {
    if (states.length === 0) return [];
    const marks = states.map(() => "?").join(", ");
    return this.db.prepare(`SELECT * FROM dispatches WHERE state IN (${marks})`).all(...states) as DispatchRow[];
  }

  findInflight(taskId: string, agentId: string): DispatchRow | null {
    return (
      (this.db
        .prepare(
          `SELECT * FROM dispatches WHERE task_id = ? AND agent_id = ? AND state IN ('reserved', 'running') ORDER BY created_at DESC LIMIT 1`,
        )
        .get(taskId, agentId) as DispatchRow | undefined) ?? null
    );
  }

  insertDispatch(row: DispatchRow): void {
    this.db
      .prepare(
        `INSERT INTO dispatches(
          id, task_id, connection_id, agent_id, agent_title, idempotency_key, message_id, prompt,
          state, paseo_status, last_message, error, allow_interrupt, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.task_id,
        row.connection_id,
        row.agent_id,
        row.agent_title,
        row.idempotency_key,
        row.message_id,
        row.prompt,
        row.state,
        row.paseo_status,
        row.last_message,
        row.error,
        row.allow_interrupt,
        row.created_at,
        row.updated_at,
      );
  }

  updateDispatch(
    id: string,
    patch: Partial<Pick<DispatchRow, "state" | "paseo_status" | "last_message" | "error" | "allow_interrupt">> & {
      updated_at: string;
    },
  ): void {
    const current = this.getDispatch(id);
    if (!current) return;
    this.db
      .prepare(
        `UPDATE dispatches SET state = ?, paseo_status = ?, last_message = ?, error = ?, allow_interrupt = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        patch.state ?? current.state,
        patch.paseo_status === undefined ? current.paseo_status : patch.paseo_status,
        patch.last_message === undefined ? current.last_message : patch.last_message,
        patch.error === undefined ? current.error : patch.error,
        patch.allow_interrupt ?? current.allow_interrupt,
        patch.updated_at,
        id,
      );
  }

  listWorkflowTemplates(): WorkflowTemplateRow[] {
    return this.db.prepare("SELECT * FROM workflow_templates ORDER BY created_at ASC").all() as WorkflowTemplateRow[];
  }

  getWorkflowTemplate(id: string): WorkflowTemplateRow | null {
    return (this.db.prepare("SELECT * FROM workflow_templates WHERE id = ?").get(id) as WorkflowTemplateRow | undefined) ?? null;
  }

  insertWorkflowTemplate(row: Omit<WorkflowTemplateRow, keyof WorkflowPolicyInput> & WorkflowPolicyInput, stages?: WorkflowStageInput[]): void {
    const tx = this.db.transaction(() => {
      this.db
        .prepare(`INSERT INTO workflow_templates(id, name, description, catalog_connection_id, max_rejects, reject_limit_prompt, created_at, updated_at,
          archive_agent_on_stage_deliver, archive_workspace_on_workflow_complete, reuse_stage_agent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(row.id, row.name, row.description, row.catalog_connection_id, row.max_rejects, row.reject_limit_prompt, row.created_at, row.updated_at,
          row.archive_agent_on_stage_deliver ?? 0, row.archive_workspace_on_workflow_complete ?? 0, row.reuse_stage_agent ?? 0);
      if (stages) this.insertWorkflowStageRows(row.id, stages, row.updated_at);
    });
    tx();
  }

  updateWorkflowTemplate(
    id: string,
    patch: {
      name?: string;
      description?: string;
      catalog_connection_id?: string | null;
      max_rejects?: number;
      reject_limit_prompt?: string;
      updated_at: string;
      stages?: WorkflowStageInput[] | null;
    } & WorkflowPolicyInput,
  ): WorkflowTemplateRow | null {
    let saved: WorkflowTemplateRow | null = null;
    const tx = this.db.transaction(() => {
      const current = this.getWorkflowTemplate(id);
      if (!current) return;
      // A second save, even with identical content within one millisecond, invalidates outstanding previews.
      const previous = Date.parse(current.updated_at);
      const timestamp = Date.parse(patch.updated_at) <= previous ? new Date(previous + 1).toISOString() : patch.updated_at;
      if (patch.stages != null) {
        const retained = new Set<string>();
        const existing = this.listWorkflowStages(id);
        const existingIds = new Set(existing.map((stage) => stage.id));
        for (const stage of patch.stages) {
          if (stage.id === undefined) continue;
          if (!existingIds.has(stage.id) || retained.has(stage.id)) {
            throw new HttpError(400, "bad_stages", "阶段 ID 必须属于当前模板，且不能重复。");
          }
          retained.add(stage.id);
        }
        // Keep tombstones so a deliberate remove/recreate is never mistaken for a legacy ID rotation.
        const remove = this.db.prepare("UPDATE workflow_stages SET archived_at = ? WHERE id = ?");
        for (const stage of existing) if (!retained.has(stage.id)) remove.run(timestamp, stage.id);
        this.insertWorkflowStageRows(id, patch.stages, timestamp, true);
      }
      this.db
        .prepare(`UPDATE workflow_templates SET name = ?, description = ?, catalog_connection_id = ?, max_rejects = ?, reject_limit_prompt = ?, updated_at = ?,
          archive_agent_on_stage_deliver = ?, archive_workspace_on_workflow_complete = ?, reuse_stage_agent = ? WHERE id = ?`)
        .run(
          patch.name === undefined ? current.name : patch.name,
          patch.description === undefined ? current.description : patch.description,
          patch.catalog_connection_id === undefined ? current.catalog_connection_id : patch.catalog_connection_id,
          patch.max_rejects ?? current.max_rejects,
          patch.reject_limit_prompt ?? current.reject_limit_prompt,
          timestamp,
          patch.archive_agent_on_stage_deliver ?? current.archive_agent_on_stage_deliver,
          patch.archive_workspace_on_workflow_complete ?? current.archive_workspace_on_workflow_complete,
          patch.reuse_stage_agent ?? current.reuse_stage_agent,
          id,
        );
      saved = this.getWorkflowTemplate(id);
    });
    tx.immediate();
    return saved;
  }

  previewWorkflowTemplateReferences(id: string): TemplateReferencePreview | null {
    const template = this.getWorkflowTemplate(id);
    if (!template) return null;
    return { template: { id: template.id, name: template.name }, references: this.templateReferences(id) };
  }

  clearProjectDefaultTemplate(templateId: string): void {
    this.db.prepare("UPDATE projects SET default_template_id = NULL WHERE default_template_id = ?").run(templateId);
  }

  // IMMEDIATE so two deletes serialize: the loser sees the row gone and writes no audit.
  deleteWorkflowTemplate(id: string, audit: TemplateDeleteAudit): TemplateDeleteResult | null {
    const tx = this.db.transaction(() => {
      const current = this.getWorkflowTemplate(id);
      if (!current) return;
      const now = new Date().toISOString();
      const references = this.templateReferences(id);
      this.db.prepare("UPDATE projects SET default_template_id = NULL, updated_at = ? WHERE default_template_id = ?").run(now, id);
      this.db.prepare("UPDATE event_sources SET default_template_id = NULL, updated_at = ? WHERE default_template_id = ?").run(now, id);
      const readRules = this.db.prepare("SELECT routing_rules_json FROM event_sources WHERE id = ?");
      const writeRules = this.db.prepare("UPDATE event_sources SET routing_rules_json = ?, updated_at = ? WHERE id = ?");
      for (const source of references.eventSourceRoutingRules) {
        const row = readRules.get(source.id) as { routing_rules_json: string } | undefined;
        if (!row) continue;
        const stripped = stripTemplateIdFromRules(row.routing_rules_json, id);
        if (!stripped) continue;
        writeRules.run(stripped.json, now, source.id);
      }
      this.db.prepare("DELETE FROM workflow_templates WHERE id = ?").run(id);
      const affected = {
        clearedProjects: references.projectDefaults,
        clearedEventSourceDefaults: references.eventSourceDefaults,
        clearedEventSourceRoutingRules: references.eventSourceRoutingRules.map((source) => ({
          id: source.id,
          name: source.name,
          clearedRulesCount: source.matchedRulesCount,
        })),
        unboundPreferenceTaskCount: references.unboundPreferenceTaskCount,
        boundTaskCount: references.boundTaskCount,
      };
      const auditId = newId("aud");
      this.db.prepare(
        `INSERT INTO admin_audit_logs(
          id, action, subject_id, subject_name, actor_type, actor_name, actor_token_id, entry, affected_json, created_at
        ) VALUES (?, 'workflow_template.deleted', ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(auditId, current.id, current.name, audit.actorType, audit.actorName, audit.actorTokenId, audit.entry, JSON.stringify(affected), now);
      return { deleted: { id: current.id, name: current.name }, affected, auditId, createdAt: now };
    });
    const result = tx.immediate() ?? null;
    if (result == null) return null;
    logWorkflowTemplateDeleted({
      auditId: result.auditId,
      templateId: result.deleted.id,
      templateName: result.deleted.name,
      actorType: audit.actorType,
      actorName: audit.actorName,
      actorTokenId: audit.actorTokenId,
      entry: audit.entry,
      affected: result.affected,
      createdAt: result.createdAt,
    });
    return { deleted: result.deleted, affected: result.affected, auditId: result.auditId };
  }

  private templateReferences(id: string): TemplateReferences {
    const projectDefaults = this.db.prepare(
      "SELECT id, name FROM projects WHERE default_template_id = ? ORDER BY id",
    ).all(id) as Array<{ id: string; name: string }>;
    const eventSourceDefaults = this.db.prepare(
      "SELECT id, name FROM event_sources WHERE default_template_id = ? ORDER BY id",
    ).all(id) as Array<{ id: string; name: string }>;
    const sources = this.db.prepare("SELECT id, name, routing_rules_json FROM event_sources ORDER BY id").all() as Array<{
      id: string;
      name: string;
      routing_rules_json: string;
    }>;
    const eventSourceRoutingRules = [];
    for (const source of sources) {
      const stripped = stripTemplateIdFromRules(source.routing_rules_json, id);
      if (!stripped) continue;
      eventSourceRoutingRules.push({ id: source.id, name: source.name, matchedRulesCount: stripped.cleared });
    }
    const unbound = this.db.prepare(
      `SELECT COUNT(*) AS n FROM tasks
       WHERE template_id = ? AND status NOT IN ('done', 'closed')
         AND NOT EXISTS (SELECT 1 FROM task_stages WHERE task_id = tasks.id AND archived_at IS NULL)`,
    ).get(id) as { n: number };
    const bound = this.db.prepare(
      `SELECT COUNT(*) AS n FROM tasks
       WHERE template_id = ?
         AND EXISTS (SELECT 1 FROM task_stages WHERE task_id = tasks.id AND archived_at IS NULL)`,
    ).get(id) as { n: number };
    return {
      projectDefaults,
      eventSourceDefaults,
      eventSourceRoutingRules,
      unboundPreferenceTaskCount: unbound.n,
      boundTaskCount: bound.n,
    };
  }

  listWorkflowStages(templateId: string): WorkflowStageRow[] {
    return this.db
      .prepare("SELECT * FROM workflow_stages WHERE template_id = ? AND archived_at IS NULL ORDER BY position ASC")
      .all(templateId) as WorkflowStageRow[];
  }

  listRemovedWorkflowStageIds(templateId: string): string[] {
    return (this.db.prepare("SELECT id FROM workflow_stages WHERE template_id = ? AND archived_at IS NOT NULL ORDER BY id")
      .all(templateId) as { id: string }[]).map(({ id }) => id);
  }

  insertWorkflowTemplateIfAbsent(row: Omit<WorkflowTemplateRow, keyof WorkflowPolicyInput>, stages: WorkflowStageInput[]): boolean {
    let created = false;
    const tx = this.db.transaction(() => {
      const info = this.db
        .prepare("INSERT OR IGNORE INTO workflow_templates(id, name, description, catalog_connection_id, max_rejects, reject_limit_prompt, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(row.id, row.name, row.description, row.catalog_connection_id, row.max_rejects, row.reject_limit_prompt, row.created_at, row.updated_at);
      if (info.changes !== 1) return;
      this.insertWorkflowStageRows(row.id, stages, row.updated_at);
      created = true;
    });
    tx();
    return created;
  }

  private insertWorkflowStageRows(templateId: string, stages: WorkflowStageInput[], timestamp: string, preserveIds = false): void {
    const columns = ["position", ...STAGE_CONFIG_COLUMNS];
    const insert = this.db.prepare(
      `INSERT INTO workflow_stages(id, template_id, ${columns.join(", ")}, created_at, updated_at)
       VALUES (@id, @templateId, ${columns.map((column) => `@${column}`).join(", ")}, @timestamp, @timestamp)
       ON CONFLICT(id) DO UPDATE SET ${columns.map((column) => `${column} = excluded.${column}`).join(", ")}, updated_at = excluded.updated_at`,
    );
    for (const stage of stages) {
      insert.run({ ...stage, allow_agent_spawn_tasks: stage.allow_agent_spawn_tasks ?? 0, timeout_seconds: stage.timeout_seconds ?? null, timeout_escalation: stage.timeout_escalation ?? null,
        max_concurrency: stage.max_concurrency ?? null, concurrency_key: stage.concurrency_key ?? null,
        allow_agent_submit_setup_proposal: stage.allow_agent_submit_setup_proposal ?? 0,
        id: (preserveIds ? stage.id : undefined) ?? newId("stg"), templateId, timestamp });
    }
  }

  listTaskStages(taskId: string): TaskStageRow[] {
    return this.db.prepare("SELECT * FROM task_stages WHERE task_id = ? AND archived_at IS NULL ORDER BY position ASC").all(taskId) as TaskStageRow[];
  }

  listArchivedTaskStages(taskId: string): TaskStageRow[] {
    return this.db.prepare(`SELECT * FROM task_stages WHERE task_id = ? AND archived_at IS NOT NULL
      AND EXISTS (SELECT 1 FROM stage_runs WHERE task_stage_id = task_stages.id)
      ORDER BY archived_at DESC, position ASC, id ASC`).all(taskId) as TaskStageRow[];
  }

  getTaskStage(id: string): TaskStageRow | null {
    return (this.db.prepare("SELECT * FROM task_stages WHERE id = ?").get(id) as TaskStageRow | undefined) ?? null;
  }

  getActiveTaskStage(id: string): TaskStageRow | null {
    const stage = this.getTaskStage(id);
    return stage?.archived_at === null ? stage : null;
  }

  updateActiveStagePrompt(taskId: string, stageId: string, prompt: string, timestamp: string): void {
    this.db.prepare("UPDATE task_stages SET prompt_template = ?, updated_at = ? WHERE task_id = ? AND id = ? AND archived_at IS NULL")
      .run(prompt, timestamp, taskId, stageId);
  }

  insertTaskWithTemplate(row: TaskInsert, templateId: string | null): void {
    this.transaction(() => {
      this.insertTask(row);
      if (templateId) this.bindTaskTemplate(row.id, templateId, row.updated_at);
    });
  }

  // The caller owns an IMMEDIATE transaction and has checked for an existing snapshot.
  bindTaskTemplate(taskId: string, templateId: string, timestamp: string): void {
    const { template, stages } = this.requireTaskTemplate(templateId);
    this.updateTask(taskId, {
      template_id: template.id,
      max_rejects: template.max_rejects,
      reject_limit_prompt: template.reject_limit_prompt,
      archive_agent_on_stage_deliver: template.archive_agent_on_stage_deliver,
      archive_workspace_on_workflow_complete: template.archive_workspace_on_workflow_complete,
      reuse_stage_agent: template.reuse_stage_agent,
      updated_at: timestamp,
    });
    this.insertTaskStageSnapshot(taskId, stages, timestamp, timestamp);
  }

  // Caller holds the IMMEDIATE transaction. Custom stages stay detached from any template.
  insertCustomTaskStages(taskId: string, stages: WorkflowStageInput[], timestamp: string): void {
    if (!this.db.inTransaction) throw new Error("insertCustomTaskStages requires an open transaction");
    const columns = ["position", ...STAGE_CONFIG_COLUMNS];
    const insert = this.db.prepare(
      `INSERT INTO task_stages(id, task_id, source_stage_id, ${columns.join(", ")}, status, carried_workspace_run_id, previous_agent_stage_id, created_at, updated_at)
       VALUES (@id, @taskId, NULL, ${columns.map((column) => `@${column}`).join(", ")}, 'pending', NULL, NULL, @timestamp, @timestamp)`,
    );
    for (const stage of stages) {
      insert.run({
        ...stage,
        timeout_seconds: stage.timeout_seconds ?? null,
        timeout_escalation: stage.timeout_escalation ?? null,
        max_concurrency: stage.max_concurrency ?? null,
        concurrency_key: stage.concurrency_key ?? null,
        allow_agent_submit_setup_proposal: stage.allow_agent_submit_setup_proposal ?? 0,
        id: newId("tstg"),
        taskId,
        timestamp,
      });
    }
  }

  requireTaskTemplate(id: string): { template: WorkflowTemplateRow; stages: WorkflowStageRow[] } {
    const template = this.getWorkflowTemplate(id);
    if (!template) {
      throw new HttpError(400, "bad_template", "流程模板不存在或已删除，请重新选择。", undefined,
        "The workflow template does not exist or was deleted. Choose another template.");
    }
    const stages = this.listWorkflowStages(id);
    if (!stages.length) {
      throw new HttpError(400, "empty_template", "流程模板没有可用阶段。", undefined, "The workflow template has no available stages.");
    }
    return { template, stages };
  }

  private insertTaskStageSnapshot(
    taskId: string,
    stages: WorkflowStageRow[],
    createdAt: string,
    updatedAt: string,
    delivered = new Map<string, string | null>(),
    previousAgentStages = new Map<string, string>(),
  ): Map<string, string> {
    const columns = ["position", ...STAGE_CONFIG_COLUMNS];
    const insert = this.db.prepare(
      `INSERT INTO task_stages(id, task_id, source_stage_id, ${columns.join(", ")}, status, carried_workspace_run_id, previous_agent_stage_id, created_at, updated_at)
       VALUES (@id, @taskId, @sourceId, ${columns.map((column) => `@${column}`).join(", ")}, @status, @workspaceRunId, @previousAgentStageId, @createdAt, @updatedAt)`,
    );
    const ids = new Map<string, string>();
    for (const stage of stages) {
      const id = newId("tstg");
      insert.run({ ...stage, id, taskId, sourceId: stage.id, createdAt, updatedAt,
        status: delivered.has(stage.id) ? "delivered" : "pending", workspaceRunId: delivered.get(stage.id) ?? null,
        previousAgentStageId: previousAgentStages.get(stage.id) ?? null });
      ids.set(stage.id, id);
    }
    return ids;
  }

  // Caller holds the IMMEDIATE transaction. Does not touch current_run_id or send anything to Paseo.
  writeWorkflowPatch(input: {
    taskId: string;
    timestamp: string;
    updates: { id: string; values: Partial<Record<(typeof STAGE_CONFIG_COLUMNS)[number], string | number | null>> }[];
    archiveIds: string[];
    inserts: {
      id: string;
      source_stage_id: string | null;
      previous_agent_stage_id: string | null;
      position: number;
      values: Record<(typeof STAGE_CONFIG_COLUMNS)[number], string | number | null>;
    }[];
    layout: { id: string; position: number; default_reject_position: number | null }[];
    policy: {
      max_rejects: number;
      reject_limit_prompt: string;
      archive_agent_on_stage_deliver: number;
      archive_workspace_on_workflow_complete: number;
      reuse_stage_agent: number;
    } | null;
  }): void {
    if (!this.db.inTransaction) throw new Error("writeWorkflowPatch requires an open transaction");
    const archive = this.db.prepare("UPDATE task_stages SET archived_at = ?, updated_at = ? WHERE id = ? AND task_id = ? AND archived_at IS NULL");
    for (const id of input.archiveIds) archive.run(input.timestamp, input.timestamp, id, input.taskId);
    for (const update of input.updates) {
      const keys = STAGE_CONFIG_COLUMNS.filter((column) => column !== "default_reject_position" && column !== "kind" && Object.hasOwn(update.values, column));
      if (!keys.length) continue;
      this.db.prepare(`UPDATE task_stages SET ${keys.map((column) => `${column} = ?`).join(", ")}, updated_at = ? WHERE id = ? AND task_id = ? AND archived_at IS NULL`)
        .run(...keys.map((column) => update.values[column]), input.timestamp, update.id, input.taskId);
    }
    const columns = ["position", ...STAGE_CONFIG_COLUMNS];
    const insert = this.db.prepare(
      `INSERT INTO task_stages(id, task_id, source_stage_id, ${columns.join(", ")}, status, carried_workspace_run_id, previous_agent_stage_id, created_at, updated_at)
       VALUES (@id, @taskId, @sourceId, ${columns.map((column) => `@${column}`).join(", ")}, 'pending', NULL, @previousAgentStageId, @timestamp, @timestamp)`,
    );
    for (const row of input.inserts) {
      insert.run({
        ...row.values, id: row.id, taskId: input.taskId, sourceId: row.source_stage_id,
        previousAgentStageId: row.previous_agent_stage_id, position: row.position, timestamp: input.timestamp,
      });
    }
    const place = this.db.prepare("UPDATE task_stages SET position = ?, default_reject_position = ?, updated_at = ? WHERE id = ? AND task_id = ? AND archived_at IS NULL");
    for (const row of input.layout) place.run(row.position, row.default_reject_position, input.timestamp, row.id, input.taskId);
    if (input.policy) this.updateTask(input.taskId, { ...input.policy, updated_at: input.timestamp });
  }

  listStageRuns(taskId: string): StageRunRow[] {
    return this.db.prepare("SELECT * FROM stage_runs WHERE task_id = ? ORDER BY started_at ASC, rowid ASC").all(taskId) as StageRunRow[];
  }

  latestStageAgent(run: StageRunRow): { candidate: StageRunRow; stageIds: string[] } | null {
    return this.boundStageAgent(run.task_id, run.task_stage_id, run.id);
  }

  latestBoundStageAgent(taskId: string, stageId: string): StageRunRow | null {
    return this.boundStageAgent(taskId, stageId)?.candidate ?? null;
  }

  setPendingStagePrompt(id: string, prompt: string): void {
    this.db.prepare("UPDATE stage_runs SET pending_stage_prompt = ? WHERE id = ?").run(prompt, id);
  }

  clearPendingStagePrompt(id: string): void {
    this.db.prepare("UPDATE stage_runs SET pending_stage_prompt = NULL WHERE id = ?").run(id);
  }

  // Appends the frozen snapshot under the session that was actually sent.
  // A later unbind or rebind of that run must not move or erase this record.
  // A missing pending value confirms nothing, including an upgraded run.
  confirmPendingStagePrompt(
    id: string,
    at: string,
    session: { connectionId: string; endpointGeneration: number; agentId: string },
  ): void {
    const run = this.getStageRun(id);
    if (!run || run.pending_stage_prompt == null || !session.agentId || !session.connectionId) return;
    this.db.prepare(`INSERT INTO stage_prompt_confirmations(
      task_id, task_stage_id, stage_run_id, connection_id, endpoint_generation, agent_id, prompt, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      run.task_id, run.task_stage_id, run.id, session.connectionId, session.endpointGeneration,
      session.agentId, run.pending_stage_prompt, at,
    );
    this.db.prepare("UPDATE stage_runs SET pending_stage_prompt = NULL WHERE id = ?").run(id);
  }

  latestConfirmedStagePrompt(input: {
    taskId: string;
    stageIds: readonly string[];
    connectionId: string;
    endpointGeneration: number;
    agentId: string;
  }): string | null {
    if (!input.stageIds.length || !input.agentId) return null;
    const row = this.db.prepare(`SELECT prompt FROM stage_prompt_confirmations
      WHERE task_id = ? AND task_stage_id IN (${input.stageIds.map(() => "?").join(", ")})
        AND connection_id = ? AND endpoint_generation = ? AND agent_id = ?
      ORDER BY id DESC LIMIT 1`)
      .get(input.taskId, ...input.stageIds, input.connectionId, input.endpointGeneration, input.agentId) as { prompt: string } | undefined;
    return row ? row.prompt : null;
  }

  private boundStageAgent(taskId: string, stageId: string, beforeRunId?: string): { candidate: StageRunRow; stageIds: string[] } | null {
    // Follow only links recorded by migration's one-to-one mapping. Same names or reused positions are not identities.
    const stageIds: string[] = [];
    let id: string | null = stageId;
    while (id && !stageIds.includes(id)) {
      const stage = this.getTaskStage(id);
      if (!stage || stage.task_id !== taskId || stage.kind !== "agent") break;
      stageIds.push(id);
      id = stage.previous_agent_stage_id;
    }
    if (!stageIds.length) return null;
    const candidate = this.db.prepare(`SELECT * FROM stage_runs WHERE task_id = ?
      AND task_stage_id IN (${stageIds.map(() => "?").join(", ")}) AND kind = 'agent' AND paseo_agent_id <> ''
      ${beforeRunId === undefined ? "" : "AND rowid < (SELECT rowid FROM stage_runs WHERE id = ?)"}
      ORDER BY started_at DESC, rowid DESC LIMIT 1`)
      .get(taskId, ...stageIds, ...(beforeRunId === undefined ? [] : [beforeRunId])) as StageRunRow | undefined;
    return candidate ? { candidate, stageIds } : null;
  }

  workspaceUsedByOtherTask(taskId: string, connectionId: string, endpointGeneration: number, workspaceId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM stage_runs WHERE connection_id = ? AND paseo_workspace_id = ?
      AND COALESCE(paseo_endpoint_generation, 0) = ? AND task_id <> ? LIMIT 1`).get(connectionId, workspaceId, endpointGeneration, taskId));
  }

  getStageRun(id: string): StageRunRow | null {
    return (this.db.prepare("SELECT * FROM stage_runs WHERE id = ?").get(id) as StageRunRow | undefined) ?? null;
  }

  markExternalSession(id: string): void {
    this.db.prepare("UPDATE stage_runs SET external_session = 1 WHERE id = ?").run(id);
  }

  openStageBindings(connectionId: string, endpointGeneration: number): Array<{
    agentId: string;
    taskId: string;
    taskTitle: string;
    stageId: string;
    stageName: string;
    runId: string;
  }> {
    const rows = this.db.prepare(`SELECT r.id AS run_id, r.paseo_agent_id, r.reuse_dispatch_json, r.task_id,
        t.title AS task_title, r.task_stage_id, s.name AS stage_name
      FROM stage_runs r
      JOIN tasks t ON t.id = r.task_id
      JOIN task_stages s ON s.id = r.task_stage_id
      WHERE r.connection_id = ? AND COALESCE(r.paseo_endpoint_generation, 0) = ?
        AND r.status IN ('starting', 'running', 'waiting_human', 'waiting_timer', 'awaiting_delivery')`).all(connectionId, endpointGeneration) as Array<{
      run_id: string;
      paseo_agent_id: string | null;
      reuse_dispatch_json: string | null;
      task_id: string;
      task_title: string;
      task_stage_id: string;
      stage_name: string;
    }>;
    const bindings = [];
    for (const row of rows) {
      let agentId = row.paseo_agent_id;
      if (!agentId && row.reuse_dispatch_json) {
        try {
          const parsed = JSON.parse(row.reuse_dispatch_json) as { agentId?: unknown };
          agentId = typeof parsed.agentId === "string" ? parsed.agentId : null;
        } catch {
          agentId = null;
        }
      }
      if (!agentId) continue;
      bindings.push({
        agentId,
        taskId: row.task_id,
        taskTitle: row.task_title,
        stageId: row.task_stage_id,
        stageName: row.stage_name,
        runId: row.run_id,
      });
    }
    return bindings;
  }

  insertStageRun(row: Omit<StageRunRow, "workspace_created_by_folio" | "workspace_creation_nonce" | "workspace_creation_cwd" | "create_retry_count">): void {
    this.db
      .prepare(
        `INSERT INTO stage_runs(
          id, task_id, task_stage_id, attempt, kind, status, connection_id, paseo_agent_id, paseo_agent_title,
          paseo_workspace_id, paseo_endpoint_generation, provider, candidate_index, fallback_history_json, spawn_nonce, unreconciled_nonce, pending_switch_json, rejection_json, cwd, wake_at,
          delivery_summary, delivered_by, last_message, error, started_at, finished_at, updated_at, auto_reject_parked
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.task_id,
        row.task_stage_id,
        row.attempt,
        row.kind,
        row.status,
        row.connection_id,
        row.paseo_agent_id,
        row.paseo_agent_title,
        row.paseo_workspace_id,
        row.paseo_endpoint_generation,
        row.provider,
        row.candidate_index,
        row.fallback_history_json,
        row.spawn_nonce,
        row.unreconciled_nonce,
        row.pending_switch_json,
        row.rejection_json ?? null,
        row.cwd,
        row.wake_at,
        row.delivery_summary,
        row.delivered_by,
        row.last_message,
        row.error,
        row.started_at,
        row.finished_at,
        row.updated_at,
        row.auto_reject_parked,
      );
  }

  insertRunToken(row: RunTokenRow): void {
    this.db
      .prepare(
        "INSERT INTO run_tokens(id, stage_run_id, task_id, token_hash, actor_name, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(row.id, row.stage_run_id, row.task_id, row.token_hash, row.actor_name, row.created_at, row.revoked_at);
  }

  findRunTokenByHash(hash: string): RunTokenRow | null {
    return (
      (this.db.prepare("SELECT * FROM run_tokens WHERE token_hash = ? AND revoked_at IS NULL").get(hash) as RunTokenRow | undefined) ??
      null
    );
  }

  getRunToken(id: string): RunTokenRow | null {
    return (this.db.prepare("SELECT * FROM run_tokens WHERE id = ?").get(id) as RunTokenRow | undefined) ?? null;
  }

  rebindRevokedRunToken(id: string, run: StageRunRow, actorName: string): boolean {
    return this.db.prepare(`UPDATE run_tokens SET stage_run_id = ?, actor_name = ?, revoked_at = NULL
      WHERE id = ? AND task_id = ? AND revoked_at IS NOT NULL`).run(run.id, actorName, id, run.task_id).changes === 1;
  }

  findTaskByExternalIdentity(projectId: string, namespace: string, externalRef: string): TaskRow | null {
    return (
      (this.db
        .prepare(
          `SELECT t.*, p.name AS project_name FROM tasks t JOIN projects p ON p.id = t.project_id
           WHERE t.project_id = ? AND t.external_namespace = ? AND t.external_ref = ?
           ORDER BY t.updated_at DESC LIMIT 1`,
        )
        .get(projectId, namespace, externalRef) as TaskRow | undefined) ?? null
    );
  }

  listRunTokens(stageRunId: string): RunTokenRow[] {
    return this.db.prepare("SELECT * FROM run_tokens WHERE stage_run_id = ? ORDER BY created_at ASC").all(stageRunId) as RunTokenRow[];
  }

  revokeRunToken(id: string, revokedAt: string): void {
    this.db.prepare("UPDATE run_tokens SET revoked_at = ? WHERE id = ?").run(revokedAt, id);
  }

  listComments(taskId: string): CommentRow[] {
    return this.db.prepare("SELECT * FROM comments WHERE task_id = ? ORDER BY created_at ASC, rowid ASC").all(taskId) as CommentRow[];
  }

  insertTaskShareLink(row: TaskShareLinkRow): void {
    this.db.prepare(`INSERT INTO task_share_links(
      id, task_id, token_hash, include_comments, include_workflow, expires_at, revoked_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.id, row.task_id, row.token_hash, row.include_comments, row.include_workflow, row.expires_at, row.revoked_at, row.created_at,
    );
  }

  listTaskShareLinks(taskId: string): TaskShareLinkRow[] {
    return this.db.prepare("SELECT * FROM task_share_links WHERE task_id = ? ORDER BY created_at DESC, id DESC").all(taskId) as TaskShareLinkRow[];
  }

  getTaskShareLink(id: string): TaskShareLinkRow | null {
    return (this.db.prepare("SELECT * FROM task_share_links WHERE id = ?").get(id) as TaskShareLinkRow | undefined) ?? null;
  }

  findTaskShareLinkByHash(hash: string): TaskShareLinkRow | null {
    return (this.db.prepare("SELECT * FROM task_share_links WHERE token_hash = ?").get(hash) as TaskShareLinkRow | undefined) ?? null;
  }

  revokeTaskShareLink(id: string, taskId: string, revokedAt: string): boolean {
    return this.db.prepare("UPDATE task_share_links SET revoked_at = ? WHERE id = ? AND task_id = ? AND revoked_at IS NULL")
      .run(revokedAt, id, taskId).changes === 1;
  }

  deleteAllTaskShareLinks(): void {
    this.db.prepare("DELETE FROM task_share_links").run();
  }

  taskHistoryCounts(taskId: string): { commentsTotal: number; runsTotal: number } {
    return this.db.prepare(`SELECT
      (SELECT COUNT(*) FROM comments WHERE task_id = ?) AS commentsTotal,
      (SELECT COUNT(*) FROM stage_runs WHERE task_id = ?) AS runsTotal`).get(taskId, taskId) as { commentsTotal: number; runsTotal: number };
  }

  getComment(id: string): CommentRow | null {
    return (this.db.prepare("SELECT * FROM comments WHERE id = ?").get(id) as CommentRow | undefined) ?? null;
  }

  getCommentBySubmission(taskId: string, submissionId: string): CommentRow | null {
    return (this.db.prepare("SELECT * FROM comments WHERE task_id = ? AND notify_submission_id = ?")
      .get(taskId, submissionId) as CommentRow | undefined) ?? null;
  }

  setCommentNotifications(id: string, notifications: CommentNotification[]): void {
    this.db.prepare("UPDATE comments SET notification_json = ? WHERE id = ?").run(JSON.stringify(notifications), id);
  }

  recordCommentTurnDispatch(run: StageRunRow, messageId: string): void {
    this.db.prepare(`INSERT INTO comment_turn_dispatches (run_id, connection_id, endpoint_generation, agent_id, message_id)
      VALUES (?, ?, ?, ?, ?)`).run(run.id, run.connection_id, run.paseo_endpoint_generation ?? 0, run.paseo_agent_id, messageId);
  }

  removeCommentTurnDispatch(runId: string, messageId: string): void {
    this.db.prepare("DELETE FROM comment_turn_dispatches WHERE run_id = ? AND message_id = ?").run(runId, messageId);
  }

  hasCommentTurnDispatch(run: StageRunRow, messageId?: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM comment_turn_dispatches
      WHERE run_id = ? AND connection_id = ? AND endpoint_generation = ? AND agent_id = ?
      ${messageId === undefined ? "" : "AND message_id = ?"} LIMIT 1`)
      .get(run.id, run.connection_id, run.paseo_endpoint_generation ?? 0, run.paseo_agent_id, ...(messageId === undefined ? [] : [messageId])));
  }

  settleInterruptedCommentNotifications(): void {
    // Nothing resumes these requests. A crash before dispatch is not an unknown delivery.
    this.transaction(() => {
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
    });
  }

  insertComment(row: CommentRow, notifySubmissionId?: string): void {
    this.db
      .prepare(
        `INSERT INTO comments(id, task_id, stage_run_id, actor_type, actor_name, body, created_at, notification_json, notify_submission_id, mentions_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(row.id, row.task_id, row.stage_run_id, row.actor_type, row.actor_name, row.body, row.created_at, row.notification_json ?? null, notifySubmissionId ?? null, row.mentions_json ?? null);
  }

  deleteComment(id: string): void {
    this.db.prepare("DELETE FROM comments WHERE id = ?").run(id);
  }

  updateTaskComment(taskId: string, commentId: string, body: string, activity: ActivityRow): CommentRow | null {
    let saved: CommentRow | null = null;
    const tx = this.db.transaction(() => {
      // The edit form carries only prose, so an edited body no longer has authoritative mention positions.
      const info = this.db.prepare("UPDATE comments SET mentions_json = CASE WHEN body = ? THEN mentions_json ELSE NULL END, body = ? WHERE id = ? AND task_id = ?")
        .run(body, body, commentId, taskId);
      if (info.changes !== 1) return;
      this.insertActivity(activity);
      saved = this.getComment(commentId);
    });
    tx();
    return saved;
  }

  listAttachments(taskId: string, limit = -1): AttachmentRow[] {
    return this.db.prepare("SELECT * FROM attachments WHERE task_id = ? ORDER BY created_at ASC LIMIT ?").all(taskId, limit) as AttachmentRow[];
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

  listTaskLinks(taskId: string): TaskLinkRow[] {
    return this.db
      .prepare("SELECT * FROM task_links WHERE source_task_id = ? OR target_task_id = ? ORDER BY created_at ASC")
      .all(taskId, taskId) as TaskLinkRow[];
  }

  getTaskLink(id: string): TaskLinkRow | null {
    return (this.db.prepare("SELECT * FROM task_links WHERE id = ?").get(id) as TaskLinkRow | undefined) ?? null;
  }

  insertTaskLink(row: TaskLinkRow): void {
    this.db
      .prepare(
        "INSERT INTO task_links(id, source_task_id, target_task_id, relation, unlock_stage_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(row.id, row.source_task_id, row.target_task_id, row.relation, row.unlock_stage_id, row.created_by, row.created_at);
  }

  deleteTaskLink(id: string): void {
    this.db.prepare("DELETE FROM task_links WHERE id = ?").run(id);
  }

  updateOwnedTaskLink(
    taskId: string,
    linkId: string,
    relation: LinkRelation,
    unlockStageId: string | null,
  ): TaskLinkRow | null {
    let saved: TaskLinkRow | null = null;
    const tx = this.db.transaction(() => {
      const current = this.db
        .prepare("SELECT * FROM task_links WHERE id = ? AND (source_task_id = ? OR target_task_id = ?)")
        .get(linkId, taskId, taskId) as TaskLinkRow | undefined;
      if (!current) return;
      if (current.source_task_id === current.target_task_id) {
        throw new HttpError(400, "self_link", "任务不能关联自己。");
      }
      const info = this.db
        .prepare(
          "UPDATE task_links SET relation = ?, unlock_stage_id = ? WHERE id = ? AND (source_task_id = ? OR target_task_id = ?)",
        )
        .run(relation, relation === "blocks" ? unlockStageId : null, linkId, taskId, taskId);
      if (info.changes !== 1) return;
      saved = this.getTaskLink(linkId);
    });
    tx();
    return saved;
  }

  transaction<T>(fn: () => T): T {
    this.commitLayers.push({ events: [], readyTaskIds: [] });
    try {
      const result = this.db.transaction(fn).immediate();
      const layer = this.commitLayers.pop()!;
      const parent = this.commitLayers.at(-1);
      if (parent) {
        parent.events.push(...layer.events);
        for (const taskId of layer.readyTaskIds) {
          if (!parent.readyTaskIds.includes(taskId)) parent.readyTaskIds.push(taskId);
        }
      } else {
        this.flushCommit(layer);
      }
      return result;
    } catch (error) {
      this.commitLayers.pop();
      throw error;
    }
  }

  countRunningTasks(projectId: string, exceptTaskId?: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM tasks t
         LEFT JOIN stage_runs r ON r.id = t.current_run_id
         WHERE t.project_id = ?
           AND (
             t.workflow_state = 'running'
             OR (
               t.workflow_state = 'blocked'
               AND r.id IS NOT NULL
               AND r.status IN ('starting', 'running')
             )
           )
           AND NOT (
             r.id IS NOT NULL
             AND r.status = 'starting'
             AND r.paseo_agent_id IS NULL
             AND r.unreconciled_nonce IS NOT NULL
             AND r.spawn_nonce IS NOT NULL
             AND r.unreconciled_nonce = r.spawn_nonce
           )${exceptTaskId ? " AND t.id <> ?" : ""}`,
      )
      .get(...(exceptTaskId ? [projectId, exceptTaskId] : [projectId])) as { n: number };
    return row.n;
  }

  /** Tasks currently holding a project slot, with the stage that holds it. Same predicate as countRunningTasks. */
  listStageSlotOccupants(projectId: string, exceptTaskId?: string): Array<{
    task_id: string;
    stage_id: string;
    source_stage_id: string | null;
    kind: StageKind;
    max_concurrency: number | null;
    concurrency_key: string | null;
  }> {
    return this.db.prepare(
      `SELECT t.id AS task_id, s.id AS stage_id, s.source_stage_id, s.kind, s.max_concurrency, s.concurrency_key
       FROM tasks t
       JOIN task_stages s ON s.id = t.current_stage_id
       LEFT JOIN stage_runs r ON r.id = t.current_run_id
       WHERE t.project_id = ?
         AND (
           t.workflow_state = 'running'
           OR (
             t.workflow_state = 'blocked'
             AND r.id IS NOT NULL
             AND r.status IN ('starting', 'running')
           )
         )
         AND NOT (
           r.id IS NOT NULL
           AND r.status = 'starting'
           AND r.paseo_agent_id IS NULL
           AND r.unreconciled_nonce IS NOT NULL
           AND r.spawn_nonce IS NOT NULL
           AND r.unreconciled_nonce = r.spawn_nonce
         )${exceptTaskId ? " AND t.id <> ?" : ""}`,
    ).all(...(exceptTaskId ? [projectId, exceptTaskId] : [projectId])) as Array<{
      task_id: string;
      stage_id: string;
      source_stage_id: string | null;
      kind: StageKind;
      max_concurrency: number | null;
      concurrency_key: string | null;
    }>;
  }

  listTasksByWorkflow(projectId: string, workflowState: WorkflowState): TaskRow[] {
    return this.db
      .prepare(
        `SELECT t.*, p.name AS project_name FROM tasks t JOIN projects p ON p.id = t.project_id
         WHERE t.project_id = ? AND t.workflow_state = ? ORDER BY t.created_at ASC, t.id ASC`,
      )
      .all(projectId, workflowState) as TaskRow[];
  }

  listTasksByWorkflowState(workflowState: WorkflowState): TaskRow[] {
    return this.db
      .prepare(
        `SELECT t.*, p.name AS project_name FROM tasks t JOIN projects p ON p.id = t.project_id
         WHERE t.workflow_state = ? ORDER BY t.created_at ASC, t.id ASC`,
      )
      .all(workflowState) as TaskRow[];
  }

  taskHasStages(taskId: string): boolean {
    const row = this.db.prepare("SELECT 1 AS n FROM task_stages WHERE task_id = ? AND archived_at IS NULL LIMIT 1").get(taskId) as { n: number } | undefined;
    return Boolean(row);
  }

  listBlockLinks(): TaskLinkRow[] {
    return this.db.prepare("SELECT * FROM task_links WHERE relation = 'blocks' ORDER BY created_at ASC").all() as TaskLinkRow[];
  }

  maxStageAttempt(taskStageId: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(attempt), 0) AS n FROM stage_runs WHERE task_stage_id = ?")
      .get(taskStageId) as { n: number };
    return row.n;
  }

  updateTaskStage(id: string, patch: Partial<Pick<TaskStageRow, "status">> & { updated_at: string }): void {
    const current = this.getTaskStage(id);
    if (!current) return;
    this.db
      .prepare("UPDATE task_stages SET status = ?, updated_at = ? WHERE id = ?")
      .run(patch.status ?? current.status, patch.updated_at, id);
  }

  resetTaskStagesFrom(taskId: string, position: number, updatedAt: string): void {
    this.db
      .prepare("UPDATE task_stages SET status = 'pending', updated_at = ? WHERE task_id = ? AND position >= ? AND archived_at IS NULL")
      .run(updatedAt, taskId, position);
  }

  patchTaskStagePolicy(
    id: string,
    patch: { allow_agent_edit_task?: number; allow_agent_edit_future_stages?: number; updated_at: string },
  ): void {
    const sets: string[] = [];
    const values: Array<string | number> = [];
    if (patch.allow_agent_edit_task !== undefined) {
      sets.push("allow_agent_edit_task = ?");
      values.push(patch.allow_agent_edit_task);
    }
    if (patch.allow_agent_edit_future_stages !== undefined) {
      sets.push("allow_agent_edit_future_stages = ?");
      values.push(patch.allow_agent_edit_future_stages);
    }
    if (!sets.length) return;
    this.db.prepare(`UPDATE task_stages SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`)
      .run(...values, patch.updated_at, id);
  }

  patchTaskStageEnv(
    id: string,
    patch: {
      connection_id?: string | null;
      cwd?: string | null;
      provider?: string | null;
      mode_id?: string | null;
      thinking_option_id?: string | null;
      model_candidates_json?: string;
      updated_at: string;
    },
  ): void {
    const fields = ["connection_id", "cwd", "provider", "mode_id", "thinking_option_id", "model_candidates_json"] as const;
    const sets: string[] = [];
    const values: Array<string | null> = [];
    for (const field of fields) {
      if (patch[field] !== undefined) {
        sets.push(`${field} = ?`);
        values.push(patch[field] ?? null);
      }
    }
    if (!sets.length) return;
    this.db.prepare(`UPDATE task_stages SET ${sets.join(", ")}, updated_at = ? WHERE id = ? AND archived_at IS NULL`)
      .run(...values, patch.updated_at, id);
  }

  updateStageRun(
    id: string,
    patch: Partial<
      Pick<
        StageRunRow,
        | "status"
        | "paseo_agent_id"
        | "paseo_agent_title"
        | "paseo_workspace_id"
        | "paseo_endpoint_generation"
        | "workspace_created_by_folio"
        | "workspace_creation_nonce"
        | "workspace_creation_cwd"
        | "provider"
        | "candidate_index"
        | "fallback_history_json"
        | "spawn_nonce"
        | "unreconciled_nonce"
        | "create_retry_count"
        | "pending_switch_json"
        | "handoff_json"
        | "reuse_dispatch_json"
        | "reuse_baseline_json"
        | "agent_token_id"
        | "connection_id"
        | "cwd"
        | "delivery_summary"
        | "delivered_by"
        | "last_message"
        | "error"
        | "workspace_restore_suggested"
        | "paseo_session_failure"
        | "paseo_runtime_collected"
        | "paseo_unreachable_at"
        | "paseo_unreachable_reason"
        | "started_at"
        | "finished_at"
        | "auto_reject_parked"
        | "usage_json"
        | "timeout_escalated_at"
        | "timeout_snoozed_until"
        | "timeout_escalation_count"
      >
    > & { updated_at: string },
  ): void {
    const current = this.getStageRun(id);
    if (!current) return;
    const next = { ...current, ...patch };
    if (next.status !== "starting" || next.unreconciled_nonce !== next.spawn_nonce) next.unreconciled_nonce = null;
    if (next.status !== "starting") next.reuse_dispatch_json = null;
    if (next.status !== "running" || next.auto_reject_parked === 1) {
      next.timeout_escalated_at = null;
    }
    // A replacement or resumed Agent can continue under the same run ID and deferral.
    if (next.auto_reject_parked === 1 || next.status === "delivered" || next.status === "rejected" || next.status === "error" || next.status === "canceled") {
      next.timeout_snoozed_until = null;
    }
    if (next.status !== "starting" && next.status !== "running") {
      next.paseo_unreachable_at = null;
      next.paseo_unreachable_reason = null;
    }
    this.db
      .prepare(
        `UPDATE stage_runs SET status = ?, paseo_agent_id = ?, paseo_agent_title = ?, provider = ?, candidate_index = ?,
         fallback_history_json = ?, spawn_nonce = ?, unreconciled_nonce = ?, create_retry_count = ?, pending_switch_json = ?, handoff_json = ?, reuse_dispatch_json = ?, reuse_baseline_json = ?, agent_token_id = ?, connection_id = ?, cwd = ?,
         paseo_workspace_id = ?, paseo_endpoint_generation = ?, delivery_summary = ?, delivered_by = ?, last_message = ?, error = ?, started_at = ?, finished_at = ?, updated_at = ?,
         auto_reject_parked = ?, paseo_unreachable_at = ?, paseo_unreachable_reason = ?, workspace_created_by_folio = ?, workspace_creation_nonce = ?, workspace_creation_cwd = ?, workspace_restore_suggested = ?, paseo_session_failure = ?, paseo_runtime_collected = ?,
         usage_json = ?, timeout_escalated_at = ?, timeout_snoozed_until = ?, timeout_escalation_count = ? WHERE id = ?`,
      )
      .run(
        next.status,
        next.paseo_agent_id,
        next.paseo_agent_title,
        next.provider,
        next.candidate_index,
        next.fallback_history_json,
        next.spawn_nonce,
        next.unreconciled_nonce,
        next.create_retry_count ?? 0,
        next.pending_switch_json,
        next.handoff_json ?? null,
        next.reuse_dispatch_json ?? null,
        next.reuse_baseline_json ?? null,
        next.agent_token_id ?? null,
        next.connection_id,
        next.cwd,
        next.paseo_workspace_id,
        next.paseo_endpoint_generation,
        next.delivery_summary,
        next.delivered_by,
        next.last_message,
        next.error,
        next.started_at,
        next.finished_at,
        next.updated_at,
        next.auto_reject_parked,
        next.paseo_unreachable_at ?? null,
        next.paseo_unreachable_reason ?? null,
        next.workspace_created_by_folio,
        next.workspace_creation_nonce,
        next.workspace_creation_cwd,
        next.workspace_restore_suggested ?? 0,
        next.paseo_session_failure ?? null,
        current.paseo_agent_id === next.paseo_agent_id ? next.paseo_runtime_collected ?? 0 : 0,
        next.usage_json ?? null,
        next.timeout_escalated_at ?? null,
        next.timeout_snoozed_until ?? null,
        next.timeout_escalation_count ?? 0,
        id,
      );
  }

  revokeRunTokens(stageRunId: string, revokedAt: string): void {
    this.db
      .prepare("UPDATE run_tokens SET revoked_at = ? WHERE stage_run_id = ? AND revoked_at IS NULL")
      .run(revokedAt, stageRunId);
  }

  revokeTaskRunTokens(taskId: string, revokedAt: string): void {
    this.db.prepare("UPDATE run_tokens SET revoked_at = ? WHERE task_id = ? AND revoked_at IS NULL").run(revokedAt, taskId);
  }

  activeRunTokens(stageRunId: string): RunTokenRow[] {
    return this.db
      .prepare("SELECT * FROM run_tokens WHERE stage_run_id = ? AND revoked_at IS NULL ORDER BY created_at ASC")
      .all(stageRunId) as RunTokenRow[];
  }

  listStageRunsByStatus(statuses: StageRunRow["status"][]): StageRunRow[] {
    if (statuses.length === 0) return [];
    const marks = statuses.map(() => "?").join(", ");
    return this.db.prepare(`SELECT * FROM stage_runs WHERE status IN (${marks})`).all(...statuses) as StageRunRow[];
  }

  listDueTimerStageRuns(nowIso: string): StageRunRow[] {
    return this.db
      .prepare(
        `SELECT * FROM stage_runs
         WHERE status = 'waiting_timer' AND wake_at IS NOT NULL AND wake_at <= ?
         ORDER BY wake_at ASC, id ASC`,
      )
      .all(nowIso) as StageRunRow[];
  }

  listStageTimeoutCandidates(nowIso: string): StageRunRow[] {
    return this.db.prepare(`SELECT r.* FROM stage_runs r
      JOIN tasks t ON t.current_run_id = r.id AND t.current_stage_id = r.task_stage_id
      JOIN task_stages s ON s.id = r.task_stage_id AND s.kind = 'agent' AND s.archived_at IS NULL
      WHERE r.kind = 'agent' AND r.status = 'running' AND t.workflow_state = 'running'
        AND s.timeout_seconds IS NOT NULL AND r.paseo_unreachable_at IS NULL
        AND r.auto_reject_parked = 0 AND r.timeout_escalated_at IS NULL
        AND (r.timeout_snoozed_until IS NULL OR r.timeout_snoozed_until <= ?)
        AND unixepoch(r.started_at) + s.timeout_seconds <= unixepoch(?)`)
      .all(nowIso, nowIso) as StageRunRow[];
  }

  runningRunForAgent(agentId: string): StageRunRow | null {
    return (
      (this.db
        .prepare("SELECT * FROM stage_runs WHERE paseo_agent_id = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1")
        .get(agentId) as StageRunRow | undefined) ?? null
    );
  }

  currentRunForAgent(connectionId: string, agentId: string): StageRunRow | null {
    return (
      (this.db
        .prepare(
          `SELECT r.* FROM stage_runs r
           JOIN tasks t ON t.id = r.task_id
           WHERE r.connection_id = ? AND r.paseo_agent_id = ? AND t.current_run_id = r.id
             AND r.status IN ('starting', 'running', 'waiting_human', 'waiting_timer', 'awaiting_delivery')
           ORDER BY r.started_at DESC, r.id DESC LIMIT 1`,
        )
        .get(connectionId, agentId) as StageRunRow | undefined) ?? null
    );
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

  listPendingAttachmentDeletes(backend: vocab.AttachmentStorageBackend, limit: number): Array<{ id: string; storage_backend: string; storage_key: string }> {
    return this.db
      .prepare(
        "SELECT id, storage_backend, storage_key FROM pending_attachment_deletes WHERE storage_backend = ? ORDER BY attempts ASC, updated_at ASC, id ASC LIMIT ?",
      )
      .all(backend, limit) as Array<{ id: string; storage_backend: string; storage_key: string }>;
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

  listEventSources(): EventSourceRow[] {
    return this.db.prepare("SELECT * FROM event_sources ORDER BY created_at DESC").all() as EventSourceRow[];
  }

  getEventSource(id: string): EventSourceRow | null {
    return (this.db.prepare("SELECT * FROM event_sources WHERE id = ?").get(id) as EventSourceRow | undefined) ?? null;
  }

  insertEventSource(row: EventSourceRow): void {
    this.db
      .prepare(
        `INSERT INTO event_sources(
          id, name, source_type, enabled, default_project_id, default_template_id, auto_start, routing_rules_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.name,
        row.source_type,
        row.enabled,
        row.default_project_id,
        row.default_template_id,
        row.auto_start,
        row.routing_rules_json,
        row.created_at,
        row.updated_at,
      );
  }

  updateEventSource(row: EventSourceRow): void {
    this.db
      .prepare(
        `UPDATE event_sources SET name = ?, source_type = ?, enabled = ?, default_project_id = ?, default_template_id = ?,
         auto_start = ?, routing_rules_json = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        row.name,
        row.source_type,
        row.enabled,
        row.default_project_id,
        row.default_template_id,
        row.auto_start,
        row.routing_rules_json,
        row.updated_at,
        row.id,
      );
  }

  deleteEventSource(id: string): void {
    this.db.prepare("DELETE FROM event_sources WHERE id = ?").run(id);
  }

  findExternalEventByNamespace(namespace: string, deliveryId: string): ExternalEventRow | null {
    return (
      (this.db
        .prepare(
          "SELECT * FROM external_events WHERE source_namespace = ? AND delivery_id = ? LIMIT 1",
        )
        .get(namespace, deliveryId) as ExternalEventRow | undefined) ?? null
    );
  }

  insertExternalEvent(row: ExternalEventRow): void {
    this.db
      .prepare(
        `INSERT INTO external_events(
          id, source_id, source_namespace, source_type, external_key, delivery_id, event_type, title, body, external_url, author,
          labels_json, payload_json, task_id, status, start_status, error, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.source_id,
        row.source_namespace,
        row.source_type,
        row.external_key,
        row.delivery_id,
        row.event_type,
        row.title,
        row.body,
        row.external_url,
        row.author,
        row.labels_json,
        row.payload_json,
        row.task_id,
        row.status,
        row.start_status,
        row.error,
        row.created_at,
      );
  }

  setExternalEventStart(id: string, startStatus: ExternalEventRow["start_status"], error: string | null): void {
    if (error === null) {
      this.db.prepare("UPDATE external_events SET start_status = ? WHERE id = ?").run(startStatus, id);
      return;
    }
    this.db.prepare("UPDATE external_events SET start_status = ?, error = ? WHERE id = ?").run(startStatus, error, id);
  }

  markLaunchingEventsStarted(taskId: string, startStatus: "started"): void {
    this.db
      .prepare("UPDATE external_events SET start_status = ?, error = NULL WHERE task_id = ? AND start_status = 'launching'")
      .run(startStatus, taskId);
  }

  closePendingExternalStarts(taskId: string): void {
    this.db.prepare(`UPDATE external_events SET start_status = 'failed', error = '任务已关闭。'
      WHERE task_id = ? AND start_status IN ('pending', 'launching')`).run(taskId);
  }

  listPendingExternalStarts(): ExternalEventRow[] {
    return this.db
      .prepare("SELECT * FROM external_events WHERE start_status = 'pending' AND task_id IS NOT NULL ORDER BY created_at ASC, id ASC")
      .all() as ExternalEventRow[];
  }

  listExternalEventsByStart(startStatus: NonNullable<ExternalEventRow["start_status"]>): ExternalEventRow[] {
    return this.db.prepare("SELECT * FROM external_events WHERE start_status = ? ORDER BY created_at ASC, id ASC").all(startStatus) as ExternalEventRow[];
  }

  getExternalEvent(id: string): ExternalEventRow | null {
    return (this.db.prepare("SELECT * FROM external_events WHERE id = ?").get(id) as ExternalEventRow | undefined) ?? null;
  }

  listExternalEvents(filter: { sourceId?: string; status?: string; limit: number }): ExternalEventRow[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.sourceId) {
      where.push("source_id = ?");
      args.push(filter.sourceId);
    }
    if (filter.status) {
      where.push("status = ?");
      args.push(filter.status);
    }
    args.push(filter.limit);
    const sql = `SELECT * FROM external_events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT ?`;
    return this.db.prepare(sql).all(...args) as ExternalEventRow[];
  }

  setKnownSecrets(source: () => readonly string[]): void {
    this.knownSecretSource = source;
  }

  onCommit(listener: (batch: { events: TaskEventDto[]; readyTaskIds: string[] }) => void): () => void {
    this.commitListeners.add(listener);
    return () => {
      this.commitListeners.delete(listener);
    };
  }

  appendTaskEvent(input: {
    type: string;
    taskId: string;
    projectId: string;
    stageId?: string | null;
    stageRunId?: string | null;
    at: string;
    payload?: Record<string, unknown>;
  }): TaskEventDto {
    const payload = redactEventPayload(input.payload ?? {}, this.knownSecretSource());
    const id = newId("evt");
    const row = this.db.prepare(
      `INSERT INTO task_events(id, type, task_id, project_id, stage_id, stage_run_id, at, payload_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq, id, type, task_id, project_id, stage_id, stage_run_id, at, payload_json`,
    ).get(id, input.type, input.taskId, input.projectId, input.stageId ?? null, input.stageRunId ?? null, input.at, JSON.stringify(payload)) as TaskEventRow;
    const ready = matchStageWaitEvent(this.db, row);
    this.noteCommit(row, ready);
    return presentTaskEvent(row);
  }

  listTaskEvents(filter: TaskEventFilter): { events: TaskEventDto[]; nextAfterSeq: number; hasMore: boolean } {
    const { rows, hasMore } = listTaskEventRows(this.db, filter);
    const events = rows.map(presentTaskEvent);
    return { events, nextAfterSeq: events.at(-1)?.seq ?? filter.afterSeq, hasMore };
  }

  maxTaskEventSeq(): number {
    return maxTaskEventSeq(this.db);
  }

  refreshStageWaitStates(at: string): void {
    const ready = refreshStageWaitStates(this.db, at);
    this.noteCommit(null, ready);
  }

  private recordTaskChanges(current: TaskRow, next: TaskRow): void {
    const stageId = next.current_stage_id;
    const stageRunId = next.current_run_id ?? null;
    if (current.status !== next.status) {
      this.appendTaskEvent({
        type: "task.status_changed",
        taskId: next.id,
        projectId: next.project_id,
        stageId,
        stageRunId,
        at: next.updated_at,
        payload: { from: current.status, to: next.status },
      });
    }
    if ((current.workflow_state ?? "idle") !== (next.workflow_state ?? "idle")) {
      this.appendTaskEvent({
        type: "workflow.state_changed",
        taskId: next.id,
        projectId: next.project_id,
        stageId,
        stageRunId,
        at: next.updated_at,
        payload: { from: current.workflow_state ?? "idle", to: next.workflow_state ?? "idle" },
      });
    }
  }

  private noteCommit(event: TaskEventRow | null, readyTaskIds: string[]): void {
    const layer = this.commitLayers.at(-1);
    if (layer) {
      if (event) layer.events.push(event);
      for (const taskId of readyTaskIds) {
        if (!layer.readyTaskIds.includes(taskId)) layer.readyTaskIds.push(taskId);
      }
      return;
    }
    if (this.db.inTransaction) return;
    this.flushCommit({ events: event ? [event] : [], readyTaskIds });
  }

  private flushCommit(layer: { events: TaskEventRow[]; readyTaskIds: string[] }): void {
    if (layer.events.length === 0 && layer.readyTaskIds.length === 0) return;
    const batch = { events: layer.events.map(presentTaskEvent), readyTaskIds: layer.readyTaskIds };
    for (const listener of this.commitListeners) {
      try {
        listener(batch);
      } catch (error) {
        console.error("[folio] commit listener", error instanceof Error ? error.name : "error");
      }
    }
  }

  activeStageWait(taskId: string): StageWaitRow | null {
    return (this.db.prepare("SELECT * FROM stage_waits WHERE task_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1").get(taskId) as StageWaitRow | undefined) ?? null;
  }

  stageWaitConditions(waitId: string): StageWaitConditionRow[] {
    return this.db.prepare("SELECT * FROM stage_wait_conditions WHERE wait_id = ? ORDER BY rowid ASC").all(waitId) as StageWaitConditionRow[];
  }

  stageWaitForRun(runId: string): StageWaitRow | null {
    return (this.db.prepare("SELECT * FROM stage_waits WHERE resumed_run_id = ? ORDER BY satisfied_at DESC LIMIT 1").get(runId) as StageWaitRow | undefined) ?? null;
  }

  insertStageWait(wait: StageWaitRow, conditions: StageWaitConditionRow[]): void {
    this.db.prepare(
      `INSERT INTO stage_waits(id, task_id, task_stage_id, stage_run_id, reason, status, created_after_seq, resumed_run_id, created_at, updated_at, satisfied_at, canceled_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(wait.id, wait.task_id, wait.task_stage_id, wait.stage_run_id, wait.reason, wait.status, wait.created_after_seq, wait.resumed_run_id, wait.created_at, wait.updated_at, wait.satisfied_at, wait.canceled_at);
    const insert = this.db.prepare(
      `INSERT INTO stage_wait_conditions(id, wait_id, target_task_id, target_title, target_stage_id, event_type, satisfied_at, event_seq, event_at, summary_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const condition of conditions) {
      insert.run(condition.id, condition.wait_id, condition.target_task_id, condition.target_title, condition.target_stage_id, condition.event_type, condition.satisfied_at, condition.event_seq, condition.event_at, condition.summary_json);
    }
  }

  markStageWait(id: string, status: StageWaitRow["status"], at: string, resumedRunId?: string | null): void {
    this.db.prepare(
      `UPDATE stage_waits SET status = ?, updated_at = ?,
         satisfied_at = CASE WHEN ? = 'satisfied' THEN ? ELSE satisfied_at END,
         canceled_at = CASE WHEN ? = 'canceled' THEN ? ELSE canceled_at END,
         resumed_run_id = COALESCE(?, resumed_run_id)
       WHERE id = ?`,
    ).run(status, at, status, at, status, at, resumedRunId ?? null, id);
  }

  cancelActiveStageWaits(taskId: string, at: string): void {
    this.db.prepare(
      "UPDATE stage_waits SET status = 'canceled', canceled_at = ?, updated_at = ? WHERE task_id = ? AND status = 'active'",
    ).run(at, at, taskId);
  }

  hasUnsatisfiedStageWait(taskId: string): boolean {
    const row = this.db.prepare(
      `SELECT 1 AS n FROM stage_waits w
       WHERE w.task_id = ? AND w.status = 'active'
         AND EXISTS (SELECT 1 FROM stage_wait_conditions c WHERE c.wait_id = w.id AND c.satisfied_at IS NULL)
       LIMIT 1`,
    ).get(taskId) as { n: number } | undefined;
    return Boolean(row);
  }

  activeWaitFullySatisfied(taskId: string): boolean {
    const wait = this.activeStageWait(taskId);
    if (!wait) return false;
    return !this.hasUnsatisfiedStageWait(taskId);
  }

  listActiveWaitEdges(): Array<{ upstreamId: string; downstreamId: string }> {
    return this.db.prepare(
      `SELECT c.target_task_id AS upstreamId, w.task_id AS downstreamId
       FROM stage_wait_conditions c
       JOIN stage_waits w ON w.id = c.wait_id
       WHERE w.status = 'active' AND c.satisfied_at IS NULL`,
    ).all() as Array<{ upstreamId: string; downstreamId: string }>;
  }

  countRunChildren(stageRunId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM stage_run_children WHERE stage_run_id = ?").get(stageRunId) as { n: number };
    return row.n;
  }

  insertRunChild(stageRunId: string, childTaskId: string, at: string): void {
    this.db.prepare("INSERT INTO stage_run_children(stage_run_id, child_task_id, created_at) VALUES (?, ?, ?)").run(stageRunId, childTaskId, at);
  }

  bindSatisfiedWaitRun(taskId: string, stageId: string, runId: string): void {
    this.db.prepare(
      `UPDATE stage_waits SET resumed_run_id = ?
       WHERE id = (
         SELECT id FROM stage_waits
         WHERE task_id = ? AND task_stage_id = ? AND status = 'satisfied' AND resumed_run_id IS NULL
         ORDER BY satisfied_at DESC LIMIT 1
       )`,
    ).run(runId, taskId, stageId);
  }
}

export const STANDARD_TEMPLATE_ID = "tpl_standard_workflow";
const STANDARD_TEMPLATE_NAME = "标准研发流程";

export function seedStandardWorkflowTemplate(store: DeskStore): { id: string; created: boolean } {
  const now = new Date().toISOString();
  const review = modelPool(["omp/viate/gpt-6.2-sol", "omp/viate/grok-4.7"]);
  const build = modelPool(["omp/viate/grok-4.7", "omp/cursor/grok-4.7", "codex/gpt-6.1-sol"]);
  const created = store.insertWorkflowTemplateIfAbsent(
    {
      id: STANDARD_TEMPLATE_ID,
      name: STANDARD_TEMPLATE_NAME,
      description: "需求澄清、方案设计、开发实现、独立审查、人工验收。",
      catalog_connection_id: null,
      max_rejects: 3,
      reject_limit_prompt: "",
      created_at: now,
      updated_at: now,
    },
    [
      standardStage(0, "需求澄清", "agent", review, null, "先在 Paseo 里和人确认需求口径，达成一致后再交付。"),
      standardStage(1, "方案设计", "agent", build),
      standardStage(2, "开发实现", "agent", build),
      standardStage(3, "独立审查", "agent", review, 2),
      standardStage(4, "人工验收", "human_only", "[]"),
    ],
  );
  return { id: STANDARD_TEMPLATE_ID, created };
}

function modelPool(providers: string[]): string {
  return JSON.stringify(providers.map((provider) => ({ provider, modeId: null, thinkingOptionId: null })));
}

function standardStage(
  position: number,
  name: string,
  kind: StageKind,
  modelCandidatesJson: string,
  defaultRejectPosition: number | null = null,
  promptTemplate = "",
): WorkflowStageInput {
  const parsed = JSON.parse(modelCandidatesJson) as Array<{ provider?: string }>;
  return {
    position,
    name,
    kind,
    prompt_template: promptTemplate,
    connection_id: null,
    cwd: null,
    provider: parsed[0]?.provider ?? null,
    mode_id: null,
    thinking_option_id: null,
    model_candidates_json: modelCandidatesJson,
    isolate_workspace: 0,
    delay_seconds: null,
    wait_until: null,
    wait_until_time: null,
    wait_timezone: null,
    auto_advance: 1,
    default_reject_position: defaultRejectPosition,
    allow_agent_edit_task: 0,
    allow_agent_spawn_tasks: 0,
    allow_agent_edit_future_stages: 0,
  };
}

type SetupInterruptItem = {
  key: string;
  status: string;
  errorCode?: string | null;
  errorMessage?: string | null;
  binding?: { status: string; errorCode?: string | null; errorMessage?: string | null };
};

function interruptedSetupResults(row: SetupProposalRow): { templates: SetupInterruptItem[]; projects: SetupInterruptItem[] } {
  const payload = JSON.parse(row.payload_json) as { templates?: Array<{ key: string }>; projects?: Array<{ key: string }> };
  const selection = row.selection_json
    ? JSON.parse(row.selection_json) as { templateKeys?: string[]; projectKeys?: string[] }
    : null;
  const current = row.results_json
    ? JSON.parse(row.results_json) as { templates?: SetupInterruptItem[]; projects?: SetupInterruptItem[] }
    : null;
  const selectedTemplates = selection?.templateKeys ?? payload.templates?.map((item) => item.key) ?? [];
  const selectedProjects = selection?.projectKeys ?? payload.projects?.map((item) => item.key) ?? [];
  const templates: SetupInterruptItem[] = current?.templates ?? (payload.templates ?? []).map((item) => ({
    key: item.key,
    status: selectedTemplates.includes(item.key) ? "pending" : "unselected",
  }));
  const projects: SetupInterruptItem[] = current?.projects ?? (payload.projects ?? []).map((item) => ({
    key: item.key,
    status: selectedProjects.includes(item.key) ? "pending" : "unselected",
  }));
  for (const item of [...templates, ...projects]) {
    if (item.status === "pending") {
      item.status = "failed";
      item.errorCode = "interrupted";
      item.errorMessage = "服务重启中断了创建过程，可点击重试继续";
    }
    if (item.binding?.status === "pending") {
      item.binding = {
        status: "failed",
        errorCode: "interrupted",
        errorMessage: "服务重启中断了创建过程，可点击重试继续",
      };
    }
  }
  return { templates, projects };
}
