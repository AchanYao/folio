# Folio API & MCP Reference

[中文](api-reference.zh-CN.md) · [Back to README](../README.md)

This index summarizes Folio's external interfaces for integrations, automation, and coding agents.

## Authentication and trust boundaries

- **Human Web API (`/api/*`, excluding `/api/agent/*` and `/api/hooks/*`)**: Authenticated via HttpOnly `folio_session` cookie. Mutating requests also require `x-desk-csrf` and a same-host `Origin` header. Language negotiation uses `x-folio-language` (`en` or `zh-CN`).
- **Agent API (`/api/agent/v1/*`)**: Accepts `Authorization: Bearer <token>` only (never session cookies). All agent REST and MCP schemas and responses are standardized in English.
  - **Stage token (`folio_run_...`)**: Scoped to one open stage run (`STAGE_TOOLS` plus any conditional capabilities enabled on that stage).
  - **Client token (`desk_...`)**: Fine-grained permission-scoped access (13 atomic permissions across 5 modules including high-risk `session_watches:write`, 4 presets `readonly`/`worker`/`paseo_plugin`/`full_admin`, optional expiration, immutable after issue) across `/api/agent/v1/*` and `POST /api/agent/v1/mcp` under default-deny policy enforcement. Depending on granted permissions, can approve `human_only` stages (`workflow:approve_human`), decide structured review briefs (`briefs:decide`), and perform explicit final acceptance or unstaged send-back over REST (`tasks:accept` on `POST /api/agent/v1/tasks/:id/accept`, `POST /api/agent/v1/tasks/:id/reject-unstaged`, without exposing `accept_task` in MCP). Cannot read secrets, change site passphrases, or call `POST /api/agent/v1/tasks/:id/done`.
- **Read-only task progress share links**: Public `/share#<token>` links pass the token in the `X-Folio-Share-Token` request header (never in query parameters) when calling `GET /api/share`.
- **Host allowlist**: Requests must arrive on loopback (`127.0.0.1`, `localhost`, `::1`) or a hostname explicitly listed in `DESK_ALLOWED_HOSTS` (wildcard `*` is forbidden).

## Health and runtime metadata

| Method & Path | Auth | Key fields |
| --- | --- | --- |
| `GET /health` | None | `ok`, `demo`, `sdk`, `version` (running Folio version from `package.json`), `siteId`, `capabilities` (`reviewBriefs`, `adminAccept`, `fineGrainedTokens`, `sessionWatches`, `sessionWatchHandoff`) |
| `GET /api/meta` | None | `name`, `demo`, `authRequired`, `dataDirName`, `appVersion`, `sdkVersion`, `sdkPin`, `sdkOk`, `suggestedUrl`, `siteId`, `capabilities` (`reviewBriefs`, `adminAccept`, `fineGrainedTokens`, `sessionWatches`, `sessionWatchHandoff`) |

## Agent MCP

### HTTP MCP (recommended)

- **Endpoint**: `POST /api/agent/v1/mcp` (`GET` returns `405 Method Not Allowed` with `Allow: POST`).
- **Protocol**: JSON-RPC 2.0 (`initialize`, `ping`, `notifications/initialized`, `tools/list`, `tools/call`). `initialize` reports `serverInfo: { name: "folio", version: "<appVersion>" }`.
- **Token scoping**:
  - `folio_run_` stage tokens advertise `STAGE_TOOLS` plus only the conditional tools enabled on that stage (`reject_stage`, `update_task`, `spawn_child_tasks`, `patch_task_workflow`, `SETUP_TOOLS`, `DISPATCH_TOOLS`). Stage tokens may omit `taskId` on task-scoped calls and may only query their own `runId`.
  - `desk_` client tokens advertise only the subset of `STAGE_TOOLS`, `spawn_child_tasks`, `SETUP_TOOLS`, `DISPATCH_TOOLS`, `SESSION_WATCH_TOOLS`, and `ADMIN_TOOLS` allowed by the token's granted permissions (`tools/list` filters dynamically and may return `[]`), keep `taskId` in `required` schemas, and may omit `taskId` only on the 16 server-allowlisted read-only and strongly anchored stage tools when valid paired `x-folio-task-id` + `x-folio-stage-run-id` headers are sent (see [Single-shot CLI (`folio tool`) and stage attribution](#single-shot-cli-folio-tool-and-stage-attribution)).

### Tool catalog (`shared/agent-tools.ts`)

| Group | Tools |
| --- | --- |
| Stage base (`STAGE_TOOLS`) | `get_task_context`, `get_task_comments`, `get_stage_runs`, `get_linked_task`, `add_comment`, `update_comment_status`, `add_artifact`, `add_evidence`, `submit_review_brief`, `get_review_brief`, `deliver_stage`, `wait_for_task_events` |
| Conditional stage tools | `reject_stage` (when an earlier stage exists), `update_task` (when `allowAgentEditTask` is enabled), `spawn_child_tasks` (when `allowAgentSpawnTasks` is enabled), `patch_task_workflow` (when `allowAgentEditFutureStages` is enabled) |
| Setup (`SETUP_TOOLS`) | `get_setup_context`, `list_setup_history`, `read_setup_history_session`, `submit_setup_proposal` |
| Dispatch (`DISPATCH_TOOLS`) | `get_dispatch_context`, `dispatch_task` |
| Session watches (`SESSION_WATCH_TOOLS`) | `subscribe_task`, `list_task_subscriptions`, `unsubscribe_task` (`desk_` tokens with `session_watches:write` only) |
| Admin (`ADMIN_TOOLS`) | `get_inbox`, `list_projects`, `create_project`, `update_project`, `get_scheduling_settings`, `update_scheduling_settings`, `list_templates`, `create_template`, `update_template`, `delete_template`, `list_tasks`, `create_task`, `update_task`, `close_task`, `start_workflow`, `attach_session`, `patch_task_workflow`, `approve_stage`, `reject_stage`, `reset_reject_count`, `link_tasks`, `unlink_tasks`, `list_connections`, `ingest_external_event`, `list_external_events`, `list_schedules`, `preview_task_template_migration`, `migrate_task_template`, `get_model_switch_config`, `update_model_switch_config`, `test_model_switch`, `list_model_switch_events`, `list_task_events`, `cancel_stage_wait`, `create_setup_task`, `get_dispatch_config`, `update_dispatch_config`, `list_task_types`, `create_task_type`, `update_task_type`, `get_project_metrics`, `list_roles`, `get_role`, `create_role`, `update_role`, `delete_role` |

The admin catalog also includes `list_prompt_templates`, `get_prompt_template`, `create_prompt_template`, `update_prompt_template`, and `delete_prompt_template`. Updates require the current `version`. Workflow bindings are resolved when a task starts; running tasks keep the version they received until explicitly migrated. A workflow that still binds a prompt template blocks its deletion and cannot be exported as v1.

### stdio MCP adapter

```bash
FOLIO_BASE_URL=http://127.0.0.1:47321 FOLIO_TOKEN=desk_... npm run mcp
```

Proxies `tools/list` and `tools/call` to `POST /api/agent/v1/mcp` and exposes the same `serverInfo.version`.

## Agent REST quick reference (`/api/agent/v1/*`)

| Area | Routes | Scope |
| --- | --- | --- |
| Token introspection | `GET /token` | Any active `desk_` client token (`Cache-Control: no-store`, returns granted `permissions`, `scope`, `expiresAt`, `sessionWatchInvalidationGen`; `folio_run_` returns `403`) |
| Tasks & context | `GET /tasks`, `POST /tasks`, `GET /tasks/:id`, `PATCH /tasks/:id`, `DELETE /tasks/:id`, `GET /tasks/:id/context` (`mode=stage\|full`, `includeOmitted=true`), `GET /tasks/:id/linked/:linkedTaskId`, `GET /inbox` | Stage (own task read/context/edit if enabled) / Client (`tasks:read`/`tasks:write`/`tasks:delete`) |
| Comments, runs, artifacts & evidence | `GET/POST /tasks/:id/comments`, `GET/PATCH/DELETE /tasks/:id/comments/:commentId` (`DELETE` returns `403 forbidden`; comments are append-only), `GET /tasks/:id/runs`, `GET /tasks/:id/runs/:runId`, `POST /tasks/:id/artifacts`, `GET/POST /tasks/:id/evidences` | Stage (own task) / Admin |
| Linked comments | `GET /tasks/:id/linked/:linkedTaskId/comments`, `GET /tasks/:id/linked/:linkedTaskId/comments/:commentId` | Stage (own task as source) / Client (`tasks:read`); a current direct link is required |
| Structured review briefs | `GET/POST /tasks/:id/briefs`, `GET /tasks/:id/briefs/:briefId`, `POST /tasks/:id/briefs/:briefId/decide`, `PATCH /tasks/:id/briefs/:briefId/annotations/:annId` | Stage (read & submit briefs) / Admin (all, including decide & annotation status) |
| Workflow & stage control | `POST /tasks/:id/start`, `POST /tasks/:id/attach-session`, `POST /tasks/:id/deliver`, `POST /tasks/:id/reject` (run token), `POST /tasks/:id/accept` (admin REST), `POST /tasks/:id/reject-unstaged` (admin REST), `POST /tasks/:id/stages/:stageId/approve`, `POST /tasks/:id/stages/:stageId/reject`, `POST /tasks/:id/reject-count/reset`, `POST /tasks/:id/workflow/patch`, `POST /tasks/:id/close`, `POST /tasks/:id/child-tasks`, `POST /tasks/:id/stage-wait`, `POST /tasks/:id/stage-wait/cancel`, `GET /tasks/:id/template-migration/preview`, `POST /tasks/:id/template-migration` | Stage (permitted actions) / Admin |
| Task types | `GET/POST /task-types`, `PATCH /task-types/:id` | Stage (read-only `GET`) / Admin |
| Task links | `POST /tasks/:id/links`, `PATCH/DELETE /tasks/:id/links/:linkId` | Admin |
| Projects, insights & templates | `GET/POST /projects`, `PATCH/DELETE /projects/:id`, `GET /insights`, `GET/POST /templates`, `POST /templates/seed-defaults`, `GET/PATCH/DELETE /templates/:id`, `GET /templates/:id/references`, `GET /templates/:id/audits` | Admin |
| Global roles | `GET/POST /roles`, `GET/PATCH/DELETE /roles/:id`, `GET /roles/:id/references` | Admin |
| Prompt templates | `GET/POST /prompt-templates`, `GET/PATCH/DELETE /prompt-templates/:id`, `GET /prompt-templates/:id/references` | Admin; reads require `config:read`, references also require `tasks:read`, and writes require `config:write` |
| Scheduling, timeout, dispatch & model switch | `GET/PATCH /settings/scheduling`, `GET/PATCH /settings/timeout`, `GET/PATCH /settings/dispatch`, `GET /dispatch/context`, `GET /tasks/:id/dispatch/context`, `POST /tasks/:id/dispatch`, `POST /tasks/dispatch-from-session`, `GET/PUT /model-switch/config`, `POST /model-switch/config/reset-builtins`, `GET/DELETE /model-switch/cooldowns`, `POST /model-switch/test`, `GET /model-switch/events` | Admin (task dispatch context/action also available to enabled stage) |
| Setup proposals | `POST /setup-task`, `GET /tasks/:id/setup-proposal/context`, `POST /tasks/:id/setup-proposal`, `POST /tasks/:id/setup-proposal/history/sessions`, `POST /tasks/:id/setup-proposal/history/session` | Admin / Setup stage |
| Connections, schedules & events | `GET /connections`, `GET /connections/:id/catalog`, `GET /schedules`, `GET /task-events`, `GET /task-events/stream` (SSE), `GET/POST /event-sources`, `PATCH/DELETE /event-sources/:id`, `GET /events`, `POST /events/dry-run`, `POST /events/ingest` | Admin |

Note: When creating a workflow template (`POST /templates` or MCP `create_template`), omitting `reuseStageAgent` defaults it to `true` (explicit booleans are saved verbatim, and non-booleans return `400 bad_field`), while the two auto-archive flags default to `false`. Standard template initialization (`POST /templates/seed-defaults`, human and admin REST) ignores the request body: it enables `reuseStageAgent` on initial creation or recreate after deletion, and leaves an existing standard template's stored value and version unchanged. When updating (`PATCH /templates/:id` or MCP `update_template`), omitting `reuseStageAgent` preserves the stored value. Template share v1 imports still require `reuseStageAgent` explicitly (`400 bad_template_share` if missing).

Note: `POST /api/agent/v1/tasks/:id/done` always rejects agent calls with `403 human_accept_required`, and `folio_run_` stage tokens are forbidden from `POST /api/agent/v1/tasks/:id/accept`, `POST /api/agent/v1/tasks/:id/reject-unstaged`, `POST /api/agent/v1/tasks/:id/briefs/:briefId/decide`, and `PATCH /api/agent/v1/tasks/:id/briefs/:briefId/annotations/:annId`. Client `desk_` tokens with `tasks:accept` may call `/accept` (covering both unstaged `awaiting_review` tasks and delivered `auto_advance=0` final workflow stages) and `/reject-unstaged`, and tokens with `briefs:decide` (plus `tasks:accept` / `workflow:approve_human` when completing gated stages) may call `/briefs/:briefId/decide` over REST (with `actor_type = "agent"` attribution and `409 paseo_unreachable` / `409 review_brief_pending` guards). Regular client-token send-backs via MCP `reject_stage` or `POST /api/agent/v1/tasks/:id/stages/:stageId/reject` enforce the same task hard limit (`2 * maxRejects`) as stage tokens and return `409 auto_reject_limit` (never revoking the client token), while explicit `briefs/:briefId/decide` reject decisions and completed-workflow reopens remain exempt; see [Send-back limits and guidance](workflow-templates.md#send-back).

An Agent stage `modelCandidates` entry accepts optional `fast`: `true` enables Fast, `false` disables it, and omission inherits the executing host's default. Other types (including `null`) return `400 bad_models`. Template writes, custom workflow starts, workflow patches, and template share v1 preserve this field. It does not change candidate identity and is not a project, dispatch, or global model-switch setting.

### Batch child-task creation

MCP `spawn_child_tasks` and Agent REST `POST /api/agent/v1/tasks/:id/child-tasks` accept one batch of 1–20 children in the parent's project. The response contains only `{ "taskIds": [...] }` in input order (REST `201`). With `autoStart: true` (default), every child has a recorded start or wait before the response. A full resource pool queues the child; a local rejection rolls back the entire batch. The response does not confirm remote startup. With `autoStart: false`, children are created without starting or taking a slot, including after a service restart.

The parent must have an open agent stage. Stage tokens require `allowAgentSpawnTasks` and are limited to 20 children per run. Client tokens require `tasks:write`, plus `workflow:write` if `autoStart` is true or any child has `waitForCompletion: true` (default). Only those children block the parent's next stage after delivery. The parent cannot request that wait on its final stage, and child closure does not count as completion.

If the receipt is lost or uncertain, read the parent task's batch-creation comment for the current run and its child links before deciding whether to retry. Separate calls are not deduplicated, even with identical input.

## Streaming task attachments

Transfer file bytes directly over HTTP — never via MCP or JSON/base64, and never follow redirects.

| Operation | Route | Details |
| --- | --- | --- |
| Upload | `POST /api/agent/v1/tasks/{taskId}/attachments` | Streaming `multipart/form-data`, one non-empty `file` part, max 25 MiB (`201` with `attachment.id` and `attachment.sha256`; `400 bad_file` on empty; `413 too_large` over limit) |
| Download (own task) | `GET /api/agent/v1/tasks/{taskId}/attachments/{attachmentId}` | Raw byte stream (`200`), verify length or SHA-256 when available |
| Download (directly linked task) | `GET /api/agent/v1/tasks/{taskId}/linked/{linkedTaskId}/attachments/{attachmentId}` | Stage token uses its own `taskId` first |

Credential resolution follows `shared/env-contract.ts`:
- **Inside a stage** (`FOLIO_TASK_ID` or `FOLIO_STAGE_RUN_ID` set): if `FOLIO_TOKEN` is set, pair it strictly with `FOLIO_BASE_URL`; otherwise read both `baseUrl` and `token` from `FOLIO_CONFIG_PATH` or `~/.config/folio/config.json`, ignoring the stage address and `DESK_*`.
- **Outside a stage**: resolve `FOLIO_BASE_URL` (fallback deprecated `DESK_URL`) and `FOLIO_TOKEN` (fallback deprecated `DESK_TOKEN`), filling missing values from personal config.
- **Upload and download hygiene**: Let the HTTP client generate the multipart boundary (for example, Node's `openAsBlob` and `FormData` with `fetch`). On download, accept only a complete `200`, stream raw bytes to a safe destination, and discard partial files. If config is missing or a request fails, never read site credentials, browser cookies, or `mcp_servers.json`, guess a local site address, or retry with another identity. Keep tokens out of command arguments and logs; report only the HTTP status and a redacted error.

## Single-shot CLI (`folio tool`) and stage attribution

Issue named client tokens (`desk_`) under **Hosts → Tokens** (each token's name signs its actions; plaintext is shown once; revoke individually; existing tokens gain the same admin access on upgrade while revoked tokens stay revoked). Client tokens with `workflow:write` may call `POST /api/agent/v1/tasks/:id/close` or MCP `close_task` with `reason` and, for workflow tasks, `expectedRunId` (explicit `null` when no run is open).

For single-shot HTTP MCP calls without a background daemon (including on hosts where Folio MCP injection is disabled), use `folio tool`:

```bash
folio tool list [--json]
folio tool info <toolName> [--json]
folio tool call <toolName> [<jsonArgs>]
printf '{"taskId":"tsk_...","body":"..."}' | folio tool call add_comment
```

Run `folio tool info patch_task_workflow` for the live operation shapes and guards before constructing a workflow change. Without `--json`, `list` and `info` keep the human-readable text. With `--json`, `list` returns a compact `{"tools":[...]}` object (preserving each visible tool's complete fields) and `info` returns one complete visible tool object (`name`, `description`, `inputSchema`, and any extra fields); neither includes the JSON-RPC envelope. An unknown or unavailable tool, invalid response, invalid arguments, or failed request exits nonzero and reports a redacted error on stderr with no result on stdout. The full and CLI-only installs use the same syntax and output.

In a POSIX shell, check the CLI exit status before passing the result to `jq`:

```bash
info=$(folio tool info add_comment --json) && printf '%s\n' "$info" | jq '.inputSchema'
```

`folio tool` reuses the same credential precedence as `folio attachment`, rejects redirects, and redacts known tokens from output. Each `folio tool call` reads `FOLIO_TASK_ID` and `FOLIO_STAGE_RUN_ID` from the process environment and attaches `x-folio-task-id` and `x-folio-stage-run-id` without mutating `args.taskId`.

**Default `taskId` from stage context headers (server-side, `desk_` MCP calls only):**

- **16 allowlisted tools may omit `taskId`** when valid paired `x-folio-task-id` + `x-folio-stage-run-id` HTTP headers point to a real stage run on that task (body `sourceTaskId`/`sourceStageRunId` cannot substitute HTTP headers, and if present must match them):
  - **9 read-only stage tools:** `get_task_context`, `get_task_comments`, `get_stage_runs`, `get_linked_task` (`linkedTaskId` remains required), `get_review_brief`, `get_setup_context`, `list_setup_history`, `read_setup_history_session`, `get_dispatch_context`.
  - **7 strongly anchored stage write tools:** `update_comment_status`, `wait_for_task_events`, `dispatch_task`, `reject_stage`, `patch_task_workflow` (all four `expectedRunId`-anchored tools require a non-empty string `expectedRunId` when `taskId` is omitted), `deliver_stage`, and `submit_review_brief` (when `stageRunId` is omitted on a defaulted call, Folio normalizes confirmed same-session reuse and verifies inside the transaction that it equals `current_run_id`, returning `409` for stale stage sessions; explicit `null`/blank/non-string `stageRunId` returns `400 bad_field`).
- **18 tools must always pass `taskId` explicitly** (omitting it under stage headers returns `400 bad_field` without writing): `add_comment`, `add_evidence` (also requiring explicit `stageRunId: null` or target run on cross-task writes), `submit_setup_proposal`, `spawn_child_tasks`, `add_artifact`, `update_task` (narrow `folio_run_` path unchanged), `close_task`, `start_workflow`, `attach_session`, `approve_stage`, `reset_reject_count`, `link_tasks`, `unlink_tasks`, `preview_task_template_migration`, `migrate_task_template`, `cancel_stage_wait`, `subscribe_task`, and `unsubscribe_task`.
- **2 global optional-filter queries** (`list_task_events`, `list_model_switch_events`) never default `taskId`; omitting it continues to query across all tasks.
- Explicit `taskId` always takes precedence over context headers (explicit `""`, whitespace, `null`, or non-string returns `400 bad_field`), malformed/incomplete/conflicting/foreign context headers return `400 bad_field` without leaking foreign run existence, non-object `params.arguments` returns `400 bad_field`, and headerless callers continue receiving `taskId cannot be empty.`.

When an admin token calls `add_comment` / `POST /api/agent/v1/tasks/:id/comments` or `add_evidence` / `POST /api/agent/v1/tasks/:id/evidences`:

- Same-task, same-stage calls automatically record the calling `stageRunId` (normalized across confirmed same-session reuse) and default `scope: "stage"` comments to that stage.
- Cross-task calls (context task differs from target `taskId`) and same-task cross-stage comments (`scope: "stage"` targeting another stage) return `400 bad_field` unless `stageRunId` is passed explicitly (`null` for unattributed, or a valid run ID on the target task; `scope: "stage"` with `stageRunId: null` also requires `scopeStageId`).
- External callers without stage context headers or `sourceTaskId` / `sourceStageRunId` stay unattributed (`stageRunId: null`). Stage tokens (`folio_run_`) always ignore context headers and return `403 forbidden` on mismatched `stageRunId`, `sourceStageRunId`, or `sourceTaskId`.
- **Auto-detect dispatch source affinity:** When default task dispatch is in auto-detect mode (no explicit `dispatch.config.connectionId`, no host-pinned `modelCandidates`, and no `defaultConnectionId` on `prj_folio_task`), `POST /api/agent/v1/tasks` (`autoStart: true`, excluding `attachSession`), `POST /api/agent/v1/tasks/:id/start`, MCP `create_task`, and MCP `start_workflow` accept optional request-only headers `x-folio-source-server-id` (Paseo daemon `serverId`, checked first) and `x-folio-source-agent-id` (Paseo session ID, automatically forwarded from `PASEO_AGENT_ID` by `folio tool call` and stdio MCP for non-`folio_run_` tokens; blank, >200-char, or control-character values are ignored). If the hinted host is online, uniquely matched, and has a safe non-Git directory (creating `~/.folio/tasks` if needed) and available models, stage 0 lands on it; otherwise Folio silently falls back to the default online host selection without blocking creation or start. Human Web APIs, external events, `attachSession`, setup tasks, and subsequent business stages after dispatch are unaffected.

### Removing a task link

`unlink_tasks` requires an authorized `desk_` client with `tasks:write`. Stage tokens and clients without that permission cannot list or call it. Both `taskId` and `linkId` must be explicit non-empty strings, even with paired stage headers.

1. Run `folio tool list` and `folio tool info unlink_tasks`. With `tasks:read`, call `get_task_context` for either endpoint. Find the exact `links[].id` (not the other task's ID) and verify both endpoints, direction, relation, and any unlock stage.
2. If replacing a prerequisite, create and verify the new blocking link first. Delete only the authorized link, passing either endpoint as `taskId`:

   ```bash
   printf '%s' '{"taskId":"<endpoint-task-id>","linkId":"<link-id>"}' | folio tool call unlink_tasks
   ```

3. Re-read both endpoints to confirm only that link is gone; if the outcome is unknown, read back before retrying. `{ "ok": true }` confirms deletion, not that a remote agent has started. Removing a `blocks` link clears its inbox warning if present and rechecks the downstream task: remaining blockers keep it waiting; otherwise it can proceed or queue for capacity. Closing a prerequisite without meeting its unlock condition does not satisfy the block. Removing `relates_to` or `parent_of` does not unblock work. Adding a link back cannot recall work already dispatched.

Missing or invalid parameters return `400 bad_field`. A missing or unrelated task, unknown link, or repeated deletion returns `404 not_found` without changes.

## Host MCP injection, system prompt, and context budgets

- **MCP injection enabled:** Folio configures the stage Agent with HTTP MCP and a one-time `folio_run_` token. External clients are not connected by default; configure them with a `desk_` admin token against `POST /api/agent/v1/mcp`.
- **MCP injection disabled:** Folio injects only `FOLIO_TASK_ID` and `FOLIO_STAGE_RUN_ID` (no `FOLIO_BASE_URL`, `FOLIO_TOKEN`, `mcpServers`, or `toolPolicy`). Startup and reused-session continuation prompts use a concise first-read instruction without injection explanations or credential sermons, and `get_task_context` (`mode: "stage"`) omits `rules.authGuidance` while keeping concise `deliveryGuidance`, `rejectGuidance`, `readMore.attachments`, and comment-notification action lines.
- **Host system prompt:** Each host supports an optional **System prompt** under **Hosts** (up to 20,000 characters after trimming; blank clears it). Regardless of whether MCP injection is enabled, a non-empty prompt is passed to Paseo's native `config.systemPrompt` when creating new stage Agents (omitted when empty). Editing or clearing it affects only newly created stage sessions and never restarts or modifies running or reused sessions.
- **Stage instructions:** Providers known to support native system prompts receive host instructions, role, and the effective stage instructions in that order. The opening message identifies the task and tells the Agent how to read it; it does not duplicate the instructions or inline task details. Other providers get the role and stage instructions once in the opening message, without copying the host prompt into chat. The effective stage instructions combine the task's frozen shared procedure and local instructions. A same-stage re-entry uses a new session when the instructions changed or their presence cannot be verified. On a rate-limit switch, Folio continues the original chat only if the target can retain the instructions and continuation is safe; an unconfirmed send is checked before another dispatch.
- **Context budgets (`get_task_context`):** The compact first read (`mode: "stage"` or `GET /api/agent/v1/tasks/:id/context` with `mode=stage`) returns run rules, rejection or model-switch handoff, and summary counts without history previews. It marks omitted, already-dispatched instructions with `promptTemplateInPrompt: true` and `promptTemplateLength`, regardless of their delivery channel. To read the omitted instructions and their shared procedure version, use `mode: "stage", includeOmitted: true` with the same `runId` as directed by `readMore.omitted`; `mode: "full"` shows current configuration, not the historical dispatch. Confirmed same-session re-entry can also omit unchanged `task.description` / `task.acceptanceCriteria` with `descriptionInSession` / `acceptanceCriteriaInSession` and length metadata. A stage token may omit `taskId` in MCP and select only its own `runId`; a preconfigured admin token can read and deliver by task ID without MCP injection. `readMore.attachments` appears only when attachments exist. Omitting `mode` caps responses at 48 KiB with omission counts and pointers (`promptTemplateLength` uses UTF-16 code units). `mode: "full"` still caps comments and runs at 20 previews each; read originals via `get_task_comments` and `get_stage_runs`. `get_linked_task` supports the same bounded default and `mode: "full"`.
- **Opt-in structured evidence:** When a template or stage needs it, report verified results via `add_evidence` or `POST /api/agent/v1/tasks/:id/evidences` with required `kind` (`diff`, `check`, `review`, or `note`) and `title`, plus optional result, summary, command, changed files, artifact/attachment links, or checklist refs by key or 1-based index. A stage token binds evidence to its own open run. Compact first read always returns `evidenceSummary` counts, omits default `rules.evidenceGuidance`, and includes `readMore.evidences` only when evidence exists (fetch entries via `GET /api/agent/v1/tasks/:id/evidences` or `mode: "full"`). `criteriaRefs[].currentItemKey` identifies a confirmed match on the current checklist and is `null` for historical or unconfirmed links (kept visible for audit, excluded from current coverage).

### Read comments on a directly linked task

`get_linked_task` (or `GET /api/agent/v1/tasks/:id/linked/:linkedTaskId`) returns previews: at most 20 selected comments and 20 recent runs, with preview text capped at 200 UTF-16 code units before an ellipsis. `truncated`, lengths (for comments, `bodyLength` after redaction), and `commentsMeta` / `runsMeta` describe what was shortened or left out. The default view is at most 49,152 UTF-8 bytes after redaction. `mode: "full"` removes the overall size cap, not the history preview limits.

- **Read one:** Use the displayed `id` as `commentId`: `get_task_comments({ taskId, linkedTaskId, commentId })`, or `GET /api/agent/v1/tasks/:id/linked/:linkedTaskId/comments/:commentId`. The response is `{ comment }` with the full redacted body, `truncated: false`, and its redacted UTF-16 length.
- **Find another:** Call `get_task_comments({ taskId, linkedTaskId })`, or `GET /api/agent/v1/tasks/:id/linked/:linkedTaskId/comments`, with neither `beforeId` nor `full` on the first request. The selected previews are not a continuous page. Continue using only this list's `nextBeforeId` as `beforeId` with the same filters (`kind`, `status`, `scope`, `onlyOpen`); each page is in ascending chronological order with ties in insertion order. `limit` defaults to 20 (1–100). `full=true` on a linked list returns `400 bad_field`; omitting `linkedTaskId` in MCP retains normal source-task reads, including `full: true`.
- **Keep the source and credentials:** `taskId` / `:id` stays the source task. MCP can omit the source for a stage token or a client with validated paired stage headers; the linked target is always explicit. A client must have `tasks:read`. Each read checks the direct link in either direction (`403 not_linked` for self, missing, removed, or indirect links). Private review records and brief attachments are excluded; other-task, hidden, or missing comment IDs and cursors return `404 not_found`. This does not grant linked run details or cross-task writes.

## External events webhook

Create an event source on **External events** to obtain its one-time secret and webhook URL (derived from the browser origin `window.location.origin`, not `FOLIO_AGENT_BASE_URL`):

```text
POST <origin>/api/hooks/events/<sourceId>
X-Folio-Signature-256: sha256=<hmac-sha256 of raw request body>
```

`X-Hub-Signature-256` and `Authorization: Bearer <secret>` are also accepted. Invalid signatures return `401`. Signed-in humans can test routing via `POST /api/events/ingest` or `POST /api/events/dry-run`; admin agents can use `POST /api/agent/v1/events/ingest`, `POST /api/agent/v1/events/dry-run`, or MCP `ingest_external_event`. The same external key merges into the active task, and routing rules can set project, template, and workflow auto-start.

### Terminal external-identity release & routing

- Active tasks claim `(project_id, external_namespace, external_ref)`. When a task enters `done` or `closed`, its active merge lock is archived and released (while keeping `externalRef` / `externalUrl` / `externalSourceId` for traceability), so subsequent failures, reopened issues, or long-lived PRs create fresh tasks instead of colliding with finished ones. `comment_only` rules return `ignored` when no active task exists.
- Default-project (`prj_folio_task`) deliveries look up an active task in `prj_folio_task` first, then fall back to active tasks that carry dispatch-stage provenance; if multiple candidates match, Folio returns `409 ambiguous_external_target` instead of guessing.
- Routing rule `match` supports `eventTypes`, `labelsAny`, `authors` (exact match on content author), `titleContains`, `priorities` (routing-only; tasks stay `priority: "none"`), and `payloadEquals` (dot-path scalar equality).

### Native GitHub webhook events (`sourceType: "github"`)

The GitHub adapter handles 12 `X-GitHub-Event` types with conservative fallback defaults when no rule matches:

- **Handshake**: `ping` → `webhook.ping` (HTTP `200`, `status: "processed"`, `task: null`, `runSummary.outcome: "acknowledged"`, no routing or task creation; supports org-level pings without `repository`).
- **Issues & PRs**: `issues` (`issue.opened` / `issue.reopened` / `issue.updated`, `issue.closed` / `issue.deleted` default `comment_only`), `pull_request` (`mr.opened` / `mr.ready_for_review` / `mr.reopened` / `mr.updated`, `mr.converted_to_draft` / `mr.merged` / `mr.closed` default `comment_only`), `issue_comment` (`issue.commented`; `deleted` ignored).
- **Reviews**: `pull_request_review` (`mr.review_changes_requested` default `create_or_update`; `mr.review_approved` / `mr.review_commented` / `mr.review_submitted` / `mr.review_dismissed` / `mr.review_edited` default `comment_only`; empty-body `commented` reviews ignored), `pull_request_review_comment` (`mr.review_comment` / `mr.review_comment_edited` default `comment_only`; `deleted` ignored).
- **CI & Checks**: `workflow_run` (`ci.workflow_failed` on `failure` / `timed_out` / `startup_failure` / `action_required`; `ci.workflow_succeeded` default `comment_only`), `check_suite` (`ci.check_suite_failed` default `ignore` to avoid duplicating `workflow_run`, match explicitly with `folio.appSlug`; `ci.check_suite_succeeded` default `comment_only`), `check_run` (`ci.check_run_failed` default `ignore`; `ci.check_run_succeeded` default `comment_only`). Queued, in-progress, cancelled, skipped, neutral, and stale runs are ignored with `error: null`.
- **Releases & Security**: `release` (`release.published` / `release.prereleased` default `ignore`; `release.edited` / `release.unpublished` / `release.deleted` default `comment_only`; draft releases and `created` / `released` / `prereleased` actions are ignored—note that promoting a pre-release via `released` is intentionally filtered to avoid duplicating direct `published` events), `dependabot_alert` (`security.dependabot_opened` / `security.dependabot_reopened`; `security.dependabot_fixed` / `security.dependabot_dismissed` default `comment_only`), `code_scanning_alert` (`security.code_scanning_opened` / `security.code_scanning_reopened`; `security.code_scanning_fixed` / `security.code_scanning_dismissed` default `comment_only`).
- **Reserved `folio.*` match view**: During rule evaluation, GitHub events expose a read-only `folio.*` view (`folio.repo`, `folio.event`, `folio.action`, `folio.sender`, `folio.sha`, `folio.branch`, `folio.headBranch`, `folio.baseBranch`, `folio.draft`, `folio.merged`, `folio.isPullRequest`, `folio.authorIsBot`, `folio.senderIsBot`, `folio.isBot`, `folio.conclusion`, `folio.workflow`, `folio.workflowId`, `folio.appSlug`, `folio.appId`, `folio.severity`) that overrides any top-level `folio` key in the raw payload without mutating stored `payload_json`.

### Outbound webhooks

Switch to the **Outbound** tab on **External events** (`/events?tab=outbound`) to configure signed outbound task-event webhooks (`schemaVersion: 1` JSON POST signed with `X-Folio-Signature-256`). Target URLs and signing secrets live in `secrets.json` (`0600`) and are never echoed in plaintext after creation or rotation. Outbound requests allow only public HTTPS by default, blocking private networks, cloud metadata addresses, redirects, and self-loops; use a lightweight relay for Feishu, WeCom, or Telegram bots, and configure `FOLIO_WEBHOOK_ALLOWED_ORIGINS` for explicit local or private relay origins. Outbound notifications are managed only from the signed-in human workspace (enable a site passphrase before exposing publicly), and demo mode disables all live outbound calls.

### Webhook execution targets

In **Hosts**, add a **Webhook** target and select it in a template's agent stage. No model, working directory, or Worktree is required. This dispatches work; it is not an outbound event subscription. Configure `FOLIO_AGENT_BASE_URL` with a Folio address the receiver can reach.

- A human session with same-origin and CSRF checks can create a target with `POST /api/connections` and `{ driverType: "webhook", name, url }`. Optional fields are `signingSecret`, `customHeaders` (an object of up to ten headers), and `payloadTemplate` (a JSON object). `PATCH /api/connections/:id` requires the displayed `configGeneration`; omit a credential field to keep it, or send `rotateSecret: true` to rotate the signing secret. Signing secrets are shown only on creation or replacement. Token-authenticated clients cannot manage targets.
- For `stage.dispatch`, verify `X-Folio-Signature-256` against the raw request body using HMAC-SHA256 and the target's signing secret. Use `X-Folio-Delivery` to deduplicate the request. The default JSON envelope includes `task`, `stage`, `run`, and `callback`; send `callback.token` as a Bearer credential to the Agent REST or MCP endpoint in `callback`. The token belongs to this attempt and is revoked when it ends. Never echo or log it. Templates can interpolate supported string variables such as `{{task.id}}`, `{{stage.prompt}}`, `{{callback.token}}`, and `{{callback.deliverUrl}}` without changing JSON quoting.
- `POST /api/connections/:id/test` sends `driver.ping` without task data or a stage token. The same outbound safety policy applies to both events. After a `2xx`, the stage usually stays running until the executor calls `deliver_stage` or submits a `complete_stage` brief for human approval. A definite failure ends the run; an uncertain outcome waits for a valid callback or human verification and is never resent automatically. `continue_stage` briefs and interactive chat are unavailable for Webhook targets.

## Ordinary session task subscriptions (`session_watches:write`)

Ordinary interactive Paseo sessions subscribe to Folio task notifications (human attention, abnormal states, completion, or closure) using the unified fine-grained `desk_` API token permission **`session_watches:write`** (13 permissions total). Legacy standalone `folio_watch_` tokens and `/api/session-watches/grants*` routes are retired (`401` / `404`).

- **Permission, presets & one-time upgrade:**
  - `session_watches:write` is a **high-risk** standalone permission in the **Tasks & collaboration** module with no implied dependencies (it grants only minimal progress for subscribed tasks, never `tasks:read` or comments/evidence/attachments/history).
  - **Delegation risk:** a caller holding `session_watches:write` may explicitly specify another ordinary interactive session (`paseoAgentId`, optional `serverId`/`connectionId`), which can send task information to and wake that session even without its opt-in. Records and receipts are strictly isolated by `tokenId` and `sourceKind` (`manual` vs `creation`)—even two `full_admin` tokens cannot view or cancel each other's subscriptions.
  - New `paseo_plugin` (9 permissions) and `full_admin` (13 permissions) presets include `session_watches:write`; `readonly` and `worker` do not. On first upgrade from the 12-permission schema, existing tokens holding the **exact** old 12-item full set are upgraded in place to 13 items (preserving hash, expiry, and revocation); restricted tokens (including old 8-item plugin tokens) are never auto-expanded.
  - `/health` and `/api/meta` declare `siteId` and `capabilities: { sessionWatches: 1, sessionWatchHandoff: 1 }`. `GET /api/agent/v1/token` returns `sessionWatchInvalidationGen` (`Cache-Control: no-store`).
- **Manual subscription routes & MCP tools (`desk_` + `session_watches:write`; `folio_run_` gets `403`):**
  - `POST /api/agent/v1/session-watches` (MCP `subscribe_task`) — `{ taskId, paseoAgentId?, serverId?, connectionId? }`.
  - `GET /api/agent/v1/session-watches` (MCP `list_task_subscriptions`) — `{ paseoAgentId?, serverId?, connectionId? }`.
  - `DELETE /api/agent/v1/session-watches/:taskId` (MCP `unsubscribe_task`) — `{ taskId, paseoAgentId?, serverId?, connectionId? }`. Works offline and never wakes the recipient.
  - When all explicit target fields are omitted, Folio reads `x-folio-source-agent-id` (and optional `x-folio-source-server-id`). Providing any explicit field ignores environment headers and requires `paseoAgentId`. Ambiguous multi-host or multi-alias hits return `409`; missing/offline unexcluded hosts return `503 paseo_unreachable`; archived, background, or stage-bound sessions return `403 session_watch_ineligible`. `subscribe_task` and `unsubscribe_task` always require explicit `taskId` (never defaulted from stage context headers).
- **Creation intent, 5 handoff routes & human cutover control plane:**
  - Only Agent REST `POST /api/agent/v1/tasks` accepts optional `creationWatchIntent: { handoffId, siteId, serverId, paseoAgentId, connectionId?, wakeEnabled, expiresAt? }` (rejected with `400` on MCP `create_task`, human, child, and setup creation). `wakeEnabled: false` writes no proof and does not require `session_watches:write`.
  - Handoff routes (`desk_` + `session_watches:write`): `POST /api/agent/v1/session-watch-handoff/watches`, `POST /api/agent/v1/session-watch-handoff/migrations` (`mode: "preflight" | "final"`), `GET /api/agent/v1/session-watch-handoff/receipts/:handoffId`, `POST /api/agent/v1/session-watch-handoff/watches/:taskId/cancel`, and `POST /api/agent/v1/session-watch-handoff/invalidate`.
  - Human cutover control plane (`folio_session` + CSRF + same-origin; Bearer returns `401`): `POST /api/session-watches/cutovers`, `GET /api/session-watches/cutovers`, and `DELETE /api/session-watches/cutovers/:id`. Manifests bind `{ tokenId, connectionId, businessBaseUrl, items[] }` verified with canonical formulas:
    - `recordKey = sha256("folio-session-watch-record:v1\n" + canonicalJson([1, siteId, serverId, fullAgentId, taskId, canonicalBusinessBaseUrl, normalizeIsoUtc(legacyCreatedAt)]))`
    - `coreDigest = sha256("folio-session-watch-core:v1\n" + canonicalJson(normalizedRecord))` (strict whitelist, `connectionId` excluded, optional fields normalized to `null`/`null`/`0`).
  - Migration flow: stop legacy sender and drain in-flight SDK/CLI calls -> human creates cutover manifest -> token submits `preflight` -> token submits `final` -> retire local legacy state only after durable `accepted` receipt.
- **Delivery guarantees & explicit non-guarantees:**
  - Both `manual` and `creation` (including `migration`) share one physical notification head per `(serverId, paseoAgentId, taskId)`, delivering at most once per real round (`inbox_notification_state.entered_seq` or canonical terminal event seq) with `activeTurnBehavior: "queue"` and `messageId = folio-watch:v2:<headId>:<kind>:s<eventSeq>:<sha256[0:10]>`.
  - Queue capability (`nonAgentMessageQueue === true`) is checked before claiming or calling `send()`; unsupported hosts remain queued without marking unknown. Verification uses native host identities (`item.id`/`clientMessageId`, payload hash, `epoch`, sequence anchor) with zero wall-clock truncation. Any ambiguous send latches `has_unknown_attempt = 1` for read-only inspect backoff (zero blind resends or key swaps).
  - **Known non-guarantees:** (1) On hosts whose `send` defaults to `unarchive = true`, an archive occurring in the in-flight window between the final check and host admission may still enqueue and unarchive the session; (2) overlap while a legacy sender is still active is not retroactively deduplicated; (3) legacy active rounds lacking independent causal proof remain `pending(delivery_unverified)` until resolved or replaced by a new real edge; (4) on sites without a site passphrase, human session independence matches the local/reachable host boundary (enable a site passphrase to isolate local plugins from `/api/session-watches/cutovers`).

## Deprecated legacy entries

These entries remain for compatibility, emit deprecation warnings (stderr or `Deprecation: true` + `Warning` HTTP headers), and are scheduled for removal in a separate release:

- `npm run desk` — use `POST /api/agent/v1/mcp` or `/api/agent/v1/*` REST.
- stdio MCP legacy discovery fallback (`list_my_tasks`, `post_progress`, `submit_for_review`, REST fallback `add_artifact`) — use HTTP MCP `list_tasks`, `add_comment`, `add_artifact`, and `deliver_stage`.
- Legacy CLI env aliases `DESK_URL` / `DESK_TOKEN` — use `FOLIO_BASE_URL` / `FOLIO_TOKEN`.
- `POST /api/agent/v1/tasks/:id/progress` and `POST /api/agent/v1/tasks/:id/submit` — use `POST /api/agent/v1/tasks/:id/comments`, `PATCH /api/agent/v1/tasks/:id`, or `POST /api/agent/v1/tasks/:id/deliver`.
