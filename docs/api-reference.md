# Folio API & MCP Reference

[中文](api-reference.zh-CN.md) · [Back to README](../README.md)

This index summarizes Folio's external interfaces for integrations, automation, and coding agents.

## Authentication and trust boundaries

- **Human Web API (`/api/*`, excluding `/api/agent/*` and `/api/hooks/*`)**: Authenticated via HttpOnly `folio_session` cookie. Mutating requests also require `x-desk-csrf` and a same-host `Origin` header. Language negotiation uses `x-folio-language` (`en` or `zh-CN`).
- **Agent API (`/api/agent/v1/*`)**: Accepts `Authorization: Bearer <token>` only (never session cookies). All agent REST and MCP schemas and responses are standardized in English.
  - **Stage token (`folio_run_...`)**: Scoped to one open stage run (`STAGE_TOOLS` plus any conditional capabilities enabled on that stage).
  - **Admin client token (`desk_...`)**: Global management scope across `/api/agent/v1/*` and `POST /api/agent/v1/mcp`, including approving `human_only` stages, deciding structured review briefs (`POST /api/agent/v1/tasks/:id/briefs/:briefId/decide`), and accepting/rejecting unstaged tasks as well as accepting delivered `auto_advance=0` final workflow stages over REST (`POST /api/agent/v1/tasks/:id/accept`, `POST /api/agent/v1/tasks/:id/reject-unstaged`, without exposing `accept_task` in MCP). Cannot read secrets, change site passphrases, or call `POST /api/agent/v1/tasks/:id/done`.
- **Read-only task progress share links**: Public `/share#<token>` links pass the token in the `X-Folio-Share-Token` request header (never in query parameters) when calling `GET /api/share`.
- **Host allowlist**: Requests must arrive on loopback (`127.0.0.1`, `localhost`, `::1`) or a hostname explicitly listed in `DESK_ALLOWED_HOSTS` (wildcard `*` is forbidden).

## Health and runtime metadata

| Method & Path | Auth | Key fields |
| --- | --- | --- |
| `GET /health` | None | `ok`, `demo`, `sdk`, `version` (running Folio version from `package.json`), `capabilities` (`reviewBriefs`, `adminAccept`) |
| `GET /api/meta` | None | `name`, `demo`, `authRequired`, `dataDirName`, `appVersion`, `sdkVersion`, `sdkPin`, `sdkOk`, `suggestedUrl` |

## Agent MCP

### HTTP MCP (recommended)

- **Endpoint**: `POST /api/agent/v1/mcp` (`GET` returns `405 Method Not Allowed` with `Allow: POST`).
- **Protocol**: JSON-RPC 2.0 (`initialize`, `ping`, `notifications/initialized`, `tools/list`, `tools/call`). `initialize` reports `serverInfo: { name: "folio", version: "<appVersion>" }`.
- **Token scoping**:
  - `folio_run_` stage tokens advertise `STAGE_TOOLS` plus only the conditional tools enabled on that stage (`reject_stage`, `update_task`, `spawn_child_tasks`, `patch_task_workflow`, `SETUP_TOOLS`, `DISPATCH_TOOLS`). Stage tokens may omit `taskId` on task-scoped calls and may only query their own `runId`.
  - `desk_` admin tokens advertise `STAGE_TOOLS`, `spawn_child_tasks`, `SETUP_TOOLS`, `DISPATCH_TOOLS`, and `ADMIN_TOOLS`, and require explicit `taskId` where applicable.

### Tool catalog (`shared/agent-tools.ts`)

| Group | Tools |
| --- | --- |
| Stage base (`STAGE_TOOLS`) | `get_task_context`, `get_task_comments`, `get_stage_runs`, `get_linked_task`, `add_comment`, `update_comment_status`, `add_artifact`, `add_evidence`, `submit_review_brief`, `get_review_brief`, `deliver_stage`, `wait_for_task_events` |
| Conditional stage tools | `reject_stage` (when an earlier stage exists), `update_task` (when `allowAgentEditTask` is enabled), `spawn_child_tasks` (when `allowAgentSpawnTasks` is enabled), `patch_task_workflow` (when `allowAgentEditFutureStages` is enabled) |
| Setup (`SETUP_TOOLS`) | `get_setup_context`, `list_setup_history`, `read_setup_history_session`, `submit_setup_proposal` |
| Dispatch (`DISPATCH_TOOLS`) | `get_dispatch_context`, `dispatch_task` |
| Admin (`ADMIN_TOOLS`) | `get_inbox`, `list_projects`, `create_project`, `update_project`, `get_scheduling_settings`, `update_scheduling_settings`, `list_templates`, `create_template`, `update_template`, `delete_template`, `list_tasks`, `create_task`, `update_task`, `close_task`, `start_workflow`, `attach_session`, `patch_task_workflow`, `approve_stage`, `reject_stage`, `reset_reject_count`, `link_tasks`, `list_connections`, `ingest_external_event`, `list_external_events`, `list_schedules`, `preview_task_template_migration`, `migrate_task_template`, `get_model_switch_config`, `update_model_switch_config`, `test_model_switch`, `list_model_switch_events`, `list_task_events`, `cancel_stage_wait`, `create_setup_task`, `get_dispatch_config`, `update_dispatch_config`, `list_task_types`, `create_task_type`, `update_task_type`, `get_project_metrics`, `list_roles`, `get_role`, `create_role`, `update_role`, `delete_role` |

### stdio MCP adapter

```bash
FOLIO_BASE_URL=http://127.0.0.1:47321 FOLIO_TOKEN=desk_... npm run mcp
```

Proxies `tools/list` and `tools/call` to `POST /api/agent/v1/mcp` and exposes the same `serverInfo.version`.

## Agent REST quick reference (`/api/agent/v1/*`)

| Area | Routes | Scope |
| --- | --- | --- |
| Tasks & context | `GET /tasks`, `POST /tasks`, `GET /tasks/:id`, `PATCH /tasks/:id`, `DELETE /tasks/:id`, `GET /tasks/:id/context` (`mode=stage\|full`, `includeOmitted=true`), `GET /tasks/:id/linked/:linkedTaskId`, `GET /inbox` | Stage (own task read/context/edit if enabled) / Admin |
| Comments, runs, artifacts & evidence | `GET/POST /tasks/:id/comments`, `GET/PATCH/DELETE /tasks/:id/comments/:commentId` (`DELETE` returns `403 forbidden`; comments are append-only), `GET /tasks/:id/runs`, `GET /tasks/:id/runs/:runId`, `POST /tasks/:id/artifacts`, `GET/POST /tasks/:id/evidences` | Stage (own task) / Admin |
| Structured review briefs | `GET/POST /tasks/:id/briefs`, `GET /tasks/:id/briefs/:briefId`, `POST /tasks/:id/briefs/:briefId/decide`, `PATCH /tasks/:id/briefs/:briefId/annotations/:annId` | Stage (read & submit briefs) / Admin (all, including decide & annotation status) |
| Workflow & stage control | `POST /tasks/:id/start`, `POST /tasks/:id/attach-session`, `POST /tasks/:id/deliver`, `POST /tasks/:id/reject` (run token), `POST /tasks/:id/accept` (admin REST), `POST /tasks/:id/reject-unstaged` (admin REST), `POST /tasks/:id/stages/:stageId/approve`, `POST /tasks/:id/stages/:stageId/reject`, `POST /tasks/:id/reject-count/reset`, `POST /tasks/:id/workflow/patch`, `POST /tasks/:id/close`, `POST /tasks/:id/child-tasks`, `POST /tasks/:id/stage-wait`, `POST /tasks/:id/stage-wait/cancel`, `GET /tasks/:id/template-migration/preview`, `POST /tasks/:id/template-migration` | Stage (permitted actions) / Admin |
| Task types | `GET/POST /task-types`, `PATCH /task-types/:id` | Stage (read-only `GET`) / Admin |
| Task links | `POST /tasks/:id/links`, `PATCH/DELETE /tasks/:id/links/:linkId` | Admin |
| Projects, insights & templates | `GET/POST /projects`, `PATCH/DELETE /projects/:id`, `GET /insights`, `GET/POST /templates`, `POST /templates/seed-defaults`, `GET/PATCH/DELETE /templates/:id`, `GET /templates/:id/references`, `GET /templates/:id/audits` | Admin |
| Global roles | `GET/POST /roles`, `GET/PATCH/DELETE /roles/:id`, `GET /roles/:id/references` | Admin |
| Scheduling, dispatch & model switch | `GET/PATCH /settings/scheduling`, `GET/PATCH /settings/dispatch`, `GET /tasks/:id/dispatch/context`, `POST /tasks/:id/dispatch`, `GET/PUT /model-switch/config`, `POST /model-switch/config/reset-builtins`, `GET/DELETE /model-switch/cooldowns`, `POST /model-switch/test`, `GET /model-switch/events` | Admin (dispatch context/action also available to enabled stage) |
| Setup proposals | `POST /setup-task`, `GET /tasks/:id/setup-proposal/context`, `POST /tasks/:id/setup-proposal`, `POST /tasks/:id/setup-proposal/history/sessions`, `POST /tasks/:id/setup-proposal/history/session` | Admin / Setup stage |
| Connections, schedules & events | `GET /connections`, `GET /connections/:id/catalog`, `GET /schedules`, `GET /task-events`, `GET /task-events/stream` (SSE), `GET/POST /event-sources`, `PATCH/DELETE /event-sources/:id`, `GET /events`, `POST /events/dry-run`, `POST /events/ingest` | Admin |

Note: `POST /api/agent/v1/tasks/:id/done` always rejects agent calls with `403 human_accept_required`, and `folio_run_` stage tokens are forbidden from `POST /api/agent/v1/tasks/:id/accept`, `POST /api/agent/v1/tasks/:id/reject-unstaged`, `POST /api/agent/v1/tasks/:id/briefs/:briefId/decide`, and `PATCH /api/agent/v1/tasks/:id/briefs/:briefId/annotations/:annId`. Admin `desk_` tokens with `canApproveHumanStages` may call `/accept` (covering both unstaged `awaiting_review` tasks and delivered `auto_advance=0` final workflow stages), `/reject-unstaged`, and `/briefs/:briefId/decide` over REST (with `actor_type = "agent"` attribution and `409 paseo_unreachable` / `409 review_brief_pending` guards).

## Streaming task attachments

Transfer file bytes directly over HTTP — never via MCP or JSON/base64, and never follow redirects.

| Operation | Route | Details |
| --- | --- | --- |
| Upload | `POST /api/agent/v1/tasks/{taskId}/attachments` | Streaming `multipart/form-data`, one non-empty `file` part, max 25 MiB (`201` with `attachment.id` and `attachment.sha256`; `400 bad_file` on empty; `413 too_large` over limit) |
| Download (own task) | `GET /api/agent/v1/tasks/{taskId}/attachments/{attachmentId}` | Raw byte stream (`200`), verify length or SHA-256 when available |
| Download (directly linked task) | `GET /api/agent/v1/tasks/{taskId}/linked/{linkedTaskId}/attachments/{attachmentId}` | Stage token uses its own `taskId` first |

Credential resolution follows `shared/env-contract.ts`:
- **Inside a stage** (`FOLIO_TASK_ID` or `FOLIO_STAGE_RUN_ID` set): if `FOLIO_TOKEN` is set, pair it strictly with `FOLIO_BASE_URL`; otherwise read both `baseUrl` and `token` from `FOLIO_CONFIG_PATH` or `~/.config/folio/config.json`.
- **Outside a stage**: resolve `FOLIO_BASE_URL` (fallback deprecated `DESK_URL`) and `FOLIO_TOKEN` (fallback deprecated `DESK_TOKEN`), filling missing values from personal config.

## External events webhook

Create an event source on **External events** to obtain its one-time secret and webhook URL:

```text
POST <origin>/api/hooks/events/<sourceId>
X-Folio-Signature-256: sha256=<hmac-sha256 of raw request body>
```

`X-Hub-Signature-256` and `Authorization: Bearer <secret>` are also accepted. Invalid signatures return `401`. Signed-in humans can test routing via `POST /api/events/ingest`; admin agents can use `POST /api/agent/v1/events/ingest` or MCP `ingest_external_event`.

## Deprecated legacy entries

These entries remain for compatibility, emit deprecation warnings (stderr or `Deprecation: true` + `Warning` HTTP headers), and are scheduled for removal in a separate release:

- `npm run desk` — use `POST /api/agent/v1/mcp` or `/api/agent/v1/*` REST.
- stdio MCP legacy discovery fallback (`list_my_tasks`, `post_progress`, `submit_for_review`, REST fallback `add_artifact`) — use HTTP MCP `list_tasks`, `add_comment`, `add_artifact`, and `deliver_stage`.
- Legacy CLI env aliases `DESK_URL` / `DESK_TOKEN` — use `FOLIO_BASE_URL` / `FOLIO_TOKEN`.
- `POST /api/agent/v1/tasks/:id/progress` and `POST /api/agent/v1/tasks/:id/submit` — use `POST /api/agent/v1/tasks/:id/comments`, `PATCH /api/agent/v1/tasks/:id`, or `POST /api/agent/v1/tasks/:id/deliver`.
