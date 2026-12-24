/**
 * FROZEN BASELINE SCHEMA (historical 001 baseline).
 * Do NOT add new tables, columns, or indexes here — including STAGE_COLUMNS,
 * STAGE_INDEXES, or applyBaseSchema. Put every new schema change in a standalone
 * timestamped migration file (YYYYMMDDHHMMSS-<slug>.ts) under this directory.
 */
import type Database from "better-sqlite3";
import { OUTBOUND_WEBHOOK_DELIVERY_STATUSES } from "@shared/dto/outbound-webhooks.js";
import * as vocab from "@shared/vocab.js";
import { sqlInList } from "./helpers.js";

export const CLIENT_TOKEN_COLUMNS = `
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'admin',
  can_approve_human_stages INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  revoked_at TEXT
`;

export const STAGE_COLUMNS = {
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
        allow_agent_dispatch INTEGER NOT NULL DEFAULT 0,
        max_concurrency INTEGER,
        concurrency_key TEXT,
        role_id TEXT,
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
        allow_agent_dispatch INTEGER NOT NULL DEFAULT 0,
        max_concurrency INTEGER,
        concurrency_key TEXT,
        role_id TEXT,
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
        pending_body_hash TEXT,
        reused_body_hash TEXT,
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
        external_session INTEGER NOT NULL DEFAULT 0,
        role_id TEXT,
        role_name TEXT,
        role_version INTEGER,
        role_prompt_hash TEXT,
        role_prompt_delivery TEXT`,
} as const;

export const STAGE_INDEXES: Record<"workflow_stages" | "task_stages" | "stage_runs", string[]> = {
  workflow_stages: [
    "CREATE INDEX IF NOT EXISTS idx_workflow_stages_template ON workflow_stages(template_id, position)",
    "CREATE INDEX IF NOT EXISTS idx_workflow_stages_role ON workflow_stages(role_id) WHERE role_id IS NOT NULL AND archived_at IS NULL",
  ],
  task_stages: [
    "CREATE INDEX IF NOT EXISTS idx_task_stages_task ON task_stages(task_id, position)",
    "CREATE INDEX IF NOT EXISTS idx_task_stages_role ON task_stages(role_id) WHERE role_id IS NOT NULL AND archived_at IS NULL",
  ],
  stage_runs: [
    "CREATE INDEX IF NOT EXISTS idx_stage_runs_task ON stage_runs(task_id, started_at)",
    "CREATE INDEX IF NOT EXISTS idx_stage_runs_stage ON stage_runs(task_stage_id, attempt)",
    "CREATE INDEX IF NOT EXISTS idx_stage_runs_timer ON stage_runs(status, wake_at)",
    "CREATE INDEX IF NOT EXISTS idx_stage_runs_open_agent ON stage_runs(connection_id, paseo_endpoint_generation, paseo_agent_id)",
    "CREATE INDEX IF NOT EXISTS idx_stage_runs_started_at ON stage_runs(started_at)",
    "CREATE INDEX IF NOT EXISTS idx_stage_runs_rejected_at ON stage_runs(finished_at) WHERE status = 'rejected'",
  ],
};

export function applyBaseSchema(db: Database.Database): void {
  db.exec(`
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
        default_model_candidates_json TEXT NOT NULL DEFAULT '[]',
        default_prompt_template TEXT NOT NULL DEFAULT '',
        version INTEGER NOT NULL DEFAULT 0,
        archived_at TEXT DEFAULT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_types (
        id TEXT PRIMARY KEY,
        builtin_key TEXT UNIQUE,
        name TEXT NOT NULL,
        name_key TEXT NOT NULL UNIQUE,
        is_custom_name INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        disabled_at TEXT,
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
        task_type_id TEXT REFERENCES task_types(id) ON DELETE RESTRICT,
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
        worktree_frozen INTEGER NOT NULL DEFAULT 0,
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
        system_prompt TEXT NOT NULL DEFAULT '',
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
        profiles_json TEXT,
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
      CREATE TABLE IF NOT EXISTS roles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        name_key TEXT NOT NULL UNIQUE,
        description TEXT NOT NULL DEFAULT '',
        system_prompt TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 0,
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
        version INTEGER NOT NULL DEFAULT 0,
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
  db.exec(`
        CREATE TABLE IF NOT EXISTS schedule_run_imports (
          connection_id TEXT NOT NULL,
          schedule_id TEXT NOT NULL,
          run_id TEXT NOT NULL,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          created_at TEXT NOT NULL,
          PRIMARY KEY (connection_id, schedule_id, run_id)
        );
        CREATE TABLE IF NOT EXISTS outbound_webhooks (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          url_origin TEXT NOT NULL,
          has_url_path_or_query INTEGER NOT NULL DEFAULT 0,
          event_types_json TEXT NOT NULL,
          project_id TEXT,
          activated_after_seq INTEGER NOT NULL DEFAULT 0,
          config_generation INTEGER NOT NULL DEFAULT 1,
          version INTEGER NOT NULL DEFAULT 0,
          dropped_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS outbound_webhook_deliveries (
          id TEXT PRIMARY KEY,
          webhook_id TEXT NOT NULL REFERENCES outbound_webhooks(id) ON DELETE CASCADE,
          config_generation INTEGER NOT NULL,
          event_seq INTEGER,
          event_id TEXT,
          event_type TEXT NOT NULL,
          task_id TEXT,
          status TEXT NOT NULL CHECK(status IN (${sqlInList(OUTBOUND_WEBHOOK_DELIVERY_STATUSES)})),
          attempt_count INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 4,
          next_attempt_at TEXT,
          lease_until TEXT,
          last_attempt_at TEXT,
          response_status INTEGER,
          duration_ms INTEGER,
          error_summary TEXT,
          payload_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_outbound_deliveries_webhook_seq
          ON outbound_webhook_deliveries(webhook_id, event_seq) WHERE event_seq IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_outbound_deliveries_due
          ON outbound_webhook_deliveries(status, next_attempt_at);
        CREATE INDEX IF NOT EXISTS idx_outbound_deliveries_webhook_created
          ON outbound_webhook_deliveries(webhook_id, created_at DESC, id DESC);
        CREATE TABLE IF NOT EXISTS inbox_notification_state (
          task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
          reason TEXT NOT NULL,
          run_id TEXT,
          cycle_key TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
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
        CREATE TABLE IF NOT EXISTS paseo_workspace_label_state (
          connection_id TEXT NOT NULL,
          endpoint_generation INTEGER NOT NULL,
          workspace_id TEXT NOT NULL,
          slot TEXT NOT NULL CHECK(length(trim(slot)) > 0),
          task_id TEXT NOT NULL,
          label_name TEXT NOT NULL,
          mounted_by_folio INTEGER NOT NULL DEFAULT 0 CHECK(mounted_by_folio IN (0, 1)),
          attention_cycle_key TEXT,
          suppressed_cycle_key TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (connection_id, endpoint_generation, workspace_id, slot)
        );
        CREATE INDEX IF NOT EXISTS idx_paseo_workspace_label_state_task
          ON paseo_workspace_label_state(task_id);
        CREATE INDEX IF NOT EXISTS idx_paseo_workspace_label_state_connection
          ON paseo_workspace_label_state(connection_id, endpoint_generation);
        CREATE TABLE IF NOT EXISTS paseo_workspace_title_state (
          connection_id TEXT NOT NULL,
          endpoint_generation INTEGER NOT NULL,
          workspace_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          applied_title TEXT NOT NULL,
          user_overridden INTEGER NOT NULL DEFAULT 0 CHECK(user_overridden IN (0, 1)),
          updated_at TEXT NOT NULL,
          PRIMARY KEY (connection_id, endpoint_generation, workspace_id)
        );
        CREATE INDEX IF NOT EXISTS idx_paseo_workspace_title_state_task
          ON paseo_workspace_title_state(task_id);
        CREATE INDEX IF NOT EXISTS idx_paseo_workspace_title_state_connection
          ON paseo_workspace_title_state(connection_id, endpoint_generation);
      `);
}

