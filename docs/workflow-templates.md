# Workflow template rules

[简体中文](workflow-templates.zh-CN.md) · [Back to Workflow tasks](../README.md#workflow-tasks)

A task takes a snapshot of its workflow template when you start the workflow, even if it then waits for a dependency or a concurrency slot. You can choose a template before starting or use the current project's default. Deleting a template does not change an existing snapshot.

Saving an existing template in the web UI also leaves snapshots unchanged, then asks you to migrate eligible tasks in one step when at least one bound, unfinished task would receive a patch or cannot be migrated yet. The prompt lists tasks that will receive a patch (with a short summary, and a note when some changes are skipped), tasks that cannot be migrated (with the first reason), and how many are already current. One click applies the previewed patch. Save only, Esc, and close migrate nothing. If every candidate is already current, or there are none, there is no prompt. Creating, importing, or saving a copy does not prompt. If the check fails, the template stays saved and no task is migrated.

The same rule serves the web prompt and MCP. For each bound task that is not closed, completed, or still unbound, Folio plans one workflow patch. Delivered stages stay as history: deleting, merging, or moving them in the template does not block the task and does not insert those stages back into the future. The current stage can take safe field updates in place, including while a run is open, without interrupting that session. A stage that was delivered and is still the current stage, waiting for a person, is still that current stage: safe fields, including the prompt, mode, and model candidates, update in place and apply the next time the stage is entered. Its name stays, so the recorded delivery keeps the original stage name, and that delivery is not rerun. Pending stages can be updated, inserted, removed, or reordered. Task policies sync, and the send-back count does not reset. A single conflicting change is skipped and reported; the other patches still apply. If nothing can be applied and something was skipped, the task is skipped. If nothing changed, it is already current. Closed, completed, and unbound tasks are omitted and are not written.

MCP `update_template` runs that migration after a successful save when `migrateTasks` is omitted or `true`. Pass `migrateTasks: false` to save the template only; later bindings pick up the new template, and existing snapshots stay as they are. A non-boolean `migrateTasks` is rejected and writes nothing. Human and admin REST template updates never migrate tasks. Callers must not send the removed `scope` field (`full`, `prompts_only`, or `tail`); Folio rejects it with `bad_field`.

In the migration preview, expand **Stage prompt changed** on a stage whose prompt will change. An empty prompt is labeled **No stage prompt**. The preview also shows the patch summary, policy diff, and skipped changes. Confirming updates only this task's snapshot. Future runs use the new prompt, including when you send the task back to a stage; migration itself does not rerun it or message a running session. A one-click or MCP batch migration does not dispatch, interrupt, or message a running session. Confirm with the preview token. If the template or task changed, confirmation returns `migration_stale_plan` and writes nothing; in a batch, only that task is skipped.

- [Send-back limits and guidance](#send-back)
- [Paseo auto-archive](#auto-archive)
- [Reusing a stage Agent](#reuse-stage-agent)
- [Workspace isolation](#workspace-isolation)
- [Delay stages](#delay)

<a name="send-back"></a>

## Send-back limits and guidance

- **Guidance threshold:** Set a whole number from 1 to 20 (default: 3). The task shares one count across stages. Manual send-backs increment it but are not blocked by either limit; a person can send work back to the current or an earlier stage. An Agent stage can specify an earlier default target.
- **Guidance:** At or above the threshold, Folio includes guidance in the prompt for each subsequent Agent stage launch, even when the host does not inject Folio MCP. You can enter up to 4,000 characters after trimming. Leave it blank for the built-in English guidance, which asks the Agent to review the cause of rework and resolve upstream disagreements rather than repeat the same approach.
- **Hard limit:** Twice the threshold. For example, with a threshold of 3, the request that brings the count to 6 still goes through. The next valid automatic send-back is blocked and the workflow pauses for a person to approve or send it back. The blocked request does not increment the count.
- **Reset:** Only completing the task or explicitly resetting its send-back count clears the count. Resetting alone does not resume a paused workflow.

<a name="auto-archive"></a>

## Paseo auto-archive

The two options are independent and off by default. Archival runs after delivery, completion, or direct closure. A failed or unconfirmed archive does not undo the delivery, completion, or closure.

- **Archive Agent after stage delivery:** Archives only the Paseo Agent for the run that just delivered successfully. It does not archive failed, rejected, canceled, or still-undelivered runs, or earlier attempts. It does not prevent subsequent stages from starting or reusing the Workspace.
- **Archive Workspace on completion or closure:** On normal completion or direct closure, Folio applies the same checks to the Paseo Workspaces it created for the task. Eligible Workspaces are archived with their Agents and terminals, even if the task’s own Agents are active. Paseo removes managed worktree directories when no active references remain; uncommitted changes there may be lost. It does not delete a regular local checkout. Direct closure does not deliver or accept any stage, stop Agents separately, unblock unsatisfied dependencies, or archive Workspaces of previously closed tasks. See the task activity log for confirmed results or skip reasons.
- **Sharing and ownership checks:** Folio verifies creation and ownership for each Workspace, checks other Folio tasks for shared use, then checks Paseo's public directory of unarchived Agents (including background Agents). It skips the Workspace if it finds an Agent belonging to someone else (including an unlabelled Agent), cannot confirm ownership or sharing, or the host is offline or its endpoint changed. The directory check needs one complete response of at most 200 entries; Folio skips archival rather than combining multiple pages.
- **Limits of the check:** Agents missing from the public directory (for example, Agents with unavailable or hidden providers, or internal Agents) cannot be checked and are archived with the Workspace. An Agent started after the sharing check but before the archive request may also be archived.
- **Both options on:** On normal completion with an Agent as the final stage, Folio requires confirmed archival of that final Agent before archiving Workspaces. This prerequisite does not apply to a final human-only or delay stage, or to direct closure. Closure never triggers Agent archival for an undelivered stage.
- **Failure and recovery:** Folio does not retry failed or unconfirmed archive requests. Check in Paseo and archive manually if needed. If sending a completed task back requires reusing an archived Workspace, restore it in Paseo before sending the task back. Folio does not restore it or silently substitute another worktree.

<a name="reuse-stage-agent"></a>

## Reusing a stage Agent

- **When it applies:** This option is off by default. On re-entry to an Agent stage of the same task, Folio checks the last Agent bound to that stage. If it is compatible and resumable, Folio continues that session with the latest task context. It does not reuse an Agent from another task or stage.
- **When Folio creates an Agent:** On the first run, if the original Agent is confirmed missing, archived, not resumable, or has pending permissions, or if its host, endpoint, Workspace, directory, provider family or MCP setup is incompatible. Folio also falls back to creating an Agent if the online host explicitly rejects a model change or the continuation message. Folio does not resume a known archived Agent or clear its pending permissions.
- **When Folio waits:** A disconnected host, unknown Agent state, or uncertain delivery of a continuation message does not justify creating a replacement. Folio waits for verification rather than dispatching a second Agent. If a send still cannot be confirmed after reconnecting, check the session in Paseo before sending the stage back.
- **With auto-archive:** The options can be enabled together. An Agent archived after delivery will not be reused, but an unarchived Agent may still qualify (for example, if it was sent back without delivering).

<a name="workspace-isolation"></a>

## Reusing a worktree across stages

- **In the template editor:** Folio previews groups of Agent stages using the host override and directory entered for each stage. The template is not tied to a project, so a blank field is grouped separately from an explicit value.
- **At runtime:** Folio fills in a blank host or directory from the task project's current defaults, then groups Agent stages by the resolved host and directory. Both layers trim directory whitespace and remove trailing `/` except for the root `/`.
- **When groups merge:** If two stages use the same host, one leaves its directory blank, and the other enters that project's default directory explicitly, the editor shows separate groups but the stages share a group at runtime. The first Agent stage in that group with **Parallel isolation** enabled creates the worktree; later Agent stages in the group inherit it even if they also enabled isolation. Earlier stages do not inherit it. To keep the preview and runtime grouping aligned, use the same settings for those stages: either leave the fields blank consistently or enter the same values explicitly.
- **If the worktree cannot be reused:** The run waits if Folio cannot verify the original worktree because the host is offline or unverified, and fails if the worktree is confirmed missing. Folio does not fall back to the project directory or create a second worktree.

<a name="delay"></a>

## Configuring a delay stage

- **Relative delay:** A positive whole number of seconds, minutes, hours, or days, measured from entry into the stage.
- **Absolute time:** Enter an ISO timestamp with `Z` or a numeric UTC offset, or fill it from the browser's local time. If daylight saving time skips the selected local time, choose another time or enter the ISO timestamp directly. If it occurs twice, choose an offset before the form writes the timestamp.
- **Daily time:** Enter `HH:mm` and a time zone such as `America/New_York`. The stage waits for the next future occurrence in that zone. A skipped local time moves the wait to the next day with a match; when the local time occurs twice, Folio uses the earliest occurrence that is still in the future.

## Sharing a template between instances

1. Select a saved template and choose **导出模板** (Export template) to download a `.json` file or copy its JSON. Review the template description, stage prompts, and send-back guidance before sharing: Folio exports this text as written and does not redact it. Credentials, host bindings, working directories, and task records are excluded as structured fields.
2. In the destination instance, choose **导入模板** (Import template) and select the local file or paste the JSON (up to 1 MiB). For a template with Agent stages, explicitly choose a model catalog host. Review model candidates and reconfigure local host or directory overrides as needed. If removing source bindings merges isolated worktrees, the review identifies affected stages so you can restore separate isolation with local bindings.
3. Choose **确认导入并保存** (Confirm import and save) to create a new template. An existing template with the same name is not overwritten. Cancelling saves nothing, and importing never changes tasks or starts a workflow. Select the imported template when creating a task; the task takes its snapshot when you start the workflow.

The 1 MiB limit applies to the exchange JSON, not the local settings added during review. Only `folio.workflow-template` version 1 is supported. Cross-version compatibility is not guaranteed.

## Reminders for long-running Agent stages

In an Agent stage's advanced settings, leave the time limit empty to disable it, or set a limit from 1 minute to 30 days. The policy is copied when the task starts its workflow. Use template migration to apply a changed policy to a task that already has a workflow snapshot.

Folio starts the timeout clock when the run first enters **Running**, not while it is queued or waiting for the initial Agent to start. An overdue run appears in the inbox and in task detail. It keeps running with the same token; Folio does not restart, cancel, or approve it. A disconnected host or pending Paseo permission takes precedence. Open the workspace in Paseo, choose **Keep waiting** to defer the reminder by one interval, or explicitly send the stage back. When restarting the current Agent stage, you can select a configured model candidate. Browser notifications require an open Folio page, the template's notification option, and your opt-in; the inbox still works without them.

Task detail reports token usage, cost, and context only as supplied by Paseo. Unreported cost, a reported `$0.00`, and a positive charge below display precision (`<$0.0001`) are distinct. Coverage counts indicate partial data; cumulative Agent runtime excludes separate human and delay stages, while total workflow time includes them.

Usage includes human messages sent in Paseo while the Agent session is bound to the current run. Folio subtracts the pre-reuse baseline so previous usage is not counted twice. An older or partial refresh cannot lower a cumulative baseline already reported for that session. Recording session usage does not accept a turn's output or advance the workflow.

## Custom workflow for one task

The web UI does not edit a task's stages or models. An admin token can shape one task when starting it, or patch it later. A stage token can patch only when that Agent stage has **Allow the stage Agent to adjust later stages that have not started** turned on.

- **Custom stages at start:** `create_task` with `autoStart: true`, or `start_workflow`, may send `stages` and optional task policy fields. Do not also send `templateId` or `stagePatches`. The task starts from those stages with `templateId` null, so later template migration does not overwrite it.
- **Patch a template at start:** send `stagePatches` and an optional `templateId`. Stage ids in the patch are the template's stage ids. An empty `stagePatches` list is ignored and the normal template bind remains. A successful non-empty patch also sets `templateId` null.
- **Patch a running task:** `POST /api/agent/v1/tasks/:id/workflow/patch` or MCP `patch_task_workflow` with `ops`, a 1–4000 character `reason`, and `expectedStageId` / `expectedRunId` (`null` when there is none). A stale id returns 409 and writes nothing. The same patch rules as template migration apply. Success detaches the task from template sync and does not message, interrupt, or retarget a running session.
- **Stage token limits:** the tool is hidden unless the current stage allows it. The token cannot change the current stage, task policy, a later human-only stage's type or existence, turn a later stage's auto-advance from off to on, or grant this permission to a later stage. A successful call records the full reason on the task.
- **Token results:** an invalid, revoked, or no-longer-current stage token returns 401 `agent_auth` and writes nothing. A token that is still current, but whose run is no longer open, returns 409 `not_active` and writes nothing. A current open token with a stale `expectedStageId` or `expectedRunId` returns 409 `not_current`. Turning the permission off hides the tool and returns 403. Issuing `scope=task_worker` returns 400 `bad_scope`; migrated client tokens are admin, and a revoked token stays revoked.
- **Later rate limits:** the patch does not switch, message, or retarget the running session, and it does not change the site model-switch settings. A later quota or rate-limit error uses those settings for a custom start, a detached task, and an ordinary task alike: mapping and the remaining stage candidates follow `mapping_first` or `stage_first`, then the global fallback. A mapping or fallback outside the stage list does not advance the candidate cursor. With no mapping and no fallback, only later candidates are used. Nothing switches when the setting is off, no target is available, or the run only times out. The next stage still starts from the patched first candidate, mode, and thinking option.
- **Where it shows:** task detail lists each Agent stage's configured model candidates, including stages that have not started. A task with stages and no template shows **Custom workflow** and no template migration action. Only Agent stages can enable the permission; human-only and delay stages reject `true`. Template share v1 writes the field and still accepts older files that omit it.
