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

Folio orchestrates repeatable workflows, default dispatch, async stage waits, dependency queues, session task subscriptions, and structured human reviews. Inspect live `list_projects` and `list_templates` rather than assuming IDs.

## Routing Decision

Apply the first matching rule:

- **Assigned Folio stage:** execute that stage directly instead of creating a new task or spawning another stage agent.
- **Explicit bypass** ("直接改，不建任务"), pure questions/brainstorming, or live Skill maintenance: skip Folio.
- **Unclear target repo or root cause:** run read-only diagnosis first, then apply these rules before editing code or creating a worktree.
- **Explicit request to remove one task link:** inspect both endpoints, get explicit authorization for that specific link (restoring a link cannot recall already-dispatched work), and follow "Remove one task link" in [references/capabilities.md](references/capabilities.md).
- **Follow-up on an existing task:** `add_comment` on that task, report the task ID, and stop.
- **Retroactive catch-up ("补个 Folio 单"):** `create_task(autoStart: false)` + `add_comment` (branch, commit, worktree, session ID); report the `idle` task ID. Attach a session only when separately authorized.
- **Matching project with workflow or direct-run env** (`defaultTemplateId`, explicit template, or `defaultConnectionId` + `defaultCwd`): create the task there, report task ID and observed state verbatim, and stop.
- **Cross-project, multi-part, ambiguous-project small task, or explicit triage:** omit `projectId` and call `create_task(autoStart: true)` for default dispatch.
- **No matching project workflow and no backlog/triage request:** execute locally.
- **Folio unreachable, timeout, or 401/403:** stop before writing product code or creating a worktree, report the redacted error, and ask whether to retry or bypass locally.

## CLI Transport, Tokens & Safety

- **CLI:** `folio tool list [--json]` (`{"tools":[...]}`, no RPC envelope), `folio tool info <tool> [--json]` (single tool object, authoritative live schema, no RPC envelope), `folio tool call <tool> [<json>]` (reads UTF-8 JSON from stdin when omitted; on Windows PowerShell 5.1 always pipe UTF-8 stdin instead of passing JSON args to `folio.cmd`), `folio attachment upload|download`, `folio --version` (app version, not ownership proof).
- **Trusted CLI & credentials:** Verify `folio` resolution (`type -a folio` / `Get-Command folio -All`) points to the trusted install before executing an ambiguous binary (see [references/capabilities.md](references/capabilities.md) §1 for POSIX/Windows recovery & PS 5.1 UTF-8 stdin); never modify `PATH` or shell profiles. Inside a stage, `FOLIO_TOKEN` pairs only with `FOLIO_BASE_URL` (otherwise personal config; full precedence in [references/attachments.md](references/attachments.md)). Never read config tokens into context, print tokens, or switch tokens on `401`/`403`.
- **Token scopes:** `folio_run_` binds one open run (`STAGE_TOOLS` + stage conditionals, ignores client headers); `desk_` is permission-scoped across 13 atomic permissions (default-deny).
- **Authorization:** Workflow mutations (`deliver_stage`, `approve_stage`, `reject_stage`, `start_workflow`, `dispatch_task`, `patch_task_workflow`, `close_task`, `update_task`, `cancel_stage_wait`, `reset_reject_count`, `submit_review_brief`, `wait_for_task_events`, `spawn_child_tasks`, `subscribe_task`, `unsubscribe_task`, admin mutations) require explicit user authorization or applicable stage instructions. `human_only` approval, REST `/accept`, and `/briefs/:id/decide` always require explicit human authorization. Never approve Paseo tool permissions from Folio.
- **Unknown outcomes:** After a timeout or disconnect, re-read live state (`get_task_context`, `get_review_brief`, `list_task_subscriptions`, `list_task_events`) before retrying so mutations are never duplicated. `409 paseo_unreachable` and `409 already_starting` reconcile automatically.

## Record, Link & Start Tasks

- **Card vs comment:** Keep `title`, `description`, and `acceptanceCriteria` human-readable (outcome, scope, observable checks). Put paths, symbols, IDs, logs, and test outputs in `add_comment` or `add_evidence`.
- **Start modes:**
  - Immediate: `create_task(autoStart: true)` (omit `projectId` for default dispatch).
  - With pre-start technical context: `create_task(autoStart: false)` → `add_comment` → `start_workflow`.
  - Backlog: `create_task(autoStart: false)`.
  - Predecessor dependency: `create_task(autoStart: false)` → `link_tasks(taskId: predecessor, targetTaskId: new, relation: "blocks", unlockStageId?)` → `start_workflow` on new task.
- Report task ID and exact observed state (`started`, `waiting_dependencies`, `waiting_slot`, `idle`, error, or no stages).

## Execute an Assigned Stage

Call `get_task_context` with `mode: "stage"` first (pass explicit `taskId` when neither an open stage token nor validated paired stage headers apply):

```bash
printf '%s' '{"mode":"stage"}' | folio tool call get_task_context
```

Fetch omitted/truncated details with `get_task_comments`/`get_stage_runs` (`full: true`) or `includeOmitted: true`. For linked tasks, keep source `taskId` and pass `linkedTaskId`.

Apply the applicable path:

1. **Dispatch (`dispatch_task` in `availableActions`):** call `get_dispatch_context`, then `dispatch_task` once (`complete` | `run_direct` | `route_project_template` | `split`; keep `allowAgent*` flags off on proposed stages). If core info is missing, post an open `question` comment or `continue_stage` review brief and stop.
2. **Human decision (`submit_review_brief`):** use blocking briefs (`complete_stage` / `continue_stage`) when stage instructions require human sign-off or for real multi-option tradeoffs, first-time visual sign-off, or irreversible external side effects—then stop (`409 review_brief_pending` / `review_brief_revision_required` block `deliver_stage`, `dispatch_task`, and `approve_stage`). If the user already gave a clear decision in conversation/comments with no open branch choices or new irreversible side effects, log `add_comment(kind: "decision")` and advance via `deliver_stage`. Pass `addressedAnnotationIds` on revisions; supersede a stale `pending_review` brief on the same open run directly by publishing `rev + 1`.
3. **Async upstream wait (`wait_for_task_events`):** use instead of polling. On `waited: false` / `already_satisfied`, continue; on actual wait, stop immediately (run token revoked, slot released). Use `task.terminal` (wait matcher only, not an event filter) instead of combining `task.done` + `task.closed`.
4. **Child fan-out:** same-project uses `spawn_child_tasks` (1–20 children; `waitForCompletion: true` invalid on last stage); cross-project (authorized client token only) creates unstarted children → links `blocks` → starts them. Wait for blocking children before a final delivery (`done` does not wait on `blocks`).
5. **Verified blocker (`reject_stage`):** write evidence + required fix via `add_comment`, then `reject_stage` (verify state moved instead of delivering).
6. **Conflicts:** `409 paseo_unreachable`/`already_starting` → wait for reconciliation; `409 not_active`/`not_current` → re-read state; unresumable failed run → authorized `reject_stage`.
7. **Deliver:** write findings via `add_comment`/`add_evidence`, then call `deliver_stage`.

## References (Read Only When Needed)

- [references/capabilities.md](references/capabilities.md) — tool catalog, paired client stage headers & 16-tool `taskId` defaulting, linked-task comment pagination, stage wait/queue/cancellation semantics, ordinary Paseo session subscriptions (`session_watches:write`), workflow patching, REST routes, and admin ops.
- [references/attachments.md](references/attachments.md) — streaming `folio attachment upload|download`, linked-task direct HTTP downloads, overwrite/stdout rules, and credential isolation precedence.
