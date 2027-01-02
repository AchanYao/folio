# Folio Capabilities Reference

Use this reference for behavior, guards, and non-obvious contracts beyond basic task creation and stage delivery. Inspect live tools and input schemas with `folio tool list [--json]` and `folio tool info <toolName> [--json]`; field-level schemas live there, not here. Invoke tools through `folio tool call <toolName>` with JSON on stdin when complex (see §1 below for the Windows PowerShell 5.1 UTF-8 stdin pipeline).

## Tool discovery

This `folio-tools` block inventories the tools referenced in this package, not the whole catalog. Live discovery and call-time checks are authoritative. Client `desk_` tokens see the set allowed by their permissions, stage `folio_run_` tokens see the base and enabled conditional stage tools, and tokens without `session_watches:write` do not see session subscription tools.

```folio-tools
add_artifact
add_comment
add_evidence
approve_stage
attach_session
cancel_stage_wait
close_task
create_task
deliver_stage
dispatch_task
get_dispatch_config
get_dispatch_context
get_inbox
get_linked_task
get_review_brief
get_scheduling_settings
get_setup_context
get_stage_runs
get_task_comments
get_task_context
get_timeout_settings
link_tasks
list_model_switch_events
list_projects
list_setup_history
list_task_events
list_task_subscriptions
list_templates
migrate_task_template
patch_task_workflow
preview_task_template_migration
read_setup_history_session
reject_stage
reset_reject_count
spawn_child_tasks
start_workflow
submit_review_brief
submit_setup_proposal
subscribe_task
unlink_tasks
unsubscribe_task
update_comment_status
update_dispatch_config
update_model_switch_config
update_project
update_prompt_template
update_role
update_scheduling_settings
update_task
update_template
update_timeout_settings
wait_for_task_events
```

## 1. CLI transport, token scopes, and permissions

- **CLI:** `list --json` returns a compact `{"tools":[...]}` object and `info --json` returns one tool object; neither includes a JSON-RPC envelope. An unavailable tool, invalid response, invalid arguments, or failed request exits nonzero, reports the redacted error on stderr, and leaves stdout empty. In a POSIX shell, check the CLI exit status before piping: `info=$(folio tool info add_comment --json) && printf '%s\n' "$info" | jq '.inputSchema'`.
- **Tool calls:** For `folio tool call <toolName> [<jsonArgs>]`, omitting JSON arguments reads one UTF-8 JSON object from non-TTY stdin (blank stdin or TTY defaults to `{}`); invalid JSON, non-object JSON, or unknown CLI flags fail locally before any request. `folio tool` reuses attachment credential resolution, rejects redirects, and redacts known tokens from text output; tokens never belong in argv, output, or logs.
- **Windows PowerShell 5.1 UTF-8 stdin:** `.cmd` argument parsing corrupts multiline/Unicode JSON args. Pipe UTF-8 stdin with `$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)` (restoring `[Console]::OutputEncoding` in `finally`), e.g. `Get-Content -Raw -Encoding UTF8 .\args.json | folio tool call add_comment`.
- **Version, ownership, and trusted CLI recovery:** `folio --version` prints the application version, not the Skill version or proof of command ownership. Inspect command resolution (`type -a folio` / `Get-Command folio -All`) before running an ambiguous binary; never modify `PATH` or shell profiles. On POSIX, verify the bin symlink targets `<install>/app/cli/folio` and resolve `app` to its physical release (`cli/folio.mjs`; set `TSX_TSCONFIG_PATH` to that release's `tsconfig.json` for full-install absolute Node invocation). On Windows, verify `folio.cmd` and `folio-launch.mjs` are ordinary files (not reparse points) and `current` selects the physical release with `cli/folio.mjs`; if untrusted, invoke verified absolute Node with installed `folio-launch.mjs folio <subcommand>`.
- **Stage tokens (`folio_run_`):** scoped to one open stage run; bind `taskId`, expose `STAGE_TOOLS` plus conditionals enabled on the stage, ignore client stage context headers, and return `403 forbidden` on mismatched `stageRunId`/`sourceStageRunId`/`sourceTaskId` for comment/evidence writes. Revoked or stale stage tokens fail closed; re-read state instead of switching identities.
- **Client tokens (`desk_`):** fine-grained, default-deny tokens with 13 atomic permissions across 5 modules, 4 presets (`readonly`, `worker`, `paseo_plugin`, `full_admin`), optional expiry, and immutable permissions after issue. `GET /api/agent/v1/token` introspects active client tokens (`permissions`, `scope`, `expiresAt`, `sessionWatchInvalidationGen`; stage tokens get `403`). On `401`/`403`, stop and report the redacted error—never switch tokens or escalate identities.
- **Tool groups:** `STAGE_TOOLS` = `get_task_context`, `get_task_comments`, `get_stage_runs`, `get_linked_task`, `add_comment`, `update_comment_status`, `add_artifact`, `add_evidence`, `submit_review_brief`, `get_review_brief`, `deliver_stage`, `wait_for_task_events`. Conditional: `reject_stage` (earlier non-dispatch stage), `update_task` (`allowAgentEditTask`), `spawn_child_tasks` (`allowAgentSpawnTasks`), `patch_task_workflow` (`allowAgentEditFutureStages`). Setup (`allowAgentSubmitSetupProposal`): `get_setup_context`, `list_setup_history`, `read_setup_history_session`, `submit_setup_proposal`. Dispatch (`allowAgentDispatch`): `get_dispatch_context`, `dispatch_task`. Session subscriptions (`session_watches:write` on `desk_` only): `subscribe_task`, `list_task_subscriptions`, `unsubscribe_task`. Admin tools cover projects/templates/tasks, roles/prompt templates/task types, scheduling/timeout/dispatch/model-switch settings, setup tasks, inbox/metrics, connections/schedules (read-only), external events, and admin workflow controls.
- **Approval and session attachment:** `POST /api/agent/v1/tasks/:id/done` always returns `403 human_accept_required`. Stage tokens cannot call `/accept`, `/reject-unstaged`, `/briefs/:briefId/decide`, or annotation PATCH. Client REST acceptance requires explicit human authorization and `tasks:accept`; brief decisions require explicit human authorization and `briefs:decide`, plus any gated-stage permissions. `attach_session` is available to appropriately authorized clients with `workflow:write`; it is not implied by catch-up intake.

## 2. Paired client stage headers and attribution

- **Headers:** non-`folio_run_` `folio tool call` reads non-blank `FOLIO_TASK_ID`/`FOLIO_STAGE_RUN_ID` and sends `x-folio-task-id` + `x-folio-stage-run-id`; valid `PASEO_AGENT_ID` is also sent as `x-folio-source-agent-id` for dispatch source affinity and default subscription targeting. It never mutates `args.taskId`.
- **Validated, allowlisted defaulting:** although the client schemas still advertise `taskId` as required, the runtime can default an omitted `taskId` for the allowlist below. Both `desk_` headers must identify a real run on the task. Body `sourceTaskId`/`sourceStageRunId` cannot substitute for headers and must match them if present. For omitted-task calls, malformed, incomplete, conflicting, or foreign pairs return `400 bad_field` without revealing whether a foreign run exists.
- **16 approved tools may omit `taskId`:**
  - 9 read-only stage tools: `get_task_context`, `get_task_comments`, `get_stage_runs`, `get_linked_task` (`linkedTaskId` still required), `get_review_brief`, `get_setup_context`, `list_setup_history`, `read_setup_history_session`, `get_dispatch_context`.
  - 7 strongly anchored stage write tools: `update_comment_status`, `wait_for_task_events`, `dispatch_task`, `reject_stage`, `patch_task_workflow`, `deliver_stage`, `submit_review_brief`.
- **4 run guards:** `patch_task_workflow`, `reject_stage`, `wait_for_task_events`, and `dispatch_task` require a non-empty string `expectedRunId` when `taskId` is defaulted from headers; otherwise the call is rejected with `400 bad_field` instead of guessing the current run.
- **`deliver_stage` / `submit_review_brief` active reused run:** on a defaulted call with `stageRunId` omitted, Folio normalizes confirmed same-session reuse and verifies the resolved run against the current run, including at commit time. A stale run returns `409 not_current` (message key `workflow.run_not_current`). On this path an explicit `stageRunId` must be a non-empty string belonging to the task; blank, `null`, or non-string returns `400 bad_field` (message key `agent.stage_run_id_required`).
- **Explicit IDs bypass task defaulting:** on client tools that require a task, an explicit valid `taskId` takes precedence even when unrelated to source headers. Blank, `null`, or non-string IDs return `400 bad_field`; this rule is not the optional-filter behavior below. Explicit-task `deliver_stage` and `submit_review_brief` can select the current run if `stageRunId` is omitted; pass the verified `stageRunId` of the intended run to avoid acting on a newer run after a send-back or restart.
- **18 tools always need explicit `taskId`:** `add_comment`, `add_evidence`, `submit_setup_proposal`, `spawn_child_tasks`, `add_artifact`, `update_task` (admin path; narrow stage-token path unchanged), `close_task`, `start_workflow`, `attach_session`, `approve_stage`, `reset_reject_count`, `link_tasks`, `unlink_tasks`, `preview_task_template_migration`, `migrate_task_template`, `cancel_stage_wait`, `subscribe_task`, `unsubscribe_task`. Omitting `taskId` under stage headers returns `400 bad_field` without writing.
- **2 global optional-filter queries never default:** `list_task_events` and `list_model_switch_events` can query across tasks when `taskId` is omitted, blank, or `null`, even with valid paired headers. Pass a valid explicit `taskId` when you intend to limit the query to that task.
- **Cross-task comment/evidence attribution:** same-task same-stage `desk_` `add_comment`/`add_evidence` calls automatically record the calling run and default `scope: "stage"` comments to that stage. Cross-task calls (context task differs from target `taskId`) and same-task cross-stage `scope: "stage"` comments return `400 bad_field` unless `stageRunId` is explicit (`null` for unattributed, or a valid target-task run ID); `scope: "stage"` with `stageRunId: null` also requires `scopeStageId`. External callers without stage context stay unattributed; stage tokens ignore headers and return `403` on mismatches.

### Linked task comments

`get_linked_task` defaults to at most 49,152 UTF-8 bytes after redaction. Both default and `mode: "full"` show at most 20 selected comments and 20 recent runs as previews. Preview text is capped at 200 UTF-16 code units before an ellipsis and marked `truncated` when shortened; `commentsMeta` reports omitted comments. Full mode lifts the overall size cap without expanding comment or run previews.

With your current stage identity, pass the linked target explicitly and keep `taskId` as the source. The examples omit the source for a stage token or client with validated paired stage headers; other clients must add `"taskId": "<source-id>"`. Clients need `tasks:read`.

```bash
printf '%s' '{"linkedTaskId":"<peer-id>","commentId":"<comment-id>"}' | folio tool call get_task_comments
printf '%s' '{"linkedTaskId":"<peer-id>"}' | folio tool call get_task_comments
```

The first call reads one full redacted body by the displayed comment `id`. The second starts an independent chronological preview list without `beforeId`. Continue with that list's `nextBeforeId` as `beforeId`, never an ID from the selected context previews. Linked lists reject `full: true`; it still works for the source task. Only a current direct link permits reading; private review records and brief attachments are excluded. For REST, use `GET /api/agent/v1/tasks/:id/linked/:linkedTaskId/comments`, adding `/:commentId` for one comment.

## 3. Tasks, dispatch, queues, and scheduling

- **Creation and start precedence:** omitting `projectId` in `create_task` uses the default dispatch project. Start precedence is explicit `stages`/`stagePatches` → explicit/task/project template → default dispatch project with dispatch enabled inserts a dispatch stage (`allowAgentDispatch: true`) → project direct-run env (`defaultConnectionId` + `defaultCwd`, `hasDirectRunEnv: true` in `get_dispatch_context`) runs a template-less single stage. Use live `list_projects`/`list_templates`; omit `templateId` for project default.
- **Dispatch:** `dispatch_task` (dispatch stage or admin) takes `action` and `reason`: `complete`, `run_direct` (1–5 lightweight stages; omit models when `hasDirectRunEnv`), `route_project_template` (non-default project + default/explicit template), or `split` (2–10 children with `parent_of` links; `closeParent` default true). Do not call it when core information is missing or use `deliver_stage` in a dispatch stage (`409 dispatch_required`). Read the current `version` with `get_dispatch_config` before `update_dispatch_config` (`409` for a stale version).
- **Links and children:** `link_tasks` supports `blocks` (optional `unlockStageId`), `parent_of`, `relates_to`; cycles return `400 link_cycle`. Cross-project children: create unstarted, link `blocks`, then `start_workflow`.
- **Same-project batch:** `spawn_child_tasks` and Agent REST `POST /api/agent/v1/tasks/:id/child-tasks` create 1–20 children atomically and return only `{ taskIds }` in input order (REST `201`). `autoStart: true` (default) records each child's start or wait; it does not confirm remote startup. `autoStart: false` creates children without starting them. Only children with `waitForCompletion: true` (default) block advancement after parent delivery; the final stage cannot request that wait, and closed children do not count as done. Client tokens need `tasks:write`, plus `workflow:write` to auto-start or request a wait. Stage tokens require the stage's spawn permission and are limited to 20 children per run.
- **Unknown child receipt:** read the parent task's comments for this run (`get_task_comments`) and its child links (`get_task_context`; use full mode if links were omitted) before deciding whether to submit again. Identical requests can create distinct batches.
- **Queues and resource pools:** tasks waiting on project concurrency slots or resource-pool capacity enter `waiting_slot`; drain order follows `schedulingPolicy` (`continue_current` resumes active tasks within the same wait batch first; `earlier_first` serves earlier submissions first). Stage waits release their concurrency slot rather than holding the queue. `get_scheduling_settings`/`update_scheduling_settings` require `version` for updates.
- **Timeout and send-back limits:** `get_timeout_settings`/`update_timeout_settings` manage the site timeout fallback (`version` required; retired triage fields rejected). Timeouts appear in the inbox and do not cancel/restart/approve runs. Send-back guidance starts at `maxRejects` (1–20, default 3); hard limit is twice that; further regular rejects return `409 auto_reject_limit`. `reset_reject_count` resets without resuming; completion clears the count.

### Remove one task link

1. Run `folio tool list` and `folio tool info unlink_tasks`. Only a `desk_` client with `tasks:write` can list and call the tool; a stage token cannot. Permission does not authorize deleting a particular link.
2. With `tasks:read`, call `get_task_context` for either endpoint with an explicit task ID. Check both endpoints, direction, relation, and any unlock stage. Use the selected `links[].id`, not the other task ID. If replacing a prerequisite, first create and verify the new blocking link.
3. Pass the verified link ID and either endpoint's task ID. Neither ID may be omitted or blank:

   ```bash
   printf '%s' '{"taskId":"<endpoint-task-id>","linkId":"<link-id>"}' | folio tool call unlink_tasks
   ```

4. Re-read both tasks to verify only the selected link disappeared. On an unknown outcome, re-read before retrying. A missing or unrelated task, unknown link, or repeat deletion returns `404 not_found`. `{ "ok": true }` confirms removal, not remote startup. Closing a prerequisite without satisfying its unlock condition does not remove its block. Deleting a block may let the downstream task proceed or queue if no blocks remain. Removing `relates_to` or `parent_of` does not unblock work.

## 4. Stage waits, event semantics, and cancellation

- **Pause/resume:** `wait_for_task_events` applies only to an open agent stage. If all conditions already match, `waited: false` / `already_satisfied` leaves the run and token active; continue. An actual wait revokes the run token, cancels the run, releases the slot and sets `waiting_dependencies` until **all** 1–20 conditions match. It neither delivers the stage nor stops Paseo remotely.
- **Conditions:** `eventType` is `stage.delivered`, `stage.entered`, `stage.rejected`, `task.done`, `task.closed`, or `task.terminal`. `stage.delivered`/`stage.entered` require `targetStageId`; `stage.rejected` allows optional `targetStageId` and matches future rejections only; task-level events forbid `targetStageId`.
- **Terminal matcher and mutual exclusion:** `task.terminal` is a wait matcher that wakes on either completion or closure (resume summary reports the outcome); it is not an emitted task-event type, so never use it as a `list_task_events`/stream filter. Do not pass both `task.done` and `task.closed` for the same target task (`400 bad_field`); use `task.terminal`.
- **Validation and conflicts:** targets must exist and belong to the target task; cycles return `400 link_cycle`; impossible conditions return `409 wait_condition_impossible` (on a done target, `stage.rejected` remains valid because reopening can still reject). Only one active wait per task (`409 wait_active`); pending review blocks new waits; non-agent/inactive stages return `409 not_active`. `already_satisfied` is returned only when all conditions are already met. Blocked waits surface as `stage_wait_blocked` inbox items and reconcile idempotently.
- **Cancellation:** use the human action or `cancel_stage_wait` with a client holding `workflow:write`; pass explicit `taskId` and `expectedRunId: null` while waiting. Canceling removes that wait only. Other `blocks` or scheduling limits can still prevent a new run of the same stage. Rejecting, closing, or completing the task cancels active waits; late events never wake a canceled wait. Stage tokens get `403` on cancellation. Client `wait_for_task_events` requires `expectedRunId`; stage tokens use their own run.

## 5. Ordinary session task subscriptions and notification queues

- **Permission:** `subscribe_task`, `list_task_subscriptions`, and `unsubscribe_task` require a `desk_` token with the high-risk standalone `session_watches:write` permission; `folio_run_` gets `403`, other tokens do not see them. Legacy watch tokens/grants are retired. The permission yields minimal task progress only (never `tasks:read`, comments, evidence, attachments, or history). `paseo_plugin`/`full_admin` presets include it; `readonly`/`worker` do not. Exact-old full token sets upgrade once; revoked tokens stay revoked.
- **Explicit task and targets:** `subscribe_task`/`unsubscribe_task` always require explicit `taskId`; stage context headers never supply it. Any explicit target field (`paseoAgentId`, `serverId`, `connectionId`) requires `paseoAgentId`; partial or invalid explicit targets never fall back. With all target fields omitted, Folio uses `x-folio-source-agent-id` (plus optional `x-folio-source-server-id`); `folio tool call` forwards `PASEO_AGENT_ID` as a target hint, not identity evidence. An unverified session identity returns `400 bad_field` (message key `agent.session_identity_unverified`).
- **Eligibility/errors:** targets must be live ordinary interactive Paseo sessions. Archived, background, stage-bound, or missing sessions return `403 session_watch_ineligible`; ambiguous multi-host/alias hits return `409`; offline unexcluded hosts return `503 paseo_unreachable`; changed host endpoint returns `409 endpoint_changed`. Never guess hosts, aliases, or focus.
- **Delegation/isolation/lifecycle:** explicit targets can wake another session without opt-in; get authorization first. Records and receipts are isolated by token and source kind. `list_task_subscriptions` lists this token's active manual watches for the target. Repeating `subscribe_task` is idempotent; a task completing during subscribe can produce a one-shot `terminal_pending`. `unsubscribe_task` works offline and cannot be undone by an in-flight subscribe. Token revocation/expiry, site binding invalidation, or confirmed archive stops new sends, but cannot retract a send already admitted.
- **Notification queue delivery:** manual/creation/migration watches share one physical head per `(serverId, paseoAgentId, taskId)`, delivering at most once per real task round (`inbox_notification_state.entered_seq` or canonical terminal event seq) with deterministic `messageId = folio-watch:v2:<headId>:<kind>:s<eventSeq>:<sha256[0:10]>` and `activeTurnBehavior: "queue"` (never interrupts active turns). Stale queued deliveries for a superseded round are discarded. Host queue capability (`nonAgentMessageQueue === true`) is checked before claiming or calling `send()`; unsupported hosts stay queued without latching unknown. Verification uses native host identity (item/message ID, payload hash, epoch, sequence anchor) with no wall-clock truncation. Ambiguous sends latch `has_unknown_attempt = 1` and only perform read-only inspection with backoff—no blind resends or key swaps. Known limits: hosts whose `send` defaults to `unarchive` can unarchive in a narrow in-flight archive window; overlap with an active legacy sender is not retroactively deduplicated; legacy unverified rounds stay `pending(delivery_unverified)`; without a site passphrase, human session independence follows the reachable-host boundary.
- **Creation handoff/cutover:** only Agent REST `POST /api/agent/v1/tasks` accepts `creationWatchIntent` (`handoffId`, `siteId`, `serverId`, `paseoAgentId`, optional `connectionId`, `wakeEnabled`, optional `expiresAt`); MCP `create_task`, human, child, and setup creation reject it. `wakeEnabled: false` writes no proof and needs no `session_watches:write`. Handoff routes (`desk_` + `session_watches:write`): `POST /api/agent/v1/session-watch-handoff/watches`, `POST /api/agent/v1/session-watch-handoff/migrations` (`preflight`/`final`), `GET /api/agent/v1/session-watch-handoff/receipts/:handoffId`, `POST /api/agent/v1/session-watch-handoff/watches/:taskId/cancel`, `POST /api/agent/v1/session-watch-handoff/invalidate`. Human cutover routes (`folio_session` + CSRF + same-origin; Bearer `401`): `POST /api/session-watches/cutovers`, `GET /api/session-watches/cutovers`, `DELETE /api/session-watches/cutovers/:id`.

## 6. Review briefs, comments, and evidence

- **Review briefs:** `submit_review_brief` requires `bottomLine`, `sections`, and `approvalEffect` (`complete_stage` or `continue_stage`; dispatch stages allow `continue_stage` only). It pauses in `pending_review` and blocks `deliver_stage`, `dispatch_task`, and `approve_stage`; pending review also blocks workflow patches targeting the current stage or `update_policy`. Revision-requested briefs (`409 review_brief_revision_required`) are revised with `addressedAnnotationIds`. Optional fields include `kind`, `title`, `decisions`, `changeSummary`, and task-owned `attachmentIds` (see live schema). `get_review_brief` reads the latest/specified brief or revision with `annotationFilter` (`all`/`open`/`addressed`). The optional `brief` on `deliver_stage` is informational only (no decisions or approvalEffect).
- **Comments:** `add_comment` is append-only; comment body is 1–20,000 UTF-16 code units after trimming. Valid `kind`/`status`: `question`/`change_request` → `open`/`addressed`; `decision` → `null`/`superseded`; `note`/`review`/`handoff` → `null`. `idempotencyKey` (per task) replays the saved comment without duplicate side effects. `update_comment_status` updates statuses or checklist `itemUpdates`. `scope` defaults to task; a stage run passing `scope: "stage"` defaults to its current stage. `add_artifact` links an http(s) URL or local path. Optional comment fields (items, resolves, supersedes, attachment/artifact refs, image annotations, mentions/refs) are defined by the live schema.
- **Evidence:** `add_evidence` records structured acceptance evidence (`kind`: `diff`/`check`/`review`/`note`, `title`, optional result/summary/command/commit/files/criteria refs, task-owned artifact/attachment links). Stage tokens bind evidence to their own open run; evidence does not check off human acceptance checkboxes. Live schema holds field shapes and limits.

## 7. Workflow patching, lifecycle, and admin operations

- **Workflow patching:** Read `folio tool info patch_task_workflow` before constructing `ops`; it lists each operation's keys and restrictions. Read the current task context for `expectedStageId` and `expectedRunId`. A client omitting `taskId` needs validated paired headers and a non-empty run ID; a stage token binds its own task. A patch detaches template sync without interrupting the session. Stage tokens can patch only eligible unstarted later stages; they cannot touch policy, remove a `human_only` stage, turn on auto-advance for an existing paused gate, or propagate future-edit, setup or dispatch permission. Pending review blocks current-stage or policy patches.
- **Lifecycle:** `close_task` requires `reason` and, for workflow tasks, explicit `expectedRunId` (`null` when no run is open); it preserves history and never satisfies dependencies. `reset_reject_count` resets without resuming. `preview_task_template_migration`/`migrate_task_template` use `planToken`; `update_template` migrates bound open tasks unless `migrateTasks: false` and returns non-blocking `promptCheck`. The audited stage-token `update_task` path requires `allowAgentEditTask`, an open run, non-empty `reason`, and a full audit comment.
- **Optimistic locking:** `update_project`, `update_template`, `update_role`, `update_prompt_template`, `update_dispatch_config`, `update_scheduling_settings`, `update_timeout_settings`, and `update_model_switch_config` require the current `version`; stale versions return `409`. Read the live schema first.
- **Admin operations:** use `folio tool list` for the admin tool set allowed by the token. They cover inbox/metrics, projects and templates, task/workflow controls and lifecycle, setup tasks and proposals, dispatch and scheduling/timeout/model-switch settings, roles/prompt templates/task types, external events, event queries, and read-only connections/schedules. Use live schemas for fields and limits. Never approve Paseo tool permissions; never fabricate host status.
- **REST-only and human-only surfaces:** client REST includes task acceptance/send-back, brief decisions/annotations, task event SSE, connection catalog and session-watch handoff. The cutover control plane uses the human session only. Checklist edits, `reject_stage` `candidateIndex`/`expectedUnreconciled`, and outbound webhook management are human-side operations.

## 8. Errors, conflicts, and unknown outcomes

- Report returned status/code/message; retry only per explicit guidance; never treat timeout or disconnect as cancellation or completion.
- `401`/`403`: stop and report the redacted error; never switch tokens or identities. `400 bad_field`: fix request/attribution fields (headers, explicit IDs, cross-task `stageRunId`, required `taskId`); no write occurs. `404`: verify IDs/linkage. `413 too_large`: reduce attachment size (25 MiB limit).
- `409` conflicts (`not_active`, `not_current`, `review_brief_pending`, `review_brief_revision_required`, `wait_active`, `auto_reject_limit`, `workflow_project_locked`, `dispatch_required`): re-read task state and follow the matching path. For an in-progress launch, `409 paseo_unreachable`/`already_starting` waits for automatic reconciliation. A subscription failing target verification with `503 paseo_unreachable` did not establish a watch; recheck the target when online and retry only if still authorized.
- **Unknown mutation results:** after a network drop, timeout, or ambiguous response, re-read authoritative state (`get_task_context`, `get_review_brief`, `list_task_subscriptions`, `list_task_events`, `get_inbox`) before retrying; do not create duplicate tasks, children, comments, deliveries, or subscriptions. Use `add_comment` `idempotencyKey` for comment retries and idempotent `subscribe_task` replays where applicable. Unconfirmed Paseo dispatches and session-watch sends are never auto-resent; verify in Paseo/Folio before deciding to send back or reconcile manually.
