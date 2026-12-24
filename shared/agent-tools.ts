/**
 * Authoritative tool-name lists for stage injection and the agent MCP server.
 * Order is part of the contract. Callers append conditional tools themselves;
 * workflow injection and tools/list do not use the same append order.
 */
export const STAGE_TOOLS = [
  "get_task_context",
  "get_task_comments",
  "get_stage_runs",
  "get_linked_task",
  "add_comment",
  "update_comment_status",
  "add_artifact",
  "add_evidence",
  "submit_review_brief",
  "get_review_brief",
  "deliver_stage",
  "wait_for_task_events",
] as const;

export const ADMIN_TOOLS = [
  "get_inbox",
  "list_projects",
  "create_project",
  "update_project",
  "get_scheduling_settings",
  "update_scheduling_settings",
  "get_timeout_settings",
  "update_timeout_settings",
  "list_templates",
  "create_template",
  "update_template",
  "delete_template",
  "list_tasks",
  "create_task",
  "update_task",
  "close_task",
  "start_workflow",
  "attach_session",
  "patch_task_workflow",
  "approve_stage",
  "reject_stage",
  "reset_reject_count",
  "link_tasks",
  "list_connections",
  "ingest_external_event",
  "list_external_events",
  "list_schedules",
  "preview_task_template_migration",
  "migrate_task_template",
  "get_model_switch_config",
  "update_model_switch_config",
  "test_model_switch",
  "list_model_switch_events",
  "list_task_events",
  "cancel_stage_wait",
  "create_setup_task",
  "get_dispatch_config",
  "update_dispatch_config",
  "list_task_types",
  "create_task_type",
  "update_task_type",
  "get_project_metrics",
  "list_roles",
  "get_role",
  "create_role",
  "update_role",
  "delete_role",
] as const;

export const SETUP_TOOLS = ["get_setup_context", "list_setup_history", "read_setup_history_session", "submit_setup_proposal"] as const;

export const DISPATCH_TOOLS = ["get_dispatch_context", "dispatch_task"] as const;
