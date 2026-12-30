---
name: folio
description: >
  Folio is the configured workflow and task-orchestration system. Use before
  creating a worktree, editing product code, or running repeatable end-to-end
  workflows (dev → review → merge → release/deploy, design review, recurring
  pipelines) — including new requirements (新增需求, 加个功能) and bug fixes
  (修 bug, 报错, 修复), even when Folio is not named. Also use for backlog or
  default-dispatch intake (记个待办, 丢进 Folio, 默认分发, folio-task),
  retroactive catch-up (补个 folio 单), executing assigned Folio stages
  (Task ID: tsk_..., get_task_context, deliver_stage, reject_stage,
  dispatch_task, submit_review_brief, wait_for_task_events, spawn_child_tasks,
  patch_task_workflow), ordinary Paseo session task subscriptions
  (subscribe_task, list_task_subscriptions, unsubscribe_task), Folio
  attachments (附件, 截图, 上传, 下载), Folio admin config/ops, and Folio
  CLI/HTTP/MCP errors. Not for pure questions, live Skill maintenance, or
  explicitly requested direct local execution.
---

# Folio

Folio orchestrates repeatable workflows, default task dispatch, async stage waits, dependency queues, ordinary Paseo session task subscriptions, and structured human reviews. Inspect Folio (`list_projects`, `list_templates`) before creating a worktree, editing product code, or spawning an agent when the request fits a tracked workflow.

## Routing decision

Apply the first matching rule:

- **Assigned Folio stage:** execute that stage directly (see below) instead of creating a task or spawning another stage agent.
- **Explicit bypass** (e.g., “直接改，不建任务”), pure questions/brainstorming, or live Skill maintenance: skip Folio.
- **Unclear target repo or root cause:** run read-only diagnosis first, then apply these rules before editing code or creating a worktree.
- **Explicit request to remove one task link:** follow “Remove one task link” in the [capabilities reference](references/capabilities.md), not the follow-up comment route below. Delete only after verifying the exact authorized link; restoring it cannot recall work already dispatched.
- **Follow-up on an existing task:** call `add_comment` on that task, report the task ID, and stop.
- **Retroactive catch-up (“补个 Folio 单”):** call `create_task(autoStart: false)` and `add_comment` with branch, commit, worktree path, and session ID; report the `idle` task ID. Attach a session only when separately authorized.
- **Matching project with workflow or direct-run env** (`list_projects` shows `defaultTemplateId`, explicit template, or `defaultConnectionId` + `defaultCwd`; `get_dispatch_context` exposes `hasDirectRunEnv: true`): create the task there, report task ID and observed state, and stop.
- **Cross-project, multi-part, or ambiguous-project small task / explicit Folio triage:** omit `projectId` (routes to default dispatch) and call `create_task(autoStart: true)` so default dispatch resolves `complete`, `run_direct`, `split`, or `route_project_template`.
- **No matching project workflow and no backlog/triage request:** skip Folio and execute locally.
- **Folio unreachable, timeout, or 401/403:** stop before writing product code or creating a worktree, report the exact redacted error, and ask whether to retry or bypass locally.

## Tool transport and boundaries

- **CLI transport:** use the `folio` CLI for discovery, schema inspection, calls, and attachments.
  - `folio tool list [--json]` lists tools exposed to the current token.
  - `folio tool info <toolName> [--json]` reads the live field reference for a visible tool. Use the default text for reading and `--json` for one tool object (read `.inputSchema` directly). See [references/capabilities.md](references/capabilities.md) for tool names.
  - `folio tool call get_task_context` invokes a tool: `folio tool call` plus a canonical name and optional JSON arguments. Omit JSON arguments to read one UTF-8 JSON object from non-TTY stdin (blank stdin or TTY defaults to `{}`). Pass multiline, Unicode, or complex JSON through stdin.
  - `folio attachment upload|download` streams attachment bytes over HTTP; see [references/attachments.md](references/attachments.md).
  - `folio --version` prints the numeric application version (from `package.json`), not a Skill name or Skill version.
- **Windows PowerShell 5.1:** `.cmd` argument parsing corrupts JSON arguments, especially multiline or Unicode payloads. Pipe UTF-8 JSON on stdin in a scoped UTF-8 output pipeline, for example:

  ```powershell
  & {
    $previousOutputEncoding = [Console]::OutputEncoding
    $OutputEncoding = [Text.UTF8Encoding]::new($false)
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    try {
      Get-Content -Raw -Encoding UTF8 .\args.json | folio tool call add_comment
    } finally {
      [Console]::OutputEncoding = $previousOutputEncoding
    }
  }
  ```

  Never pass JSON arguments to `folio.cmd`; use the same stdin pipeline with the verified recovery command if the short name is unavailable.
- **Trusted CLI:** inspect command resolution without executing an unknown `folio` (`type -a folio` on POSIX, `Get-Command folio -All` in PowerShell). Use the verified installed command if it and its Node resolution are trusted. Otherwise, use a verified absolute Node executable and the installed entry below. Both must work independently of the Skill directory. Compare the entry and release against the known install location and release source; a name or marker alone proves nothing. If you cannot verify them, stop without modifying `PATH` or shell profiles.
  - **POSIX:** verify the bin symlink points to the installation's `app/cli/folio`, then resolve `app` to its physical release. Verify the wrapper and `cli/folio.mjs` there. For an absolute Node invocation, set `TSX_TSCONFIG_PATH` to that release's `tsconfig.json` for the command when using the full install, as the wrapper does. The CLI-only `folio.mjs` does not use TSX. Pass the same subcommand and arguments to the verified `cli/folio.mjs`.
  - **Native Windows:** verify that `folio.cmd` and `folio-launch.mjs` in the installed bin directory are ordinary files, not reparse points. Compare the wrapper's exact bytes and the launcher's full body and bound install directory against the trusted installer; check that `current` selects the expected physical release with `cli/folio.mjs`. If short-name or Node resolution is not trusted, run the verified absolute Node with the absolute installed `folio-launch.mjs` path followed by `folio` and the subcommand. The unbound `windows-launch.mjs` from source is not an entry point. Keep using stdin for JSON.
- **Credentials and errors:** `folio` resolves credentials from env/config inside the CLI process, refuses redirects, and redacts known tokens from CLI text output (not raw attachment bytes; see [references/attachments.md](references/attachments.md)). Never read config tokens into context or expose tokens in argv, output, or logs. On `401`/`403`, stop and report the redacted error—never switch tokens or escalate identities.
- **Token scope:** stage tokens (`folio_run_`) bind their open run's `taskId`, expose only `STAGE_TOOLS` plus conditional tools enabled on that stage, and ignore client stage headers. Client tokens (`desk_`) are permission-scoped (13 atomic permissions across 5 modules, default-deny); task-scoped calls require explicit `taskId` except the validated header defaulting below. Inspect `tools/list` rather than assuming admin or watch capabilities.
- **Authorization:** `deliver_stage`, `approve_stage`, `reject_stage`, `start_workflow`, `dispatch_task`, `patch_task_workflow`, `close_task`, `update_task`, `cancel_stage_wait`, `reset_reject_count`, `submit_review_brief`, `wait_for_task_events`, `spawn_child_tasks`, `subscribe_task`, `unsubscribe_task`, and admin config mutations require explicit user authorization or applicable stage instructions. Approving `human_only` stages or calling REST `/accept` or `/briefs/:briefId/decide` always requires explicit human authorization, even with an admin token. Never approve Paseo tool permissions from Folio.
- **Unknown outcomes and duplicates:** after a timeout, disconnect, or unknown mutation result, do not retry blindly or create a duplicate task, child, subscription, delivery, or comment. Re-read state first (`get_task_context`, `get_review_brief`, `list_task_subscriptions`, `list_task_events`) to confirm whether it landed, then retry only if readback proves it did not. Use `idempotencyKey` on `add_comment` for safe replays; repeated `subscribe_task` calls are idempotent. `409 paseo_unreachable` and `409 already_starting` wait for automatic reconciliation; timeouts are neither cancellations nor completions.

## Record, link, and start tasks

Match the named project/template via `list_projects` and `list_templates`. Omit `templateId` to use the project default unless the user specified one; rely on live data rather than baked-in project, template, role, or stage IDs.

- **Card vs comment/evidence:** keep `title`, `description`, and `acceptanceCriteria` human-readable (outcome, scope, observable checks). Put paths, line numbers, internal IDs, raw logs, and test output in `add_comment` (body up to 20,000 UTF-16 code units after trimming) or `add_evidence`. Set `nextAction` to the immediate step.
- **Start modes:**
  - **Immediate start:** `create_task(autoStart: true)` (also accepts `stages`, `stagePatches`, `worktreeEnabled`, `worktreeBase`; omitting `projectId` triggers default dispatch).
  - **With pre-start technical context:** `create_task(autoStart: false)` → `add_comment` → `start_workflow` so the first stage receives the comment.
  - **Backlog / hold:** `create_task(autoStart: false)`; record what is waiting in `description`/`nextAction` and leave it idle.
  - **Predecessor dependency:** `create_task(autoStart: false)` → `link_tasks(taskId: predecessor, targetTaskId: new, relation: "blocks", unlockStageId?)` → `start_workflow` on the new task (sets `waiting_dependencies` without spawning an agent; wakes on predecessor completion or `unlockStageId` delivery).
- **Done:** report task ID and exact observed state verbatim (`started`, `waiting_dependencies`, `waiting_slot`, `idle`, error, or no stages).

## Execute an assigned stage

Call `get_task_context` with `mode: "stage"` first. Omit `taskId` for an open stage token or a client token with validated paired stage headers. Without either, include the intended `taskId` explicitly. Example from a stage session:

```bash
printf '%s' '{"mode":"stage"}' | folio tool call get_task_context
```

Check `rules.availableActions`, `reviewBrief`, `commentContext`, `parents`, and `childProgress`. If `historySummary`/`commentContext` omits or truncates load-bearing details, or `*InPrompt`/`*InSession` omits needed text, fetch via `get_task_comments`/`get_stage_runs` (`full: true`) or re-read with `includeOmitted: true` / `mode: "full"`. If Folio is unreachable, stop and report the exact error.

For a parent or other directly linked task, keep the same identity and source `taskId`. `get_linked_task` shows only selected previews even in `mode: "full"`; follow `readMore.comments` to read one comment or search the independent preview list. See “Linked task comments” in the [capability reference](references/capabilities.md). Do not switch `taskId` to the peer or use a selected preview ID as a page cursor.

Apply the applicable path:

1. **Dispatch stage (`dispatch_task` in `availableActions`):** call `get_dispatch_context`, then call `dispatch_task` once (`complete` | `run_direct` | `route_project_template` | `split`) with a clear `reason` (`deliver_stage` returns `409 dispatch_required`; keep all `allowAgent*` permission flags off on proposed stages, since enabling them returns `403 future_permission_spread`). If core information is missing, post a concise numbered question via `add_comment(kind: "question", status: "open")` or `submit_review_brief(approvalEffect: "continue_stage")` and end the turn.
2. **Structured human review or decision (`submit_review_brief`):** when stage instructions require human approval or option selection, submit a review brief (`approvalEffect: "complete_stage"` or `"continue_stage"`) and stop immediately—`pending_review` (`409 review_brief_pending`) and `revision_requested` (`409 review_brief_revision_required`) block `deliver_stage`, `dispatch_task`, and `approve_stage`. When revising after feedback, pass `addressedAnnotationIds`.
3. **Async upstream wait (`wait_for_task_events`):** call it instead of polling or delivering. On `waited: false` / `already_satisfied`, continue the same run. Only an actual wait pauses the stage (`waiting_dependencies`), releases the slot, and resumes when all conditions match.
4. **Child task fan-out:**
   - **Same-project:** when authorized, call `spawn_child_tasks` for 1–20 children. The whole batch is accepted locally and returns only `taskIds` in input order; automatic startup is not a remote-start confirmation. For a lost receipt, check the parent task's comments for this run and child links before retrying. See [capabilities](references/capabilities.md) for wait rules and permissions.
   - **Cross-project with an authorized client token:** `create_task(autoStart: false)` each child → `link_tasks(taskId: child, targetTaskId: this task, relation: "blocks")` → `start_workflow` each child before advancing. A stage token cannot use this path. Wait for blocking children before a final delivery (`done` does not wait on `blocks`).
5. **Verified blocker (`reject_stage`):** write evidence and the required fix via `add_comment`, then call `reject_stage` (stage token: `{ reason, targetStageId?, nextAction? }`; admin token: also pass `stageId` and `expectedRunId`). Verify the task moved to the target stage instead of delivering.
6. **Errors and 409 conflicts:**
   - `409 paseo_unreachable` or `409 already_starting`: wait for automatic online reconciliation.
   - `409 review_brief_pending` / `409 review_brief_revision_required`: wait for the human decision or revise the brief with `addressedAnnotationIds` before delivering or dispatching.
   - `409 not_active` / `409 not_current`: re-read task and stage state, then re-apply these rules.
   - Unresumable failed/interrupted run: use authorized `reject_stage` with a reason.
7. **Deliver:** write structured findings via `add_comment` / `add_evidence` as needed, then call `deliver_stage` (optionally with an informational-only `brief`).

### Paired client stage headers and attribution

For `desk_` client tokens, `folio tool call` forwards non-blank `FOLIO_TASK_ID`/`FOLIO_STAGE_RUN_ID` as paired headers without changing the body. Client tool schemas still advertise required `taskId`; runtime permits omission only for the 16 [allowlisted tools](references/capabilities.md), after validating both headers against a real run on that task. Missing, malformed, mismatched or conflicting headers cannot default the task. On defaulted calls, `patch_task_workflow`, `reject_stage`, `wait_for_task_events`, and `dispatch_task` also require non-empty `expectedRunId`. Defaulted `deliver_stage` and `submit_review_brief` with omitted `stageRunId` bind the normalized calling run and reject if it is not current.

On client tools that require a task, explicit `taskId` takes precedence; a blank, `null`, or non-string value is rejected, never defaulted. Explicit-task `deliver_stage` or `submit_review_brief` without `stageRunId` can select the current run even when the caller's run is stale. Pass the verified `stageRunId` for the intended run; the source headers are not a run guard. `add_comment`/`add_evidence` always require explicit `taskId` from clients and also explicit attribution for cross-task writes (`stageRunId: null` or the intended target run). `subscribe_task`/`unsubscribe_task` require explicit `taskId`. For `list_task_events`/`list_model_switch_events`, headers never narrow the query: omitted, blank, or `null` filters can query across tasks. To limit the query to one task, pass its valid `taskId` explicitly.

### Stage waits, queues, and cancellation

- **ALL and terminal semantics:** `wait_for_task_events` takes 1–20 conditions and resumes only when every condition matches (AND); all already met returns `already_satisfied`. `task.terminal` wakes on either completion or closure (outcome in resume summary) but is a wait matcher, not an emitted event type—do not use it in event filters. Never combine `task.done` + `task.closed` for the same target (`400 bad_field`); use `task.terminal`. Task-level events forbid `targetStageId`; `stage.delivered`/`stage.entered` require it; `stage.rejected` allows optional `targetStageId` and matches future rejections only. Impossible conditions return `409 wait_condition_impossible` (a done target can still accept `stage.rejected` for future reopening); cycles return `400 link_cycle`.
- **Exclusion and cancellation:** only an open agent stage can wait, with one active wait per task (`409 wait_active`); pending review blocks new waits, and blocked waits surface as `stage_wait_blocked` inbox items. Cancel via the human action or `cancel_stage_wait` with a client holding `workflow:write` and explicit `taskId` plus `expectedRunId: null` while waiting. This cancels the wait, not other dependencies or scheduling limits; a new run is not guaranteed immediately. Rejecting or closing the task cancels active waits; late events cannot wake a canceled wait. Stage tokens get `403` on cancellation.
- **Queues:** tasks waiting on project concurrency/resource pools stay in `waiting_slot` and drain by the site scheduling policy (`continue_current` or `earlier_first`). A stage wait releases its concurrency slot instead of holding the queue.

### Ordinary Paseo session task subscriptions

- **Permission and scope:** `subscribe_task`, `list_task_subscriptions`, and `unsubscribe_task` require a `desk_` token with `session_watches:write` (`folio_run_` gets `403`; legacy watch tokens/grants are retired). Records are isolated by token and source kind; the permission returns minimal progress only, never comments, evidence, attachments, or history.
- **Explicit task and targets:** `subscribe_task`/`unsubscribe_task` require explicit `taskId`. Any explicit target field (`paseoAgentId`, `serverId`, `connectionId`) requires `paseoAgentId` and suppresses header fallback even if invalid. With no explicit fields, source headers select the target but are not proof of identity; `folio tool call` can forward `PASEO_AGENT_ID` as the agent hint. Only live ordinary interactive Paseo sessions are eligible; verify ambiguous or offline targets rather than guessing.
- **Delegation and revocation:** targeting another session can notify or wake it without opt-in; get authorization first. `subscribe_task` is idempotent; `unsubscribe_task` works offline and never wakes the recipient. Revocation/expiry, endpoint invalidation or confirmed archive prevents new sends; a send already admitted is not retracted.
- **Notification queues:** deliveries use `activeTurnBehavior: "queue"` (never interrupting an active turn) and a deterministic `messageId`, at most once per real round/terminal state. Host queue support (`nonAgentMessageQueue`) is checked before claiming or sending; unsupported hosts stay queued without becoming unknown. Ambiguous sends latch an unknown attempt and only run read-only inspection with backoff—no blind resends or key swaps. Creation-watch handoff and cutover routes are covered in [references/capabilities.md](references/capabilities.md).

## Attachments and credential isolation

Use `folio attachment upload` and `folio attachment download` to stream bytes over HTTP rather than tool JSON or base64. Inside a stage, if `FOLIO_TOKEN` is injected it pairs only with `FOLIO_BASE_URL`; without an injected token, both `baseUrl` and `token` come from personal config and ignore the stage address and `DESK_*`. Never read config tokens into context, guess a site address, or retry with another identity; on `401`/`403` stop with the redacted error. For linked-task stage downloads, use the direct HTTP route in [references/attachments.md](references/attachments.md).

## References

- [references/capabilities.md](references/capabilities.md) — tool discovery index, token/header attribution, stage waits, session subscriptions and queues, review briefs, workflow patching, REST-only routes, and admin ops.
- [references/attachments.md](references/attachments.md) — streaming upload/download, linked-task direct HTTP downloads, overwrite/stdout rules, and credential isolation precedence.
