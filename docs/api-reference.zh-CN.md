# Folio 接口与 MCP 参考

[English](api-reference.md) · [返回中文 README](../README.zh-CN.md)

本索引汇总 Folio 面向外部集成方、自动化脚本与编码代理的核心接口与鉴权边界。

## 鉴权与信任边界

- **人类 Web 接口（`/api/*`，不含 `/api/agent/*` 与 `/api/hooks/*`）**：使用 HttpOnly `folio_session` Cookie 鉴权；所有变更请求同时校验 `x-desk-csrf` 与同主机 `Origin`。界面语言协商使用请求头 `x-folio-language`（`en` 或 `zh-CN`）。
- **代理接口（`/api/agent/v1/*`）**：仅接受 `Authorization: Bearer <token>`（不接受浏览器会话 Cookie）。代理 REST 与 MCP 的 Schema 及系统响应统一采用英文契约。
  - **阶段令牌（`folio_run_...`）**：绑定单次开放阶段运行（仅允许 `STAGE_TOOLS` 与该阶段显式授权的条件工具）。
  - **客户端令牌（`desk_...`）**：按 5 大模块 13 项原子权限精细授权（含高危 `session_watches:write`，支持 `readonly`/`worker`/`paseo_plugin`/`full_admin` 预设与可选有效期，签发后不可原地改权），在 `/api/agent/v1/*` 与 `POST /api/agent/v1/mcp` 下统一默认拒绝；按所授权限可代过 `human_only` 阶段（`workflow:approve_human`）、拍板结构化审阅简报（`briefs:decide`）及经 REST 显式终验或退回无流程任务（`tasks:accept` 对应 `POST /api/agent/v1/tasks/:id/accept`、`POST /api/agent/v1/tasks/:id/reject-unstaged`，MCP 不暴露 `accept_task`）；不能读取密钥、修改站点口令，也不能调用 `POST /api/agent/v1/tasks/:id/done`。
- **限时只读进展链接**：公开地址 `/share#<token>` 调用 `GET /api/share` 时仅通过请求头 `X-Folio-Share-Token` 传递凭据，不放进 URL 查询参数。
- **Host 白名单**：默认仅接受环回地址（`127.0.0.1`、`localhost`、`::1`）或 `DESK_ALLOWED_HOSTS` 点名放行的主机名（禁止 `*`）。

## 健康检查与运行态元信息

| 方法与路径 | 鉴权 | 核心字段 |
| --- | --- | --- |
| `GET /health` | 无 | `ok`、`demo`、`sdk`、`version`（来自 `package.json` 的当前 Folio 运行版本）、`siteId`、`capabilities`（`reviewBriefs`、`adminAccept`、`fineGrainedTokens`、`sessionWatches`、`sessionWatchHandoff`） |
| `GET /api/meta` | 无 | `name`、`demo`、`authRequired`、`dataDirName`、`appVersion`、`sdkVersion`、`sdkPin`、`sdkOk`、`suggestedUrl`、`siteId`、`capabilities`（`reviewBriefs`、`adminAccept`、`fineGrainedTokens`、`sessionWatches`、`sessionWatchHandoff`） |

## Agent MCP

### HTTP MCP（推荐）

- **端点**：`POST /api/agent/v1/mcp`（`GET` 返回 `405 Method Not Allowed` 与 `Allow: POST`）。
- **协议**：JSON-RPC 2.0（`initialize`、`ping`、`notifications/initialized`、`tools/list`、`tools/call`）。`initialize` 返回 `serverInfo: { name: "folio", version: "<appVersion>" }`。
- **令牌作用域**：
  - `folio_run_` 阶段令牌仅暴露 `STAGE_TOOLS` 与当前阶段启用的条件工具（`reject_stage`、`update_task`、`spawn_child_tasks`、`patch_task_workflow`、`SETUP_TOOLS`、`DISPATCH_TOOLS`）；任务级调用可省略 `taskId`，且只能查询自身 `runId`。
  - `desk_` 客户端令牌按所授权限动态裁剪并暴露 `STAGE_TOOLS`、`spawn_child_tasks`、`SETUP_TOOLS`、`DISPATCH_TOOLS`、`SESSION_WATCH_TOOLS` 与 `ADMIN_TOOLS` 的子集（`tools/list` 允许合法返回 `[]`），schema 的 `required` 仍保留 `taskId`，仅在携带合法成对 `x-folio-task-id` + `x-folio-stage-run-id` 请求头时允许在服务端白名单的 16 个只读与强锚点阶段工具中省略 `taskId`（详见 [单次 CLI 调用（`folio tool`）与阶段归属](#单次-cli-调用folio-tool与阶段归属)）。

### 工具目录（`shared/agent-tools.ts`）

| 分组 | 工具名 |
| --- | --- |
| 阶段基础（`STAGE_TOOLS`） | `get_task_context`、`get_task_comments`、`get_stage_runs`、`get_linked_task`、`add_comment`、`update_comment_status`、`add_artifact`、`add_evidence`、`submit_review_brief`、`get_review_brief`、`deliver_stage`、`wait_for_task_events` |
| 阶段条件授权 | `reject_stage`（存在前置阶段时）、`update_task`（启用 `allowAgentEditTask` 时）、`spawn_child_tasks`（启用 `allowAgentSpawnTasks` 时）、`patch_task_workflow`（启用 `allowAgentEditFutureStages` 时） |
| 初始化提案（`SETUP_TOOLS`） | `get_setup_context`、`list_setup_history`、`read_setup_history_session`、`submit_setup_proposal` |
| 任务分发（`DISPATCH_TOOLS`） | `get_dispatch_context`、`dispatch_task` |
| 会话订阅（`SESSION_WATCH_TOOLS`） | `subscribe_task`、`list_task_subscriptions`、`unsubscribe_task`（仅限持有 `session_watches:write` 的 `desk_` 令牌） |
| 管理工具（`ADMIN_TOOLS`） | `get_inbox`、`list_projects`、`create_project`、`update_project`、`get_scheduling_settings`、`update_scheduling_settings`、`list_templates`、`create_template`、`update_template`、`delete_template`、`list_tasks`、`create_task`、`update_task`、`close_task`、`start_workflow`、`attach_session`、`patch_task_workflow`、`approve_stage`、`reject_stage`、`reset_reject_count`、`link_tasks`、`unlink_tasks`、`list_connections`、`ingest_external_event`、`list_external_events`、`list_schedules`、`preview_task_template_migration`、`migrate_task_template`、`get_model_switch_config`、`update_model_switch_config`、`test_model_switch`、`list_model_switch_events`、`list_task_events`、`cancel_stage_wait`、`create_setup_task`、`get_dispatch_config`、`update_dispatch_config`、`list_task_types`、`create_task_type`、`update_task_type`、`get_project_metrics`、`list_roles`、`get_role`、`create_role`、`update_role`、`delete_role` |

### stdio MCP 适配器

```bash
FOLIO_BASE_URL=http://127.0.0.1:47321 FOLIO_TOKEN=desk_... npm run mcp
```

将 `tools/list` 与 `tools/call` 代理至 `POST /api/agent/v1/mcp`，并在 `initialize` 返回同一 `serverInfo.version`。

## Agent REST 速查（`/api/agent/v1/*`）

| 模块 | 路由 | 适用令牌 |
| --- | --- | --- |
| 令牌自省 | `GET /token` | 任意有效 `desk_` 客户端令牌（`Cache-Control: no-store`，返回已授 `permissions`/`scope`/`expiresAt`/`sessionWatchInvalidationGen`；`folio_run_` 返 `403`） |
| 任务与上下文 | `GET /tasks`、`POST /tasks`、`GET /tasks/:id`、`PATCH /tasks/:id`、`DELETE /tasks/:id`、`GET /tasks/:id/context`（`mode=stage\|full`、`includeOmitted=true`）、`GET /tasks/:id/linked/:linkedTaskId`、`GET /inbox` | 阶段（本任务只读/上下文/授权改正文）/ 客户端（`tasks:read`/`tasks:write`/`tasks:delete`） |
| 评论、运行、产物与证据 | `GET/POST /tasks/:id/comments`、`GET/PATCH/DELETE /tasks/:id/comments/:commentId`（评论追加不可变，`DELETE` 返回 `403 forbidden`）、`GET /tasks/:id/runs`、`GET /tasks/:id/runs/:runId`、`POST /tasks/:id/artifacts`、`GET/POST /tasks/:id/evidences` | 阶段（本任务）/ 管理 |
| 关联评论 | `GET /tasks/:id/linked/:linkedTaskId/comments`、`GET /tasks/:id/linked/:linkedTaskId/comments/:commentId` | 阶段（以本任务为源）/ 客户端（`tasks:read`）；须存在直接关联 |
| 结构化审阅简报 | `GET/POST /tasks/:id/briefs`、`GET /tasks/:id/briefs/:briefId`、`POST /tasks/:id/briefs/:briefId/decide`、`PATCH /tasks/:id/briefs/:briefId/annotations/:annId` | 阶段（读取与提交简报）/ 管理（含拍板与批注状态更新） |
| 流程与阶段控制 | `POST /tasks/:id/start`、`POST /tasks/:id/attach-session`、`POST /tasks/:id/deliver`、`POST /tasks/:id/reject`（阶段令牌）、`POST /tasks/:id/accept`（管理 REST）、`POST /tasks/:id/reject-unstaged`（管理 REST）、`POST /tasks/:id/stages/:stageId/approve`、`POST /tasks/:id/stages/:stageId/reject`、`POST /tasks/:id/reject-count/reset`、`POST /tasks/:id/workflow/patch`、`POST /tasks/:id/close`、`POST /tasks/:id/child-tasks`、`POST /tasks/:id/stage-wait`、`POST /tasks/:id/stage-wait/cancel`、`GET /tasks/:id/template-migration/preview`、`POST /tasks/:id/template-migration` | 阶段（受权操作）/ 管理 |
| 任务类型 | `GET/POST /task-types`、`PATCH /task-types/:id` | 阶段（仅只读 `GET`）/ 管理 |
| 任务关联 | `POST /tasks/:id/links`、`PATCH/DELETE /tasks/:id/links/:linkId` | 管理 |
| 项目、度量与流程模板 | `GET/POST /projects`、`PATCH/DELETE /projects/:id`、`GET /insights`、`GET/POST /templates`、`POST /templates/seed-defaults`、`GET/PATCH/DELETE /templates/:id`、`GET /templates/:id/references`、`GET /templates/:id/audits` | 管理 |
| 全局角色 | `GET/POST /roles`、`GET/PATCH/DELETE /roles/:id`、`GET /roles/:id/references` | 管理 |
| 提示词模板 | `GET/POST /prompt-templates`、`GET/PATCH/DELETE /prompt-templates/:id`、`GET /prompt-templates/:id/references` | 管理；读取需 `config:read`，引用清单另需 `tasks:read`，写入需 `config:write` |
| 调度、超时、分发与换模型 | `GET/PATCH /settings/scheduling`、`GET/PATCH /settings/timeout`、`GET/PATCH /settings/dispatch`、`GET /dispatch/context`、`GET /tasks/:id/dispatch/context`、`POST /tasks/:id/dispatch`、`POST /tasks/dispatch-from-session`、`GET/PUT /model-switch/config`、`POST /model-switch/config/reset-builtins`、`GET/DELETE /model-switch/cooldowns`、`POST /model-switch/test`、`GET /model-switch/events` | 管理（任务级分发上下文/派发也对授权阶段开放） |
| 初始化提案 | `POST /setup-task`、`GET /tasks/:id/setup-proposal/context`、`POST /tasks/:id/setup-proposal`、`POST /tasks/:id/setup-proposal/history/sessions`、`POST /tasks/:id/setup-proposal/history/session` | 管理 / 初始化阶段 |
| 宿主机、定时任务与事件 | `GET /connections`、`GET /connections/:id/catalog`、`GET /schedules`、`GET /task-events`、`GET /task-events/stream`（SSE）、`GET/POST /event-sources`、`PATCH/DELETE /event-sources/:id`、`GET /events`、`POST /events/dry-run`、`POST /events/ingest` | 管理 |

注：新建流程模板（`POST /templates` 或 MCP `create_template`）时，省略 `reuseStageAgent` 默认取 `true`（显式布尔值按原值保存，非布尔值返回 `400 bad_field`），两项自动归档开关仍默认 `false`。标准模板初始化（`POST /templates/seed-defaults`，人类与管理 REST）不读取请求体：仅在首次创建或删除后重建时开启 `reuseStageAgent`，重复调用命中已有标准模板时不改写已存值也不升版本。更新模板（`PATCH /templates/:id` 或 MCP `update_template`）时，省略 `reuseStageAgent` 保留原值。模板分享 v1 导入仍须显式提供 `reuseStageAgent`（缺失返回 `400 bad_template_share`）。

注：`POST /api/agent/v1/tasks/:id/done` 始终以 `403 human_accept_required` 拒绝代理调用；`folio_run_` 阶段令牌禁止调用 `POST /api/agent/v1/tasks/:id/accept`、`POST /api/agent/v1/tasks/:id/reject-unstaged`、`POST /api/agent/v1/tasks/:id/briefs/:briefId/decide` 及 `PATCH /api/agent/v1/tasks/:id/briefs/:briefId/annotations/:annId`。持有 `tasks:accept` 的 `desk_` 令牌可通过 REST 调用 `/accept`（同时覆盖无流程待验收任务与末段已交付的 `auto_advance=0` 工作流阶段）与 `/reject-unstaged`，持有 `briefs:decide`（末段/人工门禁完成阶段时叠加 `tasks:accept` 或 `workflow:approve_human`）的令牌可调用 `/briefs/:briefId/decide`（保持 `actor_type = "agent"` 真实归因，并遵守 `409 paseo_unreachable` 与 `409 review_brief_pending` 门禁）。通过 MCP `reject_stage` 或 `POST /api/agent/v1/tasks/:id/stages/:stageId/reject` 发起的管理令牌常规打回与阶段令牌共用任务级硬上限（`2 * maxRejects`），超限返回 `409 auto_reject_limit`（不会吊销管理令牌）；显式 `briefs/:briefId/decide` 打回决策与已完成流程重开不受该上限拦截，详见 [打回阈值与引导](workflow-templates.zh-CN.md#send-back)。

代理阶段的 `modelCandidates` 条目可传可选布尔字段 `fast`：`true` 开启，`false` 关闭，省略则沿用实际执行宿主机默认值。其他类型（含 `null`）返回 `400 bad_models`。模板写入、自定义流程启动、流程补丁和模板分享 v1 均保留该字段。它不参与候选去重，也不是项目、分发或全局切模设置。

提示词模板另有五个管理工具：`list_prompt_templates`、`get_prompt_template`、`create_prompt_template`、`update_prompt_template`、`delete_prompt_template`。更新须提供当前 `version`。新任务启动时读取流程绑定的最新版；在途任务保留已冻结的版本，直到显式迁移。仍绑定提示词模板的流程会阻止删除该提示词模板，且不能以 v1 导出。

### 批量创建子任务

MCP `spawn_child_tasks` 和 Agent REST `POST /api/agent/v1/tasks/:id/child-tasks` 一次受理同项目 1–20 个子任务，按输入顺序只回 `{ "taskIds": [...] }`（REST `201`）。`autoStart: true`（默认）在回执前为每项记录启动或等待安排：资源池暂满则排队，任一项本地拒绝则整批不建。回执不代表远端已开工。`autoStart: false` 只建单，不启动、不占槽，服务重启也不会自动启动。

父任务须有开放的代理阶段。阶段令牌要求该阶段启用 `allowAgentSpawnTasks`，每次运行累计最多 20 项。客户端令牌须有 `tasks:write`；若自动启动或有任何一项 `waitForCompletion: true`（默认），还须有 `workflow:write`。父阶段交付后只等要求等待的子任务；父任务末段不能要求汇合，子任务关闭不算完成。

回执丢失或结果未知时，先查父任务本轮的批量建单评论与子任务关联，再决定是否重试。即使两次请求内容完全相同，也不会跨请求去重。

## 流式任务附件 HTTP 数据面

始终通过 HTTP 直接流式传输文件字节，不经过 MCP 或 JSON/base64，也不跟随重定向。

| 操作 | 路由 | 说明 |
| --- | --- | --- |
| 上传 | `POST /api/agent/v1/tasks/{taskId}/attachments` | 流式 `multipart/form-data`，单个非空 `file` 字段，上限 25 MiB（成功 `201` 返回 `attachment.id` 与 `attachment.sha256`；空文件 `400 bad_file`；超限 `413 too_large`） |
| 下载本任务附件 | `GET /api/agent/v1/tasks/{taskId}/attachments/{attachmentId}` | 原始字节流（`200`），可用时校验长度或 SHA-256 |
| 下载一跳关联任务附件 | `GET /api/agent/v1/tasks/{taskId}/linked/{linkedTaskId}/attachments/{attachmentId}` | 阶段令牌将自身 `taskId` 放在前段 |

凭据解析规则遵循 `shared/env-contract.ts`：
- **阶段内**（`FOLIO_TASK_ID` 或 `FOLIO_STAGE_RUN_ID` 非空）：有 `FOLIO_TOKEN` 时只配对使用 `FOLIO_BASE_URL`；否则从 `FOLIO_CONFIG_PATH` 或 `~/.config/folio/config.json` 成对读取 `baseUrl` 和 `token`，忽略阶段地址和 `DESK_*`。
- **阶段外**：依次取 `FOLIO_BASE_URL`（回退已弃用 `DESK_URL`）与 `FOLIO_TOKEN`（回退已弃用 `DESK_TOKEN`），仅缺项时读个人配置补齐。
- **上传与下载安全**：multipart 边界由客户端生成（例如 Node 的 `fetch` 配合 `openAsBlob` 与 `FormData` 流式上传）；下载只接受完整 `200`，将原始字节流写入安全目标并丢弃残留部分文件。配置缺失或请求失败时，不读取本机站点凭证、浏览器 Cookie 或 `mcp_servers.json`，不猜测本机站点地址，不换身份重试。令牌不得放入命令参数和日志，仅报告 HTTP 状态与脱敏错误。

## 单次 CLI 调用（`folio tool`）与阶段归属

在「宿主机 → 令牌」填写名称签发客户端令牌（`desk_`，令牌名用于署名，明文只显示一次，可单独吊销；升级后旧令牌获得相同管理权限，已吊销的不会恢复）。具备 `workflow:write` 权限的客户端令牌可调用 `POST /api/agent/v1/tasks/:id/close` 或 MCP `close_task`，必须传 `reason`；有流程任务还必须传 `expectedRunId`（无当前运行时显式传 `null`）。

需要无守护进程的单次 HTTP MCP 调用（含关闭 Folio MCP 注入的宿主机）时，使用 `folio tool`：

```bash
folio tool list [--json]
folio tool info <toolName> [--json]
folio tool call <toolName> [<jsonArgs>]
printf '{"taskId":"tsk_...","body":"..."}' | folio tool call add_comment
```

调整流程前，先用 `folio tool info patch_task_workflow` 查当前服务的操作字段和限制。不加 `--json` 时，`list` 与 `info` 仍显示原有文字。加 `--json` 后，`list` 输出紧凑的 `{"tools":[...]}` 对象（完整保留各可见工具字段），`info` 只输出当前令牌可见的所选工具对象（含 `name`、`description`、`inputSchema` 及扩展字段），两者均不含 JSON-RPC 外层。工具不存在、不可见、参数非法、响应异常或请求失败时以非零状态退出，仅在 stderr 输出脱敏错误，stdout 为空。完整安装与仅 CLI 安装的用法和输出一致。

在 POSIX shell 中，先确认 CLI 成功退出，再把结果交给 `jq`：

```bash
info=$(folio tool info add_comment --json) && printf '%s\n' "$info" | jq '.inputSchema'
```

`folio tool` 与 `folio attachment` 复用同一套凭据优先级，拒绝跟随重定向并脱敏已知令牌。每次 `folio tool call` 现场读取 `FOLIO_TASK_ID` 与 `FOLIO_STAGE_RUN_ID`，按非空值附带 `x-folio-task-id` 与 `x-folio-stage-run-id` 请求头且不篡改 `args.taskId`。

**服务端从阶段上下文头默认补齐 `taskId`（仅限 `desk_` MCP 调用）：**

- **16 个白名单工具允许省略 `taskId`**（须携带指向同一真实任务的成对 `x-folio-task-id` + `x-folio-stage-run-id` HTTP 请求头；请求体 `sourceTaskId`/`sourceStageRunId` 不可替代请求头，若同时传入须一致）：
  - **9 个只读阶段工具：** `get_task_context`、`get_task_comments`、`get_stage_runs`、`get_linked_task`（`linkedTaskId` 仍必填）、`get_review_brief`、`get_setup_context`、`list_setup_history`、`read_setup_history_session`、`get_dispatch_context`。
  - **7 个强锚点阶段写工具：** `update_comment_status`、`wait_for_task_events`、`dispatch_task`、`reject_stage`、`patch_task_workflow`（以上 4 个 `expectedRunId` 锚定工具在省略 `taskId` 时均须传非空字符串 `expectedRunId`）、`deliver_stage`、`submit_review_brief`（回退且省略 `stageRunId` 时按已确认同会话复用归一化并在事务内核验等于 `current_run_id`，旧阶段会话返回 `409`；显式传 `null`/空白/非字符串 `stageRunId` 返回 `400 bad_field`）。
- **18 个禁回退工具始终必须显式传入 `taskId`**（带阶段头省略时返回 `400 bad_field` 且零写入）：`add_comment`、`add_evidence`（跨任务写入同时须显式传 `stageRunId: null` 或目标运行）、`submit_setup_proposal`、`spawn_child_tasks`、`add_artifact`、`update_task`（`folio_run_` 窄写路径不变）、`close_task`、`start_workflow`、`attach_session`、`approve_stage`、`reset_reject_count`、`link_tasks`、`unlink_tasks`、`preview_task_template_migration`、`migrate_task_template`、`cancel_stage_wait`、`subscribe_task`、`unsubscribe_task`。
- **2 个全局可选过滤查询**（`list_task_events`、`list_model_switch_events`）永不补齐 `taskId`，省略继续查询全部任务。
- 显式 `taskId` 始终优先（显式传 `""`/纯空白/`null`/非字符串返回 `400 bad_field`）；残缺/伪造/跨单/头体冲突上下文返回 `400 bad_field` 且不泄露跨任务存在性；非对象 `params.arguments` 返回 `400 bad_field`；无头外部调用维持 `taskId cannot be empty.`。

管理令牌调用 `add_comment` / `POST /api/agent/v1/tasks/:id/comments` 或 `add_evidence` / `POST /api/agent/v1/tasks/:id/evidences` 时：

- 同任务同阶段调用会自动记录所属 `stageRunId`（对已确认同会话复用做归一化），`scope: "stage"` 评论默认绑定该阶段。
- 跨任务调用（上下文任务与目标 `taskId` 不同）或同任务跨阶段评论（`scope: "stage"` 指向其他阶段）若未显式传入 `stageRunId` 会返回 `400 bad_field`（传 `null` 表示不归属，或传目标任务合法 `stageRunId`；`scope: "stage"` 且 `stageRunId: null` 时须同时显式传 `scopeStageId`）。
- 未携带阶段上下文头或 `sourceTaskId` / `sourceStageRunId` 的外部调用保持不归属（`stageRunId: null`）。阶段令牌（`folio_run_`）始终忽略上下文头，显式传不匹配的 `stageRunId`、`sourceStageRunId` 或 `sourceTaskId` 返回 `403 forbidden`。
- **自动探测分发来源宿主机软亲和：** 当默认任务分发处于自动探测模式（未显式设置 `dispatch.config.connectionId`、未在 `modelCandidates` 中绑定宿主机且 `prj_folio_task` 未设 `defaultConnectionId`）时，`POST /api/agent/v1/tasks`（`autoStart: true` 且非 `attachSession`）、`POST /api/agent/v1/tasks/:id/start`、MCP `create_task` 与 `start_workflow` 接受可选的纯请求期请求头 `x-folio-source-server-id`（Paseo 守护进程 `serverId`，优先判定）和 `x-folio-source-agent-id`（Paseo 会话 ID；非 `folio_run_` 令牌下 `folio tool call` 与 stdio MCP 会自动从 `PASEO_AGENT_ID` 透传；空串、超 200 字符或含控制字符的值会被忽略）。当来源宿主机在线、唯一匹配且同时具备安全非 Git 目录（必要时自动创建 `~/.folio/tasks`）与可用模型时，第 0 阶段分发优先落位该宿主机；否则静默回退到现有默认选择规则，绝不阻断建单或启动。人类 Web API、外部事件、`attachSession`、初始化任务及分发完成后的后续业务阶段不受影响。

### 删除单条任务关联

`unlink_tasks` 仅限获授权且持有 `tasks:write` 的 `desk_` 客户端。阶段令牌和无该权限的客户端不能发现或调用此工具。即使带成对阶段头，`taskId` 和 `linkId` 也必须显式填写为非空字符串。

1. 运行 `folio tool list` 和 `folio tool info unlink_tasks`。用 `tasks:read` 权限调用 `get_task_context` 查询任一端，找到准确的 `links[].id`（不是对端任务编号），核对两端、方向、关系和解锁阶段（如有）。
2. 替换前序时，先建立并确认新阻塞已生效。只删除获授权的这一条关联，`taskId` 可填任一端：

   ```bash
   printf '%s' '{"taskId":"<endpoint-task-id>","linkId":"<link-id>"}' | folio tool call unlink_tasks
   ```

3. 回读两端，确认仅指定关联消失；结果未知时先回读，再判断是否重试。`{ "ok": true }` 表示删除成功，不代表远端代理已启动。删除 `blocks` 会清除对应收件箱提示（如有）并重算下游：还有阻塞就继续等待，否则按原规则推进或排队。上游未满足解锁条件就关闭，不会解除阻塞；删除 `relates_to` 或 `parent_of` 不会放行下游。补回关联不能撤回已发出的工作。

缺失或非法参数返回 `400 bad_field`。任务不存在或与关联无关、关联不存在或重复删除均返回 `404 not_found`，不改数据。

## 宿主机 MCP 注入、系统提示词与上下文预算

- **开启 MCP 注入：** Folio 为阶段 Agent 配置 HTTP MCP 与一次性 `folio_run_` 令牌。外部客户端默认不接入；如需管理，请配置 `desk_` 管理员令牌调用 `POST /api/agent/v1/mcp`。
- **关闭 MCP 注入：** Folio 仅向阶段 Agent 传递 `FOLIO_TASK_ID` 与 `FOLIO_STAGE_RUN_ID`（不传 `FOLIO_BASE_URL`、`FOLIO_TOKEN`、`mcpServers` 或 `toolPolicy`）。新建与同会话复用续跑提示词均保持精简首读口径，不再附带未注入说明或长段凭据禁令；`get_task_context`（`mode: "stage"`）省略 `rules.authGuidance`，保持 `deliveryGuidance`、`rejectGuidance`、`readMore.attachments` 与评论通知动作行简洁。
- **宿主机系统提示词：** 每个宿主机在「宿主机」详情页支持可选**系统提示词**（首尾去空白后最多 20,000 字，纯空白视同清空）。无论是否开启 MCP 注入，非空时都会在新建阶段 Agent 时透传至 Paseo 原生 `config.systemPrompt`（留空时不传）；修改或清空仅影响后续新建会话，不重启或修改运行中及续跑会话。
- **阶段指令：** 已知支持原生系统提示词的提供方按宿主机、角色、阶段指令的顺序接收固定指令。开场只标识任务、引导首读，不重复固定指令或内联任务详情。其他提供方仅在首条消息接收角色和阶段指令一次，宿主机提示词不移入对话。阶段指令由任务冻结的共享规程与本地补充组成。同阶段重入时，指令变更或无法确认旧会话仍具备指令，则新建会话。因限流换模型时，仅在目标能保留指令且安全时沿用原对话；送达不明先核实，不重复派发。
- **上下文预算（`get_task_context`）：** 精简首读（`mode: "stage"` 或 `GET /api/agent/v1/tasks/:id/context` 传 `mode=stage`）返回运行规则、打回或换模型交接及摘要计数，不带历史预览。无论经哪个通道派发，省略已随派发提供的阶段指令时标出 `promptTemplateInPrompt: true` 与 `promptTemplateLength`。按 `readMore.omitted` 指引，用同一 `runId` 加 `mode: "stage", includeOmitted: true` 回读被省略的原文及共享规程版本；`mode: "full"` 查看的是当前配置，而不是历史派发原文。经确认复用原会话时，未变更的任务说明与验收标准也可省略（标出 `descriptionInSession` / `acceptanceCriteriaInSession` 与长度元数据）。MCP 中阶段令牌可省略 `taskId` 且只能指定自身 `runId`；未注入 MCP 时预配 `admin` 令牌仍可按任务 ID 首读并交付。仅在存在附件时输出 `readMore.attachments`。省略 `mode` 返回不超过 48 KiB 的有界视图及省略计数与指引（`promptTemplateLength` 为 UTF-16 单元数）。`mode: "full"` 中评论和运行仍各预览最近 20 条，原文通过 `get_task_comments` 与 `get_stage_runs` 读取。`get_linked_task` 同样支持有界默认视图及 `mode: "full"`。
- **按需结构化证据：** 模板或阶段明确需要时，通过 `add_evidence` 或 `POST /api/agent/v1/tasks/:id/evidences` 记录实际核验结果（必填 `kind`：`diff`/`check`/`review`/`note` 与 `title`；可选结果、摘要、命令、变更文件、产物/附件引用及按稳定键或 1 起序号关联的验收项）。阶段令牌绑定自身开放运行。精简首读始终返回 `evidenceSummary` 计数，省略默认 `rules.evidenceGuidance`，仅在已有证据时返回 `readMore.evidences`（正文经 `GET /api/agent/v1/tasks/:id/evidences` 或 `mode: "full"` 读取）。`criteriaRefs[].currentItemKey` 指向可确认的当前验收项，历史或无法确认的关联为 `null`（保留查阅但不计入当前覆盖）。

### 读取直接关联任务的评论

`get_linked_task`（或 `GET /api/agent/v1/tasks/:id/linked/:linkedTaskId`）最多返回 20 条精选评论和 20 条近期运行的预览。预览正文保留至多 200 个 UTF-16 单元，截短后加省略号。`truncated`、长度字段（评论 `bodyLength` 为脱敏后长度）及 `commentsMeta` / `runsMeta` 标出截短或省略。默认视图脱敏后不超过 49,152 个 UTF-8 字节；`mode: "full"` 取消整体体积限制，不展开历史预览全文。

- **读一条：** 将条目的 `id` 作为 `commentId`，调用 `get_task_comments({ taskId, linkedTaskId, commentId })`，或 `GET /api/agent/v1/tasks/:id/linked/:linkedTaskId/comments/:commentId`。响应 `{ comment }` 含脱敏全文、`truncated: false` 及脱敏后的 UTF-16 长度。
- **翻找其他评论：** 从 `get_task_comments({ taskId, linkedTaskId })` 或 `GET /api/agent/v1/tasks/:id/linked/:linkedTaskId/comments` 另起首页，首读不传 `beforeId` 和 `full`。精选预览不是连续页；保持过滤条件（`kind`、`status`、`scope`、`onlyOpen`）不变，只用该列表的 `nextBeforeId` 作为下一次的 `beforeId`。页内按时间正序，同时间按写入顺序；`limit` 默认 20（1–100）。关联列表传 `full=true` 返回 `400 bad_field`；MCP 省略 `linkedTaskId` 时仍读取本任务，支持 `full: true`。
- **不换源任务或凭据：** `taskId` / `:id` 始终为源任务。MCP 阶段令牌或已校验成对阶段头的客户端可省略源，关联目标必须显式传入。客户端需有 `tasks:read`。每次读取均校验任一方向的直接边；自指、无边、解绑后二次读或间接关联返回 `403 not_linked`。私密审阅记录和简报附件不入结果，错属、隐藏或不存在的评论 ID 和游标返回 `404 not_found`。该读法不授予关联运行全文读取或跨任务写入权限。

## 外部事件 Webhook

在「外部事件」页新建事件源以获取一次性密钥与 Webhook 地址（取浏览器当前源 `window.location.origin`，不是 `FOLIO_AGENT_BASE_URL`）：

```text
POST <当前源>/api/hooks/events/<sourceId>
X-Folio-Signature-256: sha256=<原始请求体的 hmac-sha256>
```

同时支持 `X-Hub-Signature-256` 与 `Authorization: Bearer <secret>`；签名不通过返回 `401`。人登录后可用 `POST /api/events/ingest` 或 `POST /api/events/dry-run` 试路由；管理员代理可调 `POST /api/agent/v1/events/ingest`、`POST /api/agent/v1/events/dry-run` 或 MCP `ingest_external_event`。同一外部键会归并到活跃任务，规则可指定项目、模板与是否自动启动流程。

### 终态归并释放与路由规则

- 活跃任务按 `(project_id, external_namespace, external_ref)` 占用归并键；任务进入 `done` 或 `closed` 时自动归档并释放活跃占用（保留 `externalRef` / `externalUrl` / `externalSourceId` 供溯源），后续新 CI 失败、重开工单或长期复用 PR 可正常新建任务而不撞车；`comment_only` 在无活跃任务时返回 `ignored`，不再向已结单任务追加评论。
- 路由至默认项目 `prj_folio_task` 时，先查默认项目内活跃任务，未命中再查找带分发阶段溯源证据的跨项目活跃任务；遇多个候选冲突返回 `409 ambiguous_external_target`，不按时间猜测。
- 路由匹配 `match` 支持 `eventTypes`、`labelsAny`、`authors`（精确匹配内容作者）、`titleContains`、`priorities`（仅用于路由筛选，不覆写任务 `priority`）及 `payloadEquals`（点路径标量相等）。

### 原生 GitHub Webhook 事件（`sourceType: "github"`）

GitHub 适配器原生支持 12 类 `X-GitHub-Event`，未命中规则时按事件语义执行保守默认动作：

- **握手校验**：`ping` → `webhook.ping`（HTTP `200`、`status: "processed"`、`task: null`、`runSummary.outcome: "acknowledged"`，不走路由不建单，兼容无 `repository` 的组织级 Webhook）。
- **工单与 PR**：`issues`（`issue.opened` / `issue.reopened` / `issue.updated`，`issue.closed` / `issue.deleted` 默认 `comment_only`）、`pull_request`（`mr.opened` / `mr.ready_for_review` / `mr.reopened` / `mr.updated`，`mr.converted_to_draft` / `mr.merged` / `mr.closed` 默认 `comment_only`）、`issue_comment`（`issue.commented`，`deleted` 降噪忽略）。
- **代码评审**：`pull_request_review`（`mr.review_changes_requested` 默认 `create_or_update`；`mr.review_approved` / `mr.review_commented` / `mr.review_submitted` / `mr.review_dismissed` / `mr.review_edited` 默认 `comment_only`；空正文 `commented` 降噪忽略）、`pull_request_review_comment`（`mr.review_comment` / `mr.review_comment_edited` 默认 `comment_only`，`deleted` 降噪忽略）。
- **持续集成与检查**：`workflow_run`（失败白名单 `failure`/`timed_out`/`startup_failure`/`action_required` → `ci.workflow_failed`；`success` → `ci.workflow_succeeded` 默认 `comment_only`）、`check_suite`（`ci.check_suite_failed` 默认 `ignore` 防与 `workflow_run` 重复建单，可配 `folio.appSlug` 显式接第三方 CI；`ci.check_suite_succeeded` 默认 `comment_only`）、`check_run`（`ci.check_run_failed` 默认 `ignore`；`ci.check_run_succeeded` 默认 `comment_only`）。排队中、运行中及 `cancelled`/`skipped`/`neutral`/`stale` 均自动降噪且 `error: null`。
- **发版与安全告警**：`release`（`release.published` / `release.prereleased` 默认 `ignore`；`release.edited` / `release.unpublished` / `release.deleted` 默认 `comment_only`；草稿发版及 `created`/`released`/`prereleased` 动作自动降噪——预发布转正式版的 `released` 本期不单独建单以避免直接发布双发）、`dependabot_alert`（`security.dependabot_opened` / `security.dependabot_reopened`；`security.dependabot_fixed` / `security.dependabot_dismissed` 默认 `comment_only`）、`code_scanning_alert`（`security.code_scanning_opened` / `security.code_scanning_reopened`；`security.code_scanning_fixed` / `security.code_scanning_dismissed` 默认 `comment_only`）。
- **保留只读匹配视图 `folio.*`**：规则求值时自动提供防伪造的 `folio.*` 标量视图（`folio.repo`、`folio.event`、`folio.action`、`folio.sender`、`folio.sha`、`folio.branch`、`folio.headBranch`、`folio.baseBranch`、`folio.draft`、`folio.merged`、`folio.isPullRequest`、`folio.authorIsBot`、`folio.senderIsBot`、`folio.isBot`、`folio.conclusion`、`folio.workflow`、`folio.workflowId`、`folio.appSlug`、`folio.appId`、`folio.severity`），强制覆盖原始载荷同名顶层 `folio` 字段且不污染落库 `payload_json`。

### 出站通知 Webhook

在「外部事件」页头切换到「出站通知」（`/events?tab=outbound`），可配置带 `X-Folio-Signature-256` 签名的标准 JSON（`schemaVersion: 1`）出站任务事件通知，通过轻量中继对接飞书、企微、Telegram 机器人或外部工单回写。目标地址与签名密钥保存在 `secrets.json`（`0600`），保存或轮换后不再明文回显；默认仅允许公开 HTTPS 并拦截内网、云元数据、重定向与自环，对接本机或内网中继须显式配置 `FOLIO_WEBHOOK_ALLOWED_ORIGINS`。出站通知仅限已登录人类工作台管理（公网暴露前请启用站点口令），示例模式禁止任何真实外呼。

## 普通会话按任务 ID 订阅提醒（`session_watches:write`）

普通交互 Paseo 会话统一使用现有 `desk_` API 令牌的细粒度权限 **`session_watches:write`**（共 13 项权限）订阅 Folio 任务提醒（需人工处理、异常待查、完成或关闭）。旧专用 `folio_watch_` 令牌与 `/api/session-watches/grants*` 管理入口已退役（`401` / `404`）。

- **权限、预设与一次性升级：**
  - `session_watches:write` 属于「任务与协作」模块下的**高危**独立权限，无任何蕴含关系（仅返回订阅所需的最小任务进度，不含 `tasks:read` 或评论/证据/附件/历史）。
  - **代订风险：** 持有 `session_watches:write` 的调用方可显式指定其他普通交互对话（`paseoAgentId` 及可选 `serverId`/`connectionId`），可能使对方在未主动要求的情况下收到任务信息并被唤醒。订阅记录与回执按 `tokenId` 与 `sourceKind`（`manual` / `creation`）严格隔离，即使两枚全权令牌也互不可见、互不可退。
  - 新签 `paseo_plugin`（9 项）与 `full_admin`（13 项）预设包含 `session_watches:write`；`readonly` 与 `worker` 不含。首次从 12 项旧库升级时，仅对权限集合**严格等于**旧 12 项全集的令牌补入第 13 项（保留原哈希、有效期与吊销状态）；旧受限令牌（含旧 8 项插件令牌）绝不自动扩权。
  - `/health` 与 `/api/meta` 一致声明 `siteId` 与 `capabilities: { sessionWatches: 1, sessionWatchHandoff: 1 }`。`GET /api/agent/v1/token` 增量返回 `sessionWatchInvalidationGen`（`Cache-Control: no-store`）。
- **手动订阅接口与 MCP 工具（`desk_` + `session_watches:write`；`folio_run_` 返回 `403`）：**
  - `POST /api/agent/v1/session-watches`（MCP `subscribe_task`）：`{ taskId, paseoAgentId?, serverId?, connectionId? }`。
  - `GET /api/agent/v1/session-watches`（MCP `list_task_subscriptions`）：`{ paseoAgentId?, serverId?, connectionId? }`。
  - `DELETE /api/agent/v1/session-watches/:taskId`（MCP `unsubscribe_task`）：`{ taskId, paseoAgentId?, serverId?, connectionId? }`，支持离线退订且零唤醒。
  - 省略全部显式目标字段时读取 `x-folio-source-agent-id`（及可选 `x-folio-source-server-id`）；任一显式字段出现即忽略环境头且 `paseoAgentId` 必填。多在线命中或多别名未指 `connectionId` 返回 `409`；无命中且有未排除离线连接返回 `503 paseo_unreachable`；已归档、后台或阶段会话返回 `403 session_watch_ineligible`。`subscribe_task` 与 `unsubscribe_task` 始终要求显式 `taskId`（不从阶段上下文头补齐）。
- **建单提醒意愿、5 个交接操作与人类切点控制面：**
  - 仅 Agent REST `POST /api/agent/v1/tasks` 接受可选 `creationWatchIntent: { handoffId, siteId, serverId, paseoAgentId, connectionId?, wakeEnabled, expiresAt? }`（MCP `create_task`、人类建单、子任务与初始化建单显式携带均返 `400`）。`wakeEnabled: false` 不写证明且不要求订阅权。
  - 5 个交接路由（`desk_` + `session_watches:write`）：`POST /api/agent/v1/session-watch-handoff/watches`、`POST /api/agent/v1/session-watch-handoff/migrations`（`mode: "preflight" | "final"`）、`GET /api/agent/v1/session-watch-handoff/receipts/:handoffId`、`POST /api/agent/v1/session-watch-handoff/watches/:taskId/cancel`、`POST /api/agent/v1/session-watch-handoff/invalidate`。
  - 人类切点控制面（`folio_session` + CSRF + 同源，Bearer 返回 `401`）：`POST /api/session-watches/cutovers`、`GET /api/session-watches/cutovers`、`DELETE /api/session-watches/cutovers/:id`。规范校验公式：
    - `recordKey = sha256("folio-session-watch-record:v1\n" + canonicalJson([1, siteId, serverId, fullAgentId, taskId, canonicalBusinessBaseUrl, normalizeIsoUtc(legacyCreatedAt)]))`
    - `coreDigest = sha256("folio-session-watch-core:v1\n" + canonicalJson(normalizedRecord))`（严格白名单，不含 `connectionId`，缺省可选字段归一为 `null`/`null`/`0`）。
  - 交接流程：停旧发送并核清在途 SDK/CLI → 人类冻结切点清单 → 新令牌 `preflight` → `final` → 收到持久 `accepted` 回执后退役本地旧账。
- **投递语义与不保证项：**
  - `manual` 与 `creation`（含 `migration`）按 `(serverId, paseoAgentId, taskId)` 共享物理投递头，按真实轮次（`inbox_notification_state.entered_seq` 或规范终态事件 seq）合并提醒，固定 `activeTurnBehavior: "queue"` 与 `messageId = folio-watch:v2:<headId>:<kind>:s<eventSeq>:<sha256[0:10]>`。
  - 发送前预检 `nonAgentMessageQueue === true`；不支持则保持排队、不调用 `send()`、不置未知标记。查证仅认宿主原生身份（`item.id`/`clientMessageId`、载荷哈希、`epoch` 与原生序号锚点），无墙钟截断。任一结果不明的发送锁存 `has_unknown_attempt = 1`，仅做只读退避查证，零盲发零换键。
  - **已知不保证项：** ① 若宿主 `send` 默认 `unarchive = true`，最后核验至宿主准入飞行窗内发生归档且 Folio 尚未获知时，请求仍可能入队并解档；② 停旧排空前的并存期不追溯去重；③ 切点前缺独立因果证明的旧轮次保持 `pending(delivery_unverified)` 待核，直至旧轮退出或真实新边沿到达；④ 无口令站点的控制面独立性等同本机/可达主机边界，需隔离本机插件时请启用站点口令。

## 已弃用的遗留兼容入口

以下入口仍保留兼容并输出非破坏性弃用警告（CLI/MCP 写 stderr，HTTP 路由返回 `Deprecation: true` 与 `Warning` 响应头），将在后续独立版本移除：

- `npm run desk`：改用 `POST /api/agent/v1/mcp` 或 `/api/agent/v1/*` REST。
- stdio MCP 遗留发现回退（`list_my_tasks`、`post_progress`、`submit_for_review` 及 REST 回退 `add_artifact`）：改用 HTTP MCP `list_tasks`、`add_comment`、`add_artifact` 与 `deliver_stage`。
- 旧 CLI 环境变量别名 `DESK_URL` / `DESK_TOKEN`：改用 `FOLIO_BASE_URL` / `FOLIO_TOKEN`。
- `POST /api/agent/v1/tasks/:id/progress` 与 `POST /api/agent/v1/tasks/:id/submit`：改用 `POST /api/agent/v1/tasks/:id/comments`、`PATCH /api/agent/v1/tasks/:id` 或 `POST /api/agent/v1/tasks/:id/deliver`。
