import type { ErrorCatalog } from "./types.js";

/** Errors only the agent REST API and its MCP tools can return. */
export const agentErrors = {
  "agent.auth_required": { zh: "代理接口需要 Bearer 令牌。浏览器会话不能代替它。", en: "The agent API requires a Bearer token; a browser session cannot replace it." },
  "agent.token_invalid": { zh: "令牌无效或已吊销。", en: "The token is invalid or revoked." },
  "agent.admin_only": { zh: "这个接口只对 admin 令牌开放。", en: "This route is only available to admin tokens." },
  "agent.insufficient_permission": { zh: "当前令牌缺少所需权限：{permissions}。", en: "Missing required permission(s): {permissions}." },
  "agent.tool_forbidden": { zh: "当前令牌不能调用这个工具。", en: "This token cannot call this tool." },
  "agent.language_invalid": { zh: "language 只能是 zh-CN 或 en。", en: "language must be zh-CN or en." },
  "agent.migrate_tasks_boolean": { zh: "migrateTasks 须为布尔值。", en: "migrateTasks must be a boolean." },
  "agent.stage_token_access_own_task": { zh: "阶段令牌只能访问自己的任务。", en: "A stage token can only access its own task." },
  "agent.stage_token_modify_own_task": { zh: "阶段令牌只能修改自己的任务。", en: "A stage token can only modify its own task." },
  "agent.stage_token_events": { zh: "阶段令牌不能读取事件流。", en: "Stage tokens cannot read the event stream." },
  "agent.stage_token_evidence": { zh: "阶段令牌只能为自己的阶段运行提交证据。", en: "A stage token can only submit evidence for its own stage run." },
  "agent.stage_token_comment": { zh: "阶段令牌只能以自己的任务和阶段运行身份发表评论。", en: "A stage token can only post comments for its own task and stage run." },
  "agent.stage_token_deliver": { zh: "阶段令牌只能交付自己的阶段运行。", en: "An agent can only deliver its own stage run." },
  "agent.auto_send_back_run_only": { zh: "只有阶段令牌可以自动打回。", en: "Only stage tokens can send back automatically." },
  "agent.status_forbidden": { zh: "代理不能改任务状态，也不能把自己标成完成。", en: "An agent cannot change task status or mark itself done." },
  "agent.task_done_readonly": { zh: "任务已完成，代理不能再改。", en: "The task is already done; an agent can no longer change it." },
  "agent.task_done_submit": { zh: "任务已完成，不能再次提交成完成。", en: "The task is already done and cannot be submitted as done again." },
  "agent.legacy_submit_workflow": { zh: "有流程的任务不能用旧提交入口改成待验收。", en: "A workflow task cannot be moved to awaiting acceptance through the legacy submit route." },
  "agent.accept_human_only": { zh: "验收只能由人在界面上完成。", en: "Acceptance can only be done by a human." },
  "agent.no_done_route": { zh: "没有把任务标成完成的代理接口。", en: "There is no agent route that marks a task done." },
  "agent.task_not_linked": { zh: "任务没有关联。", en: "The task has no link." },
  "agent.mode_stage_or_full": { zh: "mode 必须是 stage 或 full。", en: "mode must be stage or full." },
  "agent.mode_full": { zh: "mode 必须是 full。", en: "mode must be full." },
  "agent.run_id_required": { zh: "runId 必须是非空字符串。", en: "runId must be a non-empty string." },
  "agent.stage_run_id_required": { zh: "stageRunId 必须是非空字符串。", en: "stageRunId must be a non-empty string." },
  "agent.task_id_required_explicit": {
    zh: "调用 {tool} 时不能省略 taskId，请显式传入 taskId。",
    en: "taskId cannot be omitted for {tool}. Pass taskId explicitly.",
  },
  "agent.task_id_required_explicit_attribution": {
    zh: "即使处于阶段上下文中，调用 {tool} 也不能省略 taskId。请显式传入 taskId（跨任务写入时还须显式传入 stageRunId: null 或目标任务的 stageRunId）。",
    en: "taskId cannot be omitted for {tool} even in a stage context. Pass taskId explicitly (for cross-task writes, also pass stageRunId: null or a target stageRunId).",
  },
  "agent.context_own_run": { zh: "阶段令牌只能按自己的运行读取首读上下文。", en: "A stage token can only read the first-read context for its own run." },
  "agent.evidence_stage_run_invalid": { zh: "证据字段 stageRunId 不合法。", en: "The stageRunId evidence field is invalid." },
  "agent.stage_context_invalid": {
    zh: "阶段上下文不合法、不完整或与请求体冲突。请成对提供合法且属于本任务的 sourceTaskId 与 sourceStageRunId（或 x-folio-task-id 与 x-folio-stage-run-id 请求头）。",
    en: "Stage context is invalid, incomplete, or conflicts with the request body. Provide a valid matching pair of sourceTaskId and sourceStageRunId (or x-folio-task-id and x-folio-stage-run-id headers) belonging to this task.",
  },
  "agent.cross_task_attribution_required": {
    zh: "检测到跨任务阶段上下文（来源任务 {sourceTaskId}，目标任务 {taskId}）。请显式传入 stageRunId（null 表示不归属阶段，或目标任务的合法 stageRunId）；若 scope 为 stage，还须显式传入目标任务的 scopeStageId。",
    en: "Cross-task stage context detected (source task {sourceTaskId}, target task {taskId}). Pass stageRunId explicitly (null for unattributed, or a valid stageRunId on the target task); when scope is \"stage\", also pass the target task's scopeStageId explicitly.",
  },
  "agent.cross_stage_attribution_required": {
    zh: "目标阶段（{scopeStageId}）与当前阶段上下文（{sourceStageId}）不一致。请显式传入 stageRunId（当前阶段运行、目标阶段运行，或 null 表示不归属阶段）。",
    en: "Target stage ({scopeStageId}) does not match the current stage context ({sourceStageId}). Pass stageRunId explicitly (the current stage run, the target stage run, or null for unattributed).",
  },
  "agent.limit_range": { zh: "limit 必须是 1 到 100 的整数。", en: "limit must be an integer from 1 to 100." },
  "agent.task_limit_range": { zh: "limit 必须是 1 到 200 的整数。", en: "limit must be an integer from 1 to 200." },
  "agent.query_boolean_field": { zh: "{field} 必须是 true 或 false。", en: "{field} must be true or false." },
  "agent.query_id_required": { zh: "{field} 必须是非空字符串。", en: "{field} must be a non-empty string." },
  "agent.full_boolean": { zh: "full 必须是布尔值。", en: "full must be true or false." },
  "agent.linked_comments_preview_only": { zh: "关联评论列表仅返回预览。请传入 commentId 读取一条全文。", en: "Linked comment lists return previews only. Pass commentId to read one full comment." },
  "agent.include_omitted_boolean": { zh: "includeOmitted 必须是布尔值。", en: "includeOmitted must be true or false." },
  "agent.template_id_mismatch": { zh: "id 与 templateId 不一致。", en: "id and templateId do not match." },
  "agent.config_version_invalid": { zh: "配置版本必须是非负整数。", en: "Configuration version must be a non-negative integer." },
  "agent.setup_token_forbidden": { zh: "当前令牌不能提交初始化方案。", en: "This token cannot submit a setup proposal." },
  "agent.setup_stage_disabled": { zh: "当前阶段不能提交初始化方案。", en: "This stage cannot submit a setup proposal." },
  "agent.dispatch_stage_disabled": { zh: "当前阶段不能执行任务分发。", en: "This stage cannot run task dispatch." },
  "agent.mcp_invalid_jsonrpc": { zh: "非法的 JSON-RPC。", en: "Invalid JSON-RPC request." },
  "agent.mcp_tool_name_required": { zh: "缺少工具名。", en: "Tool name is required." },
  "agent.mcp_unknown_tool": { zh: "没有这个工具：{name}", en: "Unknown tool: {name}" },
  "agent.mcp_method_not_found": { zh: "方法不存在。", en: "Method not found." },
  "agent.session_identity_unverified": {
    zh: "无法唯一定位目标普通对话。请提供完整的 paseoAgentId（及必要的 serverId/connectionId），或在唯一可核实的宿主环境下附带 x-folio-source-agent-id 请求头。",
    en: "Cannot uniquely resolve the target interactive session. Pass an explicit full paseoAgentId (plus serverId/connectionId if needed), or send x-folio-source-agent-id in a uniquely resolvable host context.",
  },
  "agent.session_watch_ineligible": {
    zh: "目标会话不符合普通交互会话关注条件（已归档、后台会话、Folio 阶段会话或不存在）。",
    en: "Target session is not eligible for ordinary interactive task subscriptions (archived, background, Folio stage session, or missing).",
  },
  "agent.session_watch_host_offline": {
    zh: "宿主机连接当前不可用，无法核验目标会话资格。",
    en: "The Paseo host connection is currently offline, so target session eligibility cannot be verified.",
  },
  "agent.session_watch_endpoint_changed": {
    zh: "宿主机连接端点或站点已变更，原会话关注绑定已失效。",
    en: "The Paseo host endpoint or site changed; this session watch binding is no longer valid.",
  },
  "agent.session_watch_expires_invalid": {
    zh: "过期时间必须是合法且未过期的 UTC ISO 时间戳（建单提醒最长 14 天）。",
    en: "expiresAt must be a valid future UTC ISO timestamp (at most 14 days for creation watch intents).",
  },
  "agent.session_watch_disallowed_field": {
    zh: "不允许传入字段 {field}。",
    en: "Field {field} is not allowed.",
  },
  "agent.session_watch_conflict": {
    zh: "订阅状态已变化或存在冲突，请重试。",
    en: "Subscription state changed concurrently or conflicted; please retry.",
  },
  "agent.session_watch_ambiguous_target": {
    zh: "匹配到多个在线目标会话或连接别名，请显式指定 serverId 与 connectionId。",
    en: "Multiple live sessions or connection aliases match this target; specify serverId and connectionId explicitly.",
  },
  "agent.session_watch_target_not_found": {
    zh: "在已在线核验的连接中未找到指定普通对话。",
    en: "The target interactive session was not found on any verified online connection.",
  },
  "agent.session_watch_site_mismatch": {
    zh: "站点标识 siteId 与当前 Folio 站点不一致。",
    en: "siteId does not match this Folio site.",
  },
  "agent.session_watch_origin_mismatch": {
    zh: "businessBaseUrl 与当前站点规范业务地址不一致。",
    en: "businessBaseUrl does not match this site's canonical business base URL.",
  },
  "agent.session_watch_migration_out_of_scope": {
    zh: "该迁移记录不在所选人类切点清单的授权范围内。",
    en: "This migration record is not covered by the specified human cutover manifest.",
  },
  "agent.session_watch_creation_intent_forbidden": {
    zh: "只有 Agent REST 建单接口 POST /api/agent/v1/tasks 允许携带 creationWatchIntent。",
    en: "creationWatchIntent is only accepted on Agent REST POST /api/agent/v1/tasks.",
  },
  "agent.session_watch_cutover_not_found": {
    zh: "未找到切点清单或当前令牌无权访问。",
    en: "Cutover manifest not found or not accessible to this token.",
  },
  "agent.session_watch_cutover_revoked": {
    zh: "切点清单已吊销或已被替代。",
    en: "Cutover manifest has been revoked or superseded.",
  },
  "agent.session_watch_handoff_not_found": {
    zh: "未找到对应的交接回执或当前令牌无权访问。",
    en: "Handoff receipt not found or not accessible to this token.",
  },
  "agent.session_watch_handoff_conflict": {
    zh: "交接幂等键、记录摘要或参数与既有记录冲突。",
    en: "Handoff idempotency key, record digest, or parameters conflict with an existing record.",
  },
  "agent.session_watch_invalidation_gen_conflict": {
    zh: "expectedInvalidationGen 与当前令牌建单失效代际不一致。",
    en: "expectedInvalidationGen does not match the current token creation invalidation generation.",
  },
  "agent.session_watch_queue_unsupported": {
    zh: "目标宿主机未声明 nonAgentMessageQueue 能力，暂不支持安全排队提醒。",
    en: "The target Paseo host does not advertise nonAgentMessageQueue support; queued notifications cannot be sent safely.",
  },
  "agent.session_watch_starting_unknown": {
    zh: "任务启动请求已发出且结果尚待确认，禁止重复启动。",
    en: "Task start is already in progress with an unknown outcome; refusing to restart.",
  },
} as const satisfies ErrorCatalog;
