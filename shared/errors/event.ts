import type { ErrorCatalog } from "./types.js";

/** External event sources, their routing rules and webhook delivery. */
export const eventErrors = {
  "event.source_disabled": { zh: "事件源已停用。", en: "The event source is disabled." },
  "event.no_webhook_secret": { zh: "这个事件源没有配置 Webhook 密钥。", en: "This event source has no webhook secret configured." },
  "event.bad_signature": { zh: "Webhook 签名无效。", en: "Invalid webhook signature." },
  "event.stage_token_dry_run": { zh: "阶段令牌不能试运行外部事件。", en: "Stage tokens cannot dry-run external events." },
  "event.routing_project_missing": { zh: "路由项目不存在。", en: "Routing project not found." },
  "event.routing_template_missing": { zh: "路由模板不存在。", en: "Routing template not found." },
  "event.limit_range": { zh: "limit 必须是 1 到 200 的整数。", en: "limit must be an integer from 1 to 200." },
  "event.source_type_required": { zh: "来源类型不能为空。", en: "Source type cannot be empty." },
  "event.insert_failed": { zh: "事件没有写上。", en: "The event was not written." },
  "event.label_list": { zh: "标签需要是字符串列表。", en: "Labels must be a list of strings." },
  "event.query_types": { zh: "事件类型筛选不合法。", en: "The event type filter is invalid." },
  "event.query_cursor": { zh: "{label} 必须是非负整数。", en: "{label} must be a non-negative integer." },
  "event.target_project_missing": { zh: "目标项目不存在。", en: "Target project not found." },
  "event.ambiguous_external_target": { zh: "同一外部键存在多个已分发的活跃任务（{taskIds}），无法自动归并。", en: "Multiple active dispatched tasks ({taskIds}) match the same external key; cannot merge automatically." },
  "event.unhandled": { zh: "无法处理外部事件。", en: "The external event could not be processed." },

  // Child tasks spawned by a stage run.
  "task_event.child_cross_project": { zh: "子任务必须属于当前项目。", en: "Child tasks must stay in the current project." },
  "task_event.child_limit": { zh: "一次最多创建 20 个子任务。", en: "Create at most 20 child tasks at a time." },
  "task_event.child_autostart_boolean": { zh: "autoStart 必须是布尔值。", en: "autoStart must be a boolean." },
  "task_event.child_template_missing": { zh: "子任务没有可用流程模板。", en: "A child task needs a workflow template." },
  "task_event.child_malformed": { zh: "子任务格式不对。", en: "A child task is malformed." },
  "task_event.child_title_range": { zh: "子任务标题需要 1 到 160 个字符。", en: "A child task title must be 1 to 160 characters." },
  "task_event.child_description_long": { zh: "子任务说明太长。", en: "The child task description is too long." },
  "task_event.child_template_invalid": { zh: "子任务模板不正确。", en: "The child task template is invalid." },
  "task_event.child_wait_boolean": { zh: "waitForCompletion 必须是布尔值。", en: "waitForCompletion must be a boolean." },

  // Board status edits and closure.
  "task_event.workflow_status_managed": { zh: "有流程的任务不能直接改成待验收或完成。", en: "A workflow task cannot be set directly to awaiting acceptance or done." },
  "task_event.workflow_status_completed": { zh: "已完成的流程任务不能从看板改状态，请打回阶段重开。", en: "A completed workflow task cannot change status from the board. Send back a stage to reopen it." },
  "task_event.closed": { zh: "任务已关闭，不能再推进或编辑。", en: "This task is closed and can no longer be advanced or edited." },

  // Acceptance checklist.
  "task_event.acceptance_check_boolean": { zh: "核对状态必须是布尔值。", en: "The checked value must be a boolean." },
  "task_event.acceptance_revision_missing": { zh: "缺少有效的验收清单版本，请刷新后重试。", en: "Refresh to get the current acceptance checklist, then try again." },
  "task_event.acceptance_revision_stale": { zh: "验收清单已更新。本次勾选未保存，请重新核对。", en: "The acceptance checklist has changed. Your check was not saved; review the refreshed checklist." },
  "task_event.acceptance_item_missing": { zh: "验收项不存在，可能已被编辑。请刷新后重试。", en: "This acceptance item no longer exists. Refresh and try again." },
  "task_event.evidence_field_invalid": { zh: "证据字段 {field} 不合法。", en: "The {field} evidence field is invalid." },

  // Task links.
  "link.relation_invalid": { zh: "关联类型只能是 relates_to、blocks 或 parent_of。", en: "Link relation can only be relates_to, blocks, or parent_of." },
  "link.unlock_stage_source": { zh: "解锁阶段必须属于上游任务。", en: "The unlock stage must belong to the upstream task." },

  // Inbound adapters.
  "event_route.payload_object": { zh: "事件需要是 JSON 对象。", en: "The event must be a JSON object." },
  "event_route.github_payload_object": { zh: "GitHub 事件需要是 JSON 对象。", en: "A GitHub event must be a JSON object." },
  "event_route.github_repo_missing": { zh: "GitHub 事件缺少仓库名。", en: "The GitHub event is missing the repository name." },
  "event_route.github_issue_missing": { zh: "GitHub 评论缺少 issue。", en: "The GitHub comment is missing an issue." },
  "event_route.github_number_missing": { zh: "GitHub 事件缺少编号。", en: "The GitHub event is missing a number." },
  "event_route.github_pr_missing": { zh: "GitHub 事件缺少 pull_request 编号。", en: "The GitHub event is missing the pull request number." },
  "event_route.github_review_missing": { zh: "GitHub 评审事件缺少 review 对象。", en: "The GitHub pull request review event is missing the review payload." },
  "event_route.github_comment_missing": { zh: "GitHub 评论事件缺少 comment 对象。", en: "The GitHub comment event is missing the comment payload." },
  "event_route.github_workflow_run_missing": { zh: "GitHub 工作流事件缺少 workflow_run 编号。", en: "The GitHub workflow_run event is missing the workflow run ID." },
  "event_route.github_check_suite_missing": { zh: "GitHub 检查套件事件缺少 check_suite 编号。", en: "The GitHub check_suite event is missing the check suite ID." },
  "event_route.github_check_run_missing": { zh: "GitHub 检查运行事件缺少 check_run 编号。", en: "The GitHub check_run event is missing the check run ID." },
  "event_route.github_release_missing": { zh: "GitHub 发版事件缺少 release 标识。", en: "The GitHub release event is missing the release identifier." },
  "event_route.github_alert_missing": { zh: "GitHub 安全告警事件缺少告警编号。", en: "The GitHub security alert event is missing the alert number." },
  "event_route.jira_payload_object": { zh: "Jira 事件需要是 JSON 对象。", en: "A Jira event must be a JSON object." },
  "event_route.jira_key_missing": { zh: "Jira 事件缺少 issue key。", en: "The Jira event is missing the issue key." },

  // Routing rules.
  "event_route.rules_list_required": { zh: "路由规则需要是列表。", en: "Routing rules must be a list." },
  "event_route.rules_too_many": { zh: "路由规则太多。", en: "Too many routing rules." },
  "event_route.rule_malformed": { zh: "路由规则格式不对。", en: "A routing rule is malformed." },
  "event_route.rule_unknown_field": { zh: "路由规则有未知字段 {field}。", en: "A routing rule has an unknown field {field}." },
  "event_route.match_malformed": { zh: "路由匹配格式不对。", en: "A rule match is malformed." },
  "event_route.match_unknown_field": { zh: "路由匹配有未知字段 {field}。", en: "A rule match has an unknown field {field}." },
  "event_route.action_invalid": { zh: "路由动作只能是 create_or_update、comment_only 或 ignore。", en: "The rule action must be create_or_update, comment_only or ignore." },
  "event_route.list_required": { zh: "{label}需要是字符串列表。", en: "{label} must be a list of strings." },
  "event_route.list_too_many": { zh: "{label}太多。", en: "There are too many {label}." },
  "event_route.list_empty": { zh: "{label}去掉空白后不能是空列表。", en: "{label} cannot be an empty list after trimming whitespace." },
  "event_route.text_length": { zh: "{label}长度不对。", en: "{label} has the wrong length." },
  "event_route.payload_equals_object": { zh: "payloadEquals 需要是对象。", en: "payloadEquals must be an object." },
  "event_route.payload_equals_empty": { zh: "payloadEquals 不能是空对象。", en: "payloadEquals cannot be an empty object." },
  "event_route.payload_equals_too_many": { zh: "payloadEquals 字段太多。", en: "payloadEquals has too many fields." },
  "event_route.payload_equals_value": { zh: "payloadEquals 的值只能是字符串、数字或布尔值。", en: "A payloadEquals value must be a string, number or boolean." },
  "event_route.payload_equals_long": { zh: "payloadEquals 的值太长。", en: "A payloadEquals value is too long." },
  "event_route.payload_equals_number": { zh: "payloadEquals 的数字必须有限。", en: "A payloadEquals number must be finite." },
  "event_route.payload_equals_path": { zh: "payloadEquals 的路径不合法。", en: "The payloadEquals path is invalid." },

  // Store-level guards.
  "store.stage_ids_invalid": { zh: "阶段 ID 必须属于当前模板，且不能重复。", en: "Stage IDs must belong to the current template and must not repeat." },
  "store.template_missing": { zh: "流程模板不存在或已删除，请重新选择。", en: "The workflow template does not exist or was deleted. Choose another template." },
  "store.template_empty": { zh: "流程模板没有可用阶段。", en: "The workflow template has no available stages." },

  // Outbound task-event webhooks.
  "outbound_webhook.not_found": { zh: "找不到这条出站通知订阅。", en: "Outbound webhook subscription not found." },
  "outbound_webhook.limit": { zh: "出站通知订阅最多可配置 20 条。", en: "At most 20 outbound webhook subscriptions can be configured." },
  "outbound_webhook.name_invalid": { zh: "订阅名称需要 1 到 80 个字符，且不能包含控制字符。", en: "Subscription name must be 1 to 80 characters without control characters." },
  "outbound_webhook.url_invalid": { zh: "目标地址必须是合法的公开 HTTPS 地址，不能包含用户名、密码、锚点或控制字符。", en: "Target URL must be a valid public HTTPS URL without credentials, fragments, or control characters." },
  "outbound_webhook.url_blocked": { zh: "目标地址被安全策略拦截。默认仅允许公开 HTTPS，本机或内网中继需由运维在服务端配置精确允许来源。", en: "Target URL is blocked by outbound security policy. Only public HTTPS is allowed by default; local or private relays require an exact server-side origin allowlist." },
  "outbound_webhook.url_self_loop": { zh: "目标地址不能指向当前 Folio 服务自身。", en: "Target URL cannot point back to this Folio instance." },
  "outbound_webhook.events_invalid": { zh: "至少需要选择 1 个支持的事件类型。", en: "Select at least one supported event type." },
  "outbound_webhook.secret_invalid": { zh: "签名密钥需要 16 到 200 个字符，且不能包含空白或控制字符。", en: "Signing secret must be 16 to 200 characters without whitespace or control characters." },
  "outbound_webhook.project_missing": { zh: "所选项目不存在。", en: "Selected project not found." },
  "outbound_webhook.version_required": { zh: "缺少有效的订阅版本号，请刷新后重试。", en: "Missing a valid subscription version. Refresh and try again." },
  "outbound_webhook.conflict": { zh: "出站订阅已被其他操作修改，请刷新后重试。", en: "The outbound subscription was updated elsewhere. Refresh and try again." },
  "outbound_webhook.enabled_unsupported": { zh: "出站通知不支持停用或启用开关；不再需要时请直接删除订阅。", en: "Outbound webhooks do not support enable/disable toggles; delete the subscription instead." },
  "outbound_webhook.demo_disabled": { zh: "示例模式已禁用所有真实出站通知请求。", en: "Outbound webhook requests are disabled in demo mode." },
  "outbound_webhook.deliveries_limit": { zh: "limit 必须是 1 到 50 的整数。", en: "limit must be an integer from 1 to 50." },
  "outbound_webhook.rotate_secret_invalid": { zh: "rotateSecret 必须是布尔值。", en: "rotateSecret must be a boolean." },
} as const satisfies ErrorCatalog;
