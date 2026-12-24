# Folio 接口与 MCP 参考

[English](api-reference.md) · [返回中文 README](../README.zh-CN.md)

本索引汇总 Folio 面向外部集成方、自动化脚本与编码代理的核心接口与鉴权边界。

## 鉴权与信任边界

- **人类 Web 接口（`/api/*`，不含 `/api/agent/*` 与 `/api/hooks/*`）**：使用 HttpOnly `folio_session` Cookie 鉴权；所有变更请求同时校验 `x-desk-csrf` 与同主机 `Origin`。界面语言协商使用请求头 `x-folio-language`（`en` 或 `zh-CN`）。
- **代理接口（`/api/agent/v1/*`）**：仅接受 `Authorization: Bearer <token>`（不接受浏览器会话 Cookie）。代理 REST 与 MCP 的 Schema 及系统响应统一采用英文契约。
  - **阶段令牌（`folio_run_...`）**：绑定单次开放阶段运行（仅允许 `STAGE_TOOLS` 与该阶段显式授权的条件工具）。
  - **客户端管理令牌（`desk_...`）**：拥有 `/api/agent/v1/*` 与 `POST /api/agent/v1/mcp` 的全局管理权限，可代过 `human_only` 阶段，也可通过 REST 拍板结构化审阅简报（`POST /api/agent/v1/tasks/:id/briefs/:briefId/decide`）及验收/退回无流程任务与已交付的 `auto_advance=0` 末段工作流任务（`POST /api/agent/v1/tasks/:id/accept`、`POST /api/agent/v1/tasks/:id/reject-unstaged`，MCP 不暴露 `accept_task`）；不能读取密钥、修改站点口令，也不能调用 `POST /api/agent/v1/tasks/:id/done`。
- **限时只读进展链接**：公开地址 `/share#<token>` 调用 `GET /api/share` 时仅通过请求头 `X-Folio-Share-Token` 传递凭据，不放进 URL 查询参数。
- **Host 白名单**：默认仅接受环回地址（`127.0.0.1`、`localhost`、`::1`）或 `DESK_ALLOWED_HOSTS` 点名放行的主机名（禁止 `*`）。

## 健康检查与运行态元信息

| 方法与路径 | 鉴权 | 核心字段 |
| --- | --- | --- |
| `GET /health` | 无 | `ok`、`demo`、`sdk`、`version`（来自 `package.json` 的当前 Folio 运行版本）、`capabilities`（`reviewBriefs`、`adminAccept`） |
| `GET /api/meta` | 无 | `name`、`demo`、`authRequired`、`dataDirName`、`appVersion`、`sdkVersion`、`sdkPin`、`sdkOk`、`suggestedUrl` |

## Agent MCP

### HTTP MCP（推荐）

- **端点**：`POST /api/agent/v1/mcp`（`GET` 返回 `405 Method Not Allowed` 与 `Allow: POST`）。
- **协议**：JSON-RPC 2.0（`initialize`、`ping`、`notifications/initialized`、`tools/list`、`tools/call`）。`initialize` 返回 `serverInfo: { name: "folio", version: "<appVersion>" }`。
- **令牌作用域**：
  - `folio_run_` 阶段令牌仅暴露 `STAGE_TOOLS` 与当前阶段启用的条件工具（`reject_stage`、`update_task`、`spawn_child_tasks`、`patch_task_workflow`、`SETUP_TOOLS`、`DISPATCH_TOOLS`）；任务级调用可省略 `taskId`，且只能查询自身 `runId`。
  - `desk_` 管理令牌暴露 `STAGE_TOOLS`、`spawn_child_tasks`、`SETUP_TOOLS`、`DISPATCH_TOOLS` 与 `ADMIN_TOOLS`，并要求显式传入 `taskId`。

### 工具目录（`shared/agent-tools.ts`）

| 分组 | 工具名 |
| --- | --- |
| 阶段基础（`STAGE_TOOLS`） | `get_task_context`、`get_task_comments`、`get_stage_runs`、`get_linked_task`、`add_comment`、`update_comment_status`、`add_artifact`、`add_evidence`、`submit_review_brief`、`get_review_brief`、`deliver_stage`、`wait_for_task_events` |
| 阶段条件授权 | `reject_stage`（存在前置阶段时）、`update_task`（启用 `allowAgentEditTask` 时）、`spawn_child_tasks`（启用 `allowAgentSpawnTasks` 时）、`patch_task_workflow`（启用 `allowAgentEditFutureStages` 时） |
| 初始化提案（`SETUP_TOOLS`） | `get_setup_context`、`list_setup_history`、`read_setup_history_session`、`submit_setup_proposal` |
| 任务分发（`DISPATCH_TOOLS`） | `get_dispatch_context`、`dispatch_task` |
| 管理工具（`ADMIN_TOOLS`） | `get_inbox`、`list_projects`、`create_project`、`update_project`、`get_scheduling_settings`、`update_scheduling_settings`、`list_templates`、`create_template`、`update_template`、`delete_template`、`list_tasks`、`create_task`、`update_task`、`close_task`、`start_workflow`、`attach_session`、`patch_task_workflow`、`approve_stage`、`reject_stage`、`reset_reject_count`、`link_tasks`、`list_connections`、`ingest_external_event`、`list_external_events`、`list_schedules`、`preview_task_template_migration`、`migrate_task_template`、`get_model_switch_config`、`update_model_switch_config`、`test_model_switch`、`list_model_switch_events`、`list_task_events`、`cancel_stage_wait`、`create_setup_task`、`get_dispatch_config`、`update_dispatch_config`、`list_task_types`、`create_task_type`、`update_task_type`、`get_project_metrics`、`list_roles`、`get_role`、`create_role`、`update_role`、`delete_role` |

### stdio MCP 适配器

```bash
FOLIO_BASE_URL=http://127.0.0.1:47321 FOLIO_TOKEN=desk_... npm run mcp
```

将 `tools/list` 与 `tools/call` 代理至 `POST /api/agent/v1/mcp`，并在 `initialize` 返回同一 `serverInfo.version`。

## Agent REST 速查（`/api/agent/v1/*`）

| 模块 | 路由 | 适用令牌 |
| --- | --- | --- |
| 任务与上下文 | `GET /tasks`、`POST /tasks`、`GET /tasks/:id`、`PATCH /tasks/:id`、`DELETE /tasks/:id`、`GET /tasks/:id/context`（`mode=stage\|full`、`includeOmitted=true`）、`GET /tasks/:id/linked/:linkedTaskId`、`GET /inbox` | 阶段（本任务只读/上下文/授权改正文）/ 管理 |
| 评论、运行、产物与证据 | `GET/POST /tasks/:id/comments`、`GET/PATCH/DELETE /tasks/:id/comments/:commentId`（评论追加不可变，`DELETE` 返回 `403 forbidden`）、`GET /tasks/:id/runs`、`GET /tasks/:id/runs/:runId`、`POST /tasks/:id/artifacts`、`GET/POST /tasks/:id/evidences` | 阶段（本任务）/ 管理 |
| 结构化审阅简报 | `GET/POST /tasks/:id/briefs`、`GET /tasks/:id/briefs/:briefId`、`POST /tasks/:id/briefs/:briefId/decide`、`PATCH /tasks/:id/briefs/:briefId/annotations/:annId` | 阶段（读取与提交简报）/ 管理（含拍板与批注状态更新） |
| 流程与阶段控制 | `POST /tasks/:id/start`、`POST /tasks/:id/attach-session`、`POST /tasks/:id/deliver`、`POST /tasks/:id/reject`（阶段令牌）、`POST /tasks/:id/accept`（管理 REST）、`POST /tasks/:id/reject-unstaged`（管理 REST）、`POST /tasks/:id/stages/:stageId/approve`、`POST /tasks/:id/stages/:stageId/reject`、`POST /tasks/:id/reject-count/reset`、`POST /tasks/:id/workflow/patch`、`POST /tasks/:id/close`、`POST /tasks/:id/child-tasks`、`POST /tasks/:id/stage-wait`、`POST /tasks/:id/stage-wait/cancel`、`GET /tasks/:id/template-migration/preview`、`POST /tasks/:id/template-migration` | 阶段（受权操作）/ 管理 |
| 任务类型 | `GET/POST /task-types`、`PATCH /task-types/:id` | 阶段（仅只读 `GET`）/ 管理 |
| 任务关联 | `POST /tasks/:id/links`、`PATCH/DELETE /tasks/:id/links/:linkId` | 管理 |
| 项目、度量与流程模板 | `GET/POST /projects`、`PATCH/DELETE /projects/:id`、`GET /insights`、`GET/POST /templates`、`POST /templates/seed-defaults`、`GET/PATCH/DELETE /templates/:id`、`GET /templates/:id/references`、`GET /templates/:id/audits` | 管理 |
| 全局角色 | `GET/POST /roles`、`GET/PATCH/DELETE /roles/:id`、`GET /roles/:id/references` | 管理 |
| 调度、分发与换模型 | `GET/PATCH /settings/scheduling`、`GET/PATCH /settings/dispatch`、`GET /tasks/:id/dispatch/context`、`POST /tasks/:id/dispatch`、`GET/PUT /model-switch/config`、`POST /model-switch/config/reset-builtins`、`GET/DELETE /model-switch/cooldowns`、`POST /model-switch/test`、`GET /model-switch/events` | 管理（分发上下文/派发也对授权阶段开放） |
| 初始化提案 | `POST /setup-task`、`GET /tasks/:id/setup-proposal/context`、`POST /tasks/:id/setup-proposal`、`POST /tasks/:id/setup-proposal/history/sessions`、`POST /tasks/:id/setup-proposal/history/session` | 管理 / 初始化阶段 |
| 宿主机、定时任务与事件 | `GET /connections`、`GET /connections/:id/catalog`、`GET /schedules`、`GET /task-events`、`GET /task-events/stream`（SSE）、`GET/POST /event-sources`、`PATCH/DELETE /event-sources/:id`、`GET /events`、`POST /events/dry-run`、`POST /events/ingest` | 管理 |

注：`POST /api/agent/v1/tasks/:id/done` 始终以 `403 human_accept_required` 拒绝代理调用；`folio_run_` 阶段令牌禁止调用 `POST /api/agent/v1/tasks/:id/accept`、`POST /api/agent/v1/tasks/:id/reject-unstaged`、`POST /api/agent/v1/tasks/:id/briefs/:briefId/decide` 及 `PATCH /api/agent/v1/tasks/:id/briefs/:briefId/annotations/:annId`。具备 `canApproveHumanStages` 的 `desk_` 管理令牌可通过 REST 调用 `/accept`（同时覆盖无流程待验收任务与末段已交付的 `auto_advance=0` 工作流阶段）、`/reject-unstaged` 与 `/briefs/:briefId/decide`（保持 `actor_type = "agent"` 真实归因，并遵守 `409 paseo_unreachable` 与 `409 review_brief_pending` 门禁）。

## 流式任务附件 HTTP 数据面

始终通过 HTTP 直接流式传输文件字节，不经过 MCP 或 JSON/base64，也不跟随重定向。

| 操作 | 路由 | 说明 |
| --- | --- | --- |
| 上传 | `POST /api/agent/v1/tasks/{taskId}/attachments` | 流式 `multipart/form-data`，单个非空 `file` 字段，上限 25 MiB（成功 `201` 返回 `attachment.id` 与 `attachment.sha256`；空文件 `400 bad_file`；超限 `413 too_large`） |
| 下载本任务附件 | `GET /api/agent/v1/tasks/{taskId}/attachments/{attachmentId}` | 原始字节流（`200`），可用时校验长度或 SHA-256 |
| 下载一跳关联任务附件 | `GET /api/agent/v1/tasks/{taskId}/linked/{linkedTaskId}/attachments/{attachmentId}` | 阶段令牌将自身 `taskId` 放在前段 |

凭据解析规则遵循 `shared/env-contract.ts`：
- **阶段内**（`FOLIO_TASK_ID` 或 `FOLIO_STAGE_RUN_ID` 非空）：有 `FOLIO_TOKEN` 时只配对使用 `FOLIO_BASE_URL`；否则从 `FOLIO_CONFIG_PATH` 或 `~/.config/folio/config.json` 成对读取 `baseUrl` 和 `token`。
- **阶段外**：依次取 `FOLIO_BASE_URL`（回退已弃用 `DESK_URL`）与 `FOLIO_TOKEN`（回退已弃用 `DESK_TOKEN`），仅缺项时读个人配置补齐。

## 外部事件 Webhook

在「外部事件」页新建事件源以获取一次性密钥与 Webhook 地址：

```text
POST <当前源>/api/hooks/events/<sourceId>
X-Folio-Signature-256: sha256=<原始请求体的 hmac-sha256>
```

同时支持 `X-Hub-Signature-256` 与 `Authorization: Bearer <secret>`；签名不通过返回 `401`。人登录后可用 `POST /api/events/ingest` 试路由；管理员代理可调 `POST /api/agent/v1/events/ingest` 或 MCP `ingest_external_event`。

## 已弃用的遗留兼容入口

以下入口仍保留兼容并输出非破坏性弃用警告（CLI/MCP 写 stderr，HTTP 路由返回 `Deprecation: true` 与 `Warning` 响应头），将在后续独立版本移除：

- `npm run desk`：改用 `POST /api/agent/v1/mcp` 或 `/api/agent/v1/*` REST。
- stdio MCP 遗留发现回退（`list_my_tasks`、`post_progress`、`submit_for_review` 及 REST 回退 `add_artifact`）：改用 HTTP MCP `list_tasks`、`add_comment`、`add_artifact` 与 `deliver_stage`。
- 旧 CLI 环境变量别名 `DESK_URL` / `DESK_TOKEN`：改用 `FOLIO_BASE_URL` / `FOLIO_TOKEN`。
- `POST /api/agent/v1/tasks/:id/progress` 与 `POST /api/agent/v1/tasks/:id/submit`：改用 `POST /api/agent/v1/tasks/:id/comments`、`PATCH /api/agent/v1/tasks/:id` 或 `POST /api/agent/v1/tasks/:id/deliver`。
