import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { SHARE_HEADER } from "@shared/share-link.js";
import { hashSecret } from "../server/crypto.js";
import { DeskStore } from "../server/db.js";
import { ingestExternalEvent } from "../server/domain/events.js";
import { openDesk, type OpenedDesk } from "../server/open.js";
import type { ScheduleRecordRaw, ScheduleRunRaw } from "../server/paseo/schedule-session.js";
import { authed, boot, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];
const USER = "User";

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("fixed human identity", () => {
  it("returns User for login and me in both languages, with or without a passphrase, and removes profile", async () => {
    const protectedDesk = await boot();
    opened.push(protectedDesk);
    for (const language of ["zh-CN", "en"] as const) {
      const response = await protectedDesk.app.request("http://localhost/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost", "x-folio-language": language },
        body: JSON.stringify({ passphrase: protectedDesk.passphrase }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ humanName: USER });
      const cookie = response.headers.get("set-cookie")?.split(";")[0];
      const me = await protectedDesk.app.request("http://localhost/api/auth/me", {
        headers: { cookie: cookie ?? "", "x-folio-language": language },
      });
      expect(me.status).toBe(200);
      expect(await me.json()).toMatchObject({ humanName: USER });
    }
    expect(protectedDesk.store.getSetting("human_name")).toBeNull();
    const auth = await login(protectedDesk.app, protectedDesk.passphrase);
    for (const method of ["GET", "PATCH"] as const) {
      const profile = await protectedDesk.app.request("http://localhost/api/profile", authed(auth, {
        method,
        ...(method === "PATCH" ? { body: JSON.stringify({ name: "旧个人名" }) } : {}),
      }));
      expect(profile.status).toBe(404);
    }
    expect(protectedDesk.store.getSetting("human_name")).toBeNull();
    expect(protectedDesk.store.getSetting("owner_hash")).toBeTruthy();

    const root = await mkdtemp(path.join(tmpdir(), "folio-open-"));
    const open = openDesk({ DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk") });
    opened.push({ root, close: open.close });
    const anonymous = await open.app.request("http://localhost/api/auth/me", { headers: { "x-folio-language": "en" } });
    expect(anonymous.status).toBe(200);
    expect(await anonymous.json()).toMatchObject({ humanName: USER, authRequired: false });
    expect(open.store.getSetting("human_name")).toBeNull();
  });

  it("signs every new human action as User and leaves token, stage, and external names alone", async () => {
    const session = new FakeSession();
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const project = await json<{ project: { id: string } }>(desk, auth, "POST", "/api/projects", { name: "身份" });
    const created = await json<{ task: { id: string; ownerName: string; reviewerName: string } }>(desk, auth, "POST", "/api/tasks", {
      projectId: project.project.id, title: "省略归属",
    });
    expect(created.task).toMatchObject({ ownerName: USER, reviewerName: USER });
    const named = await json<{ task: { id: string; ownerName: string; reviewerName: string } }>(desk, auth, "POST", "/api/tasks", {
      projectId: project.project.id, title: "显式归属", ownerName: "历史负责人", reviewerName: "历史验收人",
    });
    expect(named.task).toMatchObject({ ownerName: "历史负责人", reviewerName: "历史验收人" });

    const comment = await json<{ comment: { actorName: string; actorType: string } }>(desk, auth, "POST", `/api/tasks/${created.task.id}/comments`, { body: "请看" });
    expect(comment.comment).toMatchObject({ actorType: "human", actorName: USER });

    const checklistTask = await json<{ task: { id: string } }>(desk, auth, "POST", "/api/tasks", {
      projectId: project.project.id, title: "清单", acceptanceCriteria: "- 核对署名",
    });
    const detail = await json<{ acceptanceChecklist: Array<{ itemKey: string }>; acceptanceChecklistRevision: number }>(
      desk, auth, "GET", `/api/tasks/${checklistTask.task.id}`,
    );
    const itemKey = detail.acceptanceChecklist[0]?.itemKey;
    expect(itemKey).toBeTruthy();
    const checked = await json<{ acceptanceChecklist: Array<{ checkedBy: string | null }> }>(
      desk, auth, "PUT", `/api/tasks/${checklistTask.task.id}/acceptance-checks/${itemKey}`,
      { checked: true, expectedRevision: detail.acceptanceChecklistRevision },
    );
    expect(checked.acceptanceChecklist[0]?.checkedBy).toBe(USER);

    expect((await send(desk, auth, "PATCH", `/api/tasks/${created.task.id}`, { status: "awaiting_review" })).status).toBe(200);
    expect((await send(desk, auth, "POST", `/api/tasks/${created.task.id}/accept`, {})).status).toBe(200);
    expect(desk.store.listActivity(created.task.id).find((row) => row.kind === "accepted")).toMatchObject({
      actor_type: "human", actor_name: USER, body: `${USER} 验收通过。`,
    });

    const flow = await json<{ template: { id: string } }>(desk, auth, "POST", "/api/templates", {
      name: "人工", stages: [{ name: "人工验收", kind: "human_only", position: 0 }, { name: "收尾", kind: "human_only", position: 1 }],
    });
    const flowed = await json<{ task: { id: string } }>(desk, auth, "POST", "/api/tasks", {
      projectId: project.project.id, title: "有流程", templateId: flow.template.id,
    });
    expect((await send(desk, auth, "POST", `/api/tasks/${flowed.task.id}/start`, {})).status).toBe(200);
    const running = desk.store.getTask(flowed.task.id)!;
    const stageId = running.current_stage_id!;
    expect((await send(desk, auth, "POST", `/api/tasks/${flowed.task.id}/stages/${stageId}/reject`, {
      reason: "请重做", expectedRunId: running.current_run_id, targetStageId: stageId,
    })).status).toBe(200);
    const rejectedRunId = desk.store.getTask(flowed.task.id)?.current_run_id;
    const rejection = JSON.parse(desk.store.getStageRun(rejectedRunId ?? "")?.rejection_json ?? "null") as { actorType: string; actorName: string; reason: string };
    expect(rejection).toMatchObject({ actorType: "human", actorName: USER, reason: "请重做" });

    const approved = await json<{ task: { id: string } }>(desk, auth, "POST", "/api/tasks", {
      projectId: project.project.id, title: "待通过", templateId: flow.template.id,
    });
    expect((await send(desk, auth, "POST", `/api/tasks/${approved.task.id}/start`, {})).status).toBe(200);
    const active = desk.store.getTask(approved.task.id)!;
    expect((await send(desk, auth, "POST", `/api/tasks/${approved.task.id}/stages/${active.current_stage_id}/approve`, {
      summary: "通过", expectedRunId: active.current_run_id,
    })).status).toBe(200);
    expect(desk.store.listStageRuns(approved.task.id).find((run) => run.status === "delivered")?.delivered_by).toBe(USER);

    const closing = await json<{ task: { id: string } }>(desk, auth, "POST", "/api/tasks", { projectId: project.project.id, title: "关闭" });
    const upload = await uploadFile(desk, auth, closing.task.id);
    expect(upload.status).toBe(201);
    expect((await upload.json()).attachment.uploadedByName).toBe(USER);
    expect((await send(desk, auth, "POST", `/api/tasks/${closing.task.id}/close`, { reason: "不做了", expectedRunId: null })).status).toBe(200);
    expect(desk.store.getTask(closing.task.id)?.closed_by).toBe(USER);
    const artifact = await json<{ artifact: { createdBy: string } }>(desk, auth, "POST", `/api/tasks/${named.task.id}/artifacts`, {
      label: "说明", href: "https://example.test/note",
    });
    expect(artifact.artifact.createdBy).toBe(USER);
    expect(desk.store.listActivity(named.task.id).find((row) => row.kind === "artifact")).toMatchObject({
      actor_type: "human", actor_name: USER, body: "加上产物：说明",
    });

    const peer = await json<{ task: { id: string } }>(desk, auth, "POST", "/api/tasks", { projectId: project.project.id, title: "关联对象" });
    const link = await json<{ link: { createdBy: string } }>(desk, auth, "POST", `/api/tasks/${named.task.id}/links`, {
      targetTaskId: peer.task.id, relation: "relates_to",
    });
    expect(link.link.createdBy).toBe(USER);

    const share = await json<{ token: string; share: { id: string } }>(desk, auth, "POST", `/api/tasks/${created.task.id}/shares`, {
      preset: "1h", includeComments: true,
    });
    const shared = await desk.app.request("http://localhost/api/share", { headers: { [SHARE_HEADER]: share.token } });
    expect(shared.status).toBe(200);
    expect(await shared.json()).toMatchObject({ comments: [expect.objectContaining({ actorType: "human", actorName: USER })] });
    expect((await send(desk, auth, "POST", `/api/tasks/${created.task.id}/shares/${share.share.id}/revoke`, {})).status).toBe(200);
    const shareRows = desk.store.listActivity(created.task.id).filter((row) => row.kind === "share_created" || row.kind === "share_revoked");
    expect(shareRows.map((row) => row.actor_name)).toEqual([USER, USER]);

    const removed = await json<{ template: { id: string } }>(desk, auth, "POST", "/api/templates", { name: "将删除", stages: [{ name: "一段", kind: "human_only", position: 0 }] });
    expect((await send(desk, auth, "DELETE", `/api/templates/${removed.template.id}`)).status).toBe(200);
    expect(desk.store.db.prepare("SELECT actor_type, actor_name FROM admin_audit_logs").get()).toEqual({ actor_type: "human", actor_name: USER });

    const ingested = await ingestExternalEvent(desk.store, desk.engine, {
      sourceId: null, sourceType: "github", externalKey: "example/repo#1", deliveryId: "del-1", eventType: "issue.opened",
      title: "外部单", body: "正文", externalUrl: "https://example.test/1", author: "octocat", labels: [], priority: null,
      projectId: project.project.id, templateId: null, autoStart: false, payload: {},
    });
    expect(ingested.status).toBe("processed");
    const external = desk.store.getTask(ingested.task?.id ?? "");
    expect(external).toMatchObject({ owner_name: USER, reviewer_name: USER });
    expect(desk.store.listArtifacts(external!.id)[0]?.created_by).toBe("Folio");
    expect(desk.store.listActivity(external!.id)[0]).toMatchObject({ actor_type: "system", actor_name: "Folio" });
    expect(desk.store.db.prepare("SELECT author FROM external_events WHERE task_id = ?").get(external!.id)).toEqual({ author: "octocat" });

    const connectionId = await connect(desk, auth);
    session.schedules.push(scheduleWith(succeededRun()));
    const preview = await json<{ previewToken: string }>(desk, auth, "GET", `/api/connections/${connectionId}/schedules/sch_morning/runs/run_ok/task-preview`);
    const imported = await json<{ task: { id: string; ownerName: string; reviewerName: string } }>(desk, auth, "POST", `/api/connections/${connectionId}/schedules/sch_morning/runs/run_ok/task`, {
      projectId: project.project.id, previewToken: preview.previewToken,
    });
    expect(imported.task).toMatchObject({ ownerName: USER, reviewerName: USER });
    expect(desk.store.listActivity(imported.task.id).find((row) => row.kind === "created")).toMatchObject({
      actor_type: "human", actor_name: USER, body: "从定时运行建立了待办。",
    });

    const issued = await json<{ secret: string }>(desk, auth, "POST", "/api/tokens", { name: "记录员" });
    const agentResponse = await desk.app.request("http://localhost/api/agent/v1/tasks", {
      method: "POST",
      headers: { authorization: `Bearer ${issued.secret}`, "content-type": "application/json" },
      body: JSON.stringify({ projectId: project.project.id, title: "令牌建单" }),
    });
    expect(agentResponse.status).toBe(201);
    const agentBody = await agentResponse.json() as { task: { id: string; ownerName: string; reviewerName: string } };
    expect(agentBody.task).toMatchObject({ ownerName: "记录员", reviewerName: "记录员" });
    expect(desk.store.listActivity(agentBody.task.id).find((row) => row.kind === "created")).toMatchObject({ actor_type: "agent", actor_name: "记录员" });
  });

  it("rewrites historical human signatures once, and does not touch other actors or task owners", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-migrate-"));
    const file = path.join(root, "desk", "desk.sqlite");
    const legacy = "旧个人名";
    const earlier = "更早旧名";
    const now = "2020-01-01T00:00:00.000Z";
    const store = new DeskStore(file);
    store.setSetting("human_name", legacy);
    store.setSetting("owner_hash", hashSecret("migrate-pass"));
    store.setSetting("attachments.storage", "{\"backend\":\"local\"}");
    store.setSetting("demo_seeded", "1");
    store.insertProject({ id: "prj", name: "旧项目", summary: "", created_at: now, updated_at: now });
    store.insertToken({
      id: "tok_recorder", name: "记录员", token_hash: "hash-recorder", token_prefix: "desk_record", scope: "admin",
      can_approve_human_stages: 1, created_at: now, revoked_at: null,
    });
    const task = (id: string, title: string, owner = "历史负责人", reviewer = "历史验收人") => {
      store.insertTask({
        id, project_id: "prj", title, description: "", status: "backlog", owner_type: "human", owner_name: owner, owner_agent_key: null,
        reviewer_name: reviewer, next_action: "", acceptance_criteria: "", created_at: now, updated_at: now,
      });
    };
    task("tsk_human", "人类痕迹");
    task("tsk_agent_close", "令牌关闭");
    task("tsk_plain_close", "无活动关闭");
    task("tsk_stage", "阶段交付");
    store.updateTask("tsk_human", { status: "closed", workflow_state: "closed", closed_at: now, closed_by: earlier, close_reason: `请${legacy}别改这句话`, updated_at: now });
    store.db.prepare("UPDATE tasks SET pending_stage_rejection_json = ? WHERE id = 'tsk_human'").run(JSON.stringify({ actorType: "human", actorName: earlier, reason: `正文仍写${legacy}`, at: now }));
    store.updateTask("tsk_agent_close", { status: "closed", workflow_state: "closed", closed_at: now, closed_by: "记录员", close_reason: "令牌关的", updated_at: now });
    store.updateTask("tsk_plain_close", { status: "closed", workflow_state: "closed", closed_at: now, closed_by: legacy, close_reason: "没有活动", updated_at: now });
    store.insertActivity({ id: "act_close_human", task_id: "tsk_human", actor_type: "human", actor_name: earlier, kind: "task_closed", body: "关掉", created_at: now });
    store.insertActivity({ id: "act_close_agent", task_id: "tsk_agent_close", actor_type: "agent", actor_name: "记录员", kind: "task_closed", body: "关掉", created_at: now });
    store.insertActivity({ id: "act_accept", task_id: "tsk_human", actor_type: "human", actor_name: earlier, kind: "accepted", body: `${earlier} 验收通过。`, created_at: now });
    store.insertActivity({ id: "act_agent_accept", task_id: "tsk_human", actor_type: "agent", actor_name: "记录员", kind: "accepted", body: "记录员 完成最后阶段，流程已完成。", created_at: now });
    store.insertActivity({ id: "act_block", task_id: "tsk_human", actor_type: "system", actor_name: "Folio", kind: "blocker_archived", body: `归档未解除阻塞（human/${earlier}）：旧阻塞`, created_at: now });
    store.insertActivity({ id: "act_folio", task_id: "tsk_human", actor_type: "system", actor_name: "Folio", kind: "event_ingested", body: "github", created_at: now });
    store.insertComment({ id: "cmt_human", task_id: "tsk_human", stage_run_id: null, actor_type: "human", actor_name: earlier, body: `请找${legacy}看看`, created_at: now });
    store.insertComment({ id: "cmt_agent", task_id: "tsk_human", stage_run_id: null, actor_type: "agent", actor_name: "记录员", body: "代理评论", created_at: now });
    store.insertComment({ id: "cmt_event", task_id: "tsk_human", stage_run_id: null, actor_type: "system", actor_name: "octocat", body: "外部评论", created_at: now });
    store.db.prepare("INSERT INTO task_stages(id, task_id, position, name, kind, created_at, updated_at) VALUES ('tstg_dev', 'tsk_stage', 0, '开发实现', 'agent', ?, ?)").run(now, now);
    store.db.prepare("INSERT INTO task_stages(id, task_id, position, name, kind, created_at, updated_at) VALUES ('tstg_review', 'tsk_stage', 1, '审查', 'agent', ?, ?)").run(now, now);
    store.db.prepare("INSERT INTO task_stages(id, task_id, position, name, kind, created_at, updated_at) VALUES ('tstg_timer', 'tsk_stage', 2, '等待', 'delay', ?, ?)").run(now, now);
    const run = (row: Record<string, unknown>) => store.insertStageRun({
      id: String(row.id), task_id: "tsk_stage", task_stage_id: String(row.stage), attempt: Number(row.attempt), kind: "agent", status: "delivered",
      connection_id: null, paseo_agent_id: null, paseo_agent_title: null, paseo_workspace_id: null, paseo_endpoint_generation: null,
      provider: null, candidate_index: 0, fallback_history_json: "[]", spawn_nonce: null, unreconciled_nonce: null, pending_switch_json: null,
      cwd: null, wake_at: null, delivery_summary: "交了", delivered_by: String(row.by), last_message: null, error: null,
      started_at: now, finished_at: String(row.at), updated_at: now, auto_reject_parked: 0, rejection_json: row.rejection ? String(row.rejection) : null,
    });
    run({ id: "run_human", stage: "tstg_dev", attempt: 2, by: earlier, at: "2020-01-02T00:00:00.000Z" });
    run({ id: "run_same", stage: "tstg_review", attempt: 1, by: legacy, at: "2020-01-03T00:00:00.000Z", rejection: JSON.stringify({ actorType: "agent", actorName: "记录员", reason: "代理打回" }) });
    run({ id: "run_label", stage: "tstg_dev", attempt: 1, by: "开发实现 #1", at: "2020-01-04T00:00:00.000Z" });
    run({ id: "run_folio", stage: "tstg_review", attempt: 2, by: "Folio", at: "2020-01-05T00:00:00.000Z" });
    run({ id: "run_timer", stage: "tstg_timer", attempt: 1, by: "定时器", at: "2020-01-06T00:00:00.000Z" });
    run({ id: "run_bad_json", stage: "tstg_timer", attempt: 2, by: "Folio", at: "2020-01-07T00:00:00.000Z", rejection: "{" });
    store.insertActivity({ id: "act_del_human", task_id: "tsk_stage", actor_type: "human", actor_name: earlier, kind: "stage_delivered", body: "开发实现 已交付。", created_at: "2020-01-02T00:00:00.000Z" });
    store.insertActivity({ id: "act_del_agent", task_id: "tsk_stage", actor_type: "agent", actor_name: legacy, kind: "stage_delivered", body: "审查 已交付。", created_at: "2020-01-03T00:00:00.000Z" });
    store.insertActivity({ id: "act_del_label", task_id: "tsk_stage", actor_type: "human", actor_name: "开发实现 #1", kind: "stage_delivered", body: "开发实现 已交付。", created_at: "2020-01-04T00:00:00.000Z" });
    store.insertArtifact({ id: "art_human", task_id: "tsk_human", label: "说明", href: "https://example.test/a", created_by: earlier, created_at: now });
    store.insertActivity({ id: "act_art", task_id: "tsk_human", actor_type: "human", actor_name: earlier, kind: "artifact", body: "加上产物：说明", created_at: now });
    store.insertArtifact({ id: "art_folio", task_id: "tsk_human", label: "外部链接", href: "https://example.test/b", created_by: "Folio", created_at: now });
    store.insertArtifact({ id: "art_orphan", task_id: "tsk_human", label: "孤立", href: "https://example.test/c", created_by: "孤立旧名", created_at: now });
    store.insertArtifact({ id: "art_legacy", task_id: "tsk_human", label: "旧设置", href: "https://example.test/d", created_by: legacy, created_at: now });
    store.insertRunToken({ id: "rtok", stage_run_id: "run_folio", task_id: "tsk_stage", token_hash: "hash-run", actor_name: "阶段运行者", created_at: now, revoked_at: null });
    store.insertArtifact({ id: "art_run", task_id: "tsk_stage", label: "运行产物", href: "https://example.test/e", created_by: "阶段运行者", created_at: now });
    store.insertAttachment({
      id: "att_human", task_id: "tsk_human", stage_run_id: null, filename: "a.txt", mime_type: "text/plain", size_bytes: 1, sha256: "abc",
      storage_backend: "local", storage_key: "legacy/a", uploaded_by_type: "human", uploaded_by_name: earlier, created_at: now,
    });
    store.insertAttachment({
      id: "att_agent", task_id: "tsk_human", stage_run_id: null, filename: "b.txt", mime_type: "text/plain", size_bytes: 1, sha256: "abd",
      storage_backend: "local", storage_key: "legacy/b", uploaded_by_type: "agent", uploaded_by_name: "记录员", created_at: now,
    });
    store.db.prepare("INSERT INTO task_evidences(id, task_id, task_stage_id, stage_run_id, kind, status, payload_json, actor_type, actor_name, created_at) VALUES ('ev_human', 'tsk_human', NULL, NULL, 'note', 'info', '{}', 'human', ?, ?)").run(earlier, now);
    store.db.prepare("INSERT INTO task_evidences(id, task_id, task_stage_id, stage_run_id, kind, status, payload_json, actor_type, actor_name, created_at) VALUES ('ev_agent', 'tsk_human', NULL, NULL, 'note', 'info', '{}', 'agent', '记录员', ?)").run(now);
    store.db.prepare("INSERT INTO task_acceptance_checks(task_id, item_key, checked_by, checked_at) VALUES ('tsk_human', 'item', ?, ?)").run(earlier, now);
    store.db.prepare("INSERT INTO task_links(id, source_task_id, target_task_id, relation, unlock_stage_id, created_by, created_at) VALUES ('lnk_legacy', 'tsk_human', 'tsk_stage', 'relates_to', NULL, ?, ?)").run(legacy, now);
    store.db.prepare("INSERT INTO task_links(id, source_task_id, target_task_id, relation, unlock_stage_id, created_by, created_at) VALUES ('lnk_earlier', 'tsk_human', 'tsk_agent_close', 'relates_to', NULL, ?, ?)").run(earlier, now);
    store.db.prepare("INSERT INTO task_links(id, source_task_id, target_task_id, relation, unlock_stage_id, created_by, created_at) VALUES ('lnk_folio', 'tsk_human', 'tsk_plain_close', 'relates_to', NULL, 'Folio', ?)").run(now);
    store.db.prepare("INSERT INTO admin_audit_logs(id, action, subject_id, subject_name, actor_type, actor_name, actor_token_id, entry, affected_json, created_at) VALUES ('aud_human', 'workflow_template.deleted', 'tpl', '旧', 'human', ?, NULL, 'human_rest', '{}', ?)").run(earlier, now);
    store.db.prepare("INSERT INTO admin_audit_logs(id, action, subject_id, subject_name, actor_type, actor_name, actor_token_id, entry, affected_json, created_at) VALUES ('aud_agent', 'workflow_template.deleted', 'tpl2', '旧', 'agent', '记录员', 'tok_recorder', 'admin_rest', '{}', ?)").run(now);
    store.insertExternalEvent({
      id: "evt", source_id: null, source_namespace: "src:none", source_type: "github", external_key: "example/repo#9", delivery_id: "old",
      event_type: "issue.opened", title: "旧外部", body: "", external_url: "", author: "octocat", labels_json: "[]", payload_json: "{}",
      task_id: "tsk_human", status: "processed", start_status: null, error: null, created_at: now,
    });
    store.close();
    const raw = new Database(file);
    raw.exec(`CREATE TABLE blockers (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL, body TEXT NOT NULL, source TEXT NOT NULL, actor_name TEXT NOT NULL, resolved_at TEXT, created_at TEXT NOT NULL
    )`);
    raw.prepare("INSERT INTO blockers(id, task_id, body, source, actor_name, resolved_at, created_at) VALUES ('blk_human', 'tsk_human', '还没解除', 'human', ?, NULL, ?)").run(earlier, now);
    raw.prepare("INSERT INTO blockers(id, task_id, body, source, actor_name, resolved_at, created_at) VALUES ('blk_paseo', 'tsk_human', '权限', 'paseo', 'Paseo', NULL, ?)").run(now);
    raw.close();

    const migrated = new DeskStore(file);
    expect(migrated.getSetting("human_name")).toBeNull();
    expect(migrated.getSetting("owner_hash")).toBeTruthy();
    expect(migrated.getSetting("attachments.storage")).toBe("{\"backend\":\"local\"}");
    expect(migrated.getSetting("demo_seeded")).toBe("1");
    expect(migrated.getTask("tsk_human")).toMatchObject({ owner_name: "历史负责人", reviewer_name: "历史验收人", closed_by: USER, close_reason: `请${legacy}别改这句话` });
    expect(migrated.getTask("tsk_agent_close")?.closed_by).toBe("记录员");
    expect(migrated.getTask("tsk_plain_close")?.closed_by).toBe(USER);
    expect(JSON.parse(migrated.getTask("tsk_human")?.pending_stage_rejection_json ?? "{}")).toMatchObject({ actorType: "human", actorName: USER, reason: `正文仍写${legacy}` });
    expect(migrated.getComment("cmt_human")).toMatchObject({ actor_name: USER, body: `请找${legacy}看看` });
    expect(migrated.getComment("cmt_agent")?.actor_name).toBe("记录员");
    expect(migrated.getComment("cmt_event")?.actor_name).toBe("octocat");
    const activity = Object.fromEntries(migrated.listActivity("tsk_human").map((row) => [row.id, row]));
    expect(activity.act_close_human?.actor_name).toBe(USER);
    expect(activity.act_accept).toMatchObject({ actor_name: USER, body: `${USER} 验收通过。` });
    expect(activity.act_agent_accept).toMatchObject({ actor_name: "记录员", body: "记录员 完成最后阶段，流程已完成。" });
    expect(activity.act_block).toMatchObject({ actor_name: "Folio", body: "归档未解除阻塞（human/User）：旧阻塞" });
    expect(activity.act_folio?.actor_name).toBe("Folio");
    expect(activity.act_art?.actor_name).toBe(USER);
    const archived = migrated.listActivity("tsk_human").filter((row) => row.kind === "blocker_archived").map((row) => row.body).sort();
    expect(archived).toEqual(["归档未解除阻塞（human/User）：旧阻塞", "归档未解除阻塞（human/User）：还没解除", "归档未解除阻塞（paseo/Paseo）：权限"].sort());
    expect(migrated.getStageRun("run_human")?.delivered_by).toBe(USER);
    expect(migrated.getStageRun("run_same")?.delivered_by).toBe(legacy);
    expect(migrated.getStageRun("run_label")?.delivered_by).toBe("开发实现 #1");
    expect(migrated.getStageRun("run_folio")?.delivered_by).toBe("Folio");
    expect(migrated.getStageRun("run_timer")?.delivered_by).toBe("定时器");
    expect(migrated.getStageRun("run_bad_json")?.rejection_json).toBe("{");
    expect(JSON.parse(migrated.getStageRun("run_same")?.rejection_json ?? "{}")).toMatchObject({ actorType: "agent", actorName: "记录员" });
    expect(migrated.listArtifacts("tsk_human").map((row) => [row.id, row.created_by]).sort()).toEqual([
      ["art_folio", "Folio"], ["art_human", USER], ["art_legacy", USER], ["art_orphan", "孤立旧名"],
    ]);
    expect(migrated.listArtifacts("tsk_stage").find((row) => row.id === "art_run")?.created_by).toBe("阶段运行者");
    expect(migrated.getAttachment("att_human")?.uploaded_by_name).toBe(USER);
    expect(migrated.getAttachment("att_agent")?.uploaded_by_name).toBe("记录员");
    expect(migrated.db.prepare("SELECT actor_name FROM task_evidences WHERE id = 'ev_human'").get()).toEqual({ actor_name: USER });
    expect(migrated.db.prepare("SELECT actor_name FROM task_evidences WHERE id = 'ev_agent'").get()).toEqual({ actor_name: "记录员" });
    expect(migrated.db.prepare("SELECT checked_by FROM task_acceptance_checks").get()).toEqual({ checked_by: USER });
    expect(migrated.db.prepare("SELECT created_by FROM task_links WHERE id = 'lnk_legacy'").get()).toEqual({ created_by: USER });
    expect(migrated.db.prepare("SELECT created_by FROM task_links WHERE id = 'lnk_earlier'").get()).toEqual({ created_by: earlier });
    expect(migrated.db.prepare("SELECT created_by FROM task_links WHERE id = 'lnk_folio'").get()).toEqual({ created_by: "Folio" });
    expect(migrated.db.prepare("SELECT actor_name FROM admin_audit_logs WHERE id = 'aud_human'").get()).toEqual({ actor_name: USER });
    expect(migrated.db.prepare("SELECT actor_name FROM admin_audit_logs WHERE id = 'aud_agent'").get()).toEqual({ actor_name: "记录员" });
    expect(migrated.db.prepare("SELECT author FROM external_events WHERE id = 'evt'").get()).toEqual({ author: "octocat" });
    expect(migrated.db.prepare("SELECT name FROM agent_tokens WHERE id = 'tok_recorder'").get()).toEqual({ name: "记录员" });
    expect(migrated.db.prepare("SELECT actor_name FROM run_tokens WHERE id = 'rtok'").get()).toEqual({ actor_name: "阶段运行者" });
    const snapshot = migrated.db.prepare("SELECT id, actor_type, actor_name, kind, body FROM activity ORDER BY id").all();
    migrated.close();

    const again = new DeskStore(file);
    expect(again.getSetting("human_name")).toBeNull();
    expect(again.db.prepare("SELECT id, actor_type, actor_name, kind, body FROM activity ORDER BY id").all()).toEqual(snapshot);
    expect(again.getTask("tsk_human")).toMatchObject({ owner_name: "历史负责人", closed_by: USER });
    expect(again.getStageRun("run_same")?.delivered_by).toBe(legacy);
    again.close();

    const collisionFile = path.join(root, "collision", "desk.sqlite");
    const collision = new DeskStore(collisionFile);
    collision.setSetting("human_name", legacy);
    collision.insertProject({ id: "prj", name: "冲突", summary: "", created_at: now, updated_at: now });
    collision.insertToken({
      id: "tok_same", name: legacy, token_hash: "hash-same", token_prefix: "desk_same", scope: "admin",
      can_approve_human_stages: 1, created_at: now, revoked_at: null,
    });
    for (const id of ["tsk_agent", "tsk_human_close", "tsk_silent", "tsk_peer"]) {
      collision.insertTask({
        id, project_id: "prj", title: id, description: "", status: "closed", owner_type: "human", owner_name: "保留负责人", owner_agent_key: null,
        reviewer_name: "保留验收人", next_action: "", acceptance_criteria: "", created_at: now, updated_at: now, workflow_state: "closed",
      });
    }
    collision.updateTask("tsk_agent", { closed_by: legacy, close_reason: "令牌", closed_at: now, updated_at: now });
    collision.updateTask("tsk_human_close", { closed_by: legacy, close_reason: "人", closed_at: now, updated_at: now });
    collision.updateTask("tsk_silent", { closed_by: legacy, close_reason: "无活动", closed_at: now, updated_at: now });
    collision.insertActivity({ id: "act_agent", task_id: "tsk_agent", actor_type: "agent", actor_name: legacy, kind: "task_closed", body: "关", created_at: now });
    collision.insertActivity({ id: "act_human", task_id: "tsk_human_close", actor_type: "human", actor_name: legacy, kind: "task_closed", body: "关", created_at: now });
    collision.db.prepare("INSERT INTO task_links(id, source_task_id, target_task_id, relation, unlock_stage_id, created_by, created_at) VALUES ('lnk_same', 'tsk_agent', 'tsk_peer', 'relates_to', NULL, ?, ?)").run(legacy, now);
    collision.close();
    const collided = new DeskStore(collisionFile);
    expect(collided.getTask("tsk_agent")?.closed_by).toBe(legacy);
    expect(collided.getTask("tsk_human_close")?.closed_by).toBe(USER);
    expect(collided.getTask("tsk_silent")?.closed_by).toBe(legacy);
    expect(collided.getTask("tsk_agent")?.owner_name).toBe("保留负责人");
    expect(collided.db.prepare("SELECT created_by FROM task_links WHERE id = 'lnk_same'").get()).toEqual({ created_by: legacy });
    expect(collided.db.prepare("SELECT name FROM agent_tokens").get()).toEqual({ name: legacy });
    expect(collided.getSetting("human_name")).toBeNull();
    collided.close();

    const desk = openDesk({ DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk") });
    opened.push({ root, close: desk.close });
    const auth = await login(desk.app, "migrate-pass");
    const shared = await json<{ token: string }>(desk, auth, "POST", "/api/tasks/tsk_human/shares", { preset: "1h", includeComments: true });
    const page = await desk.app.request("http://localhost/api/share", { headers: { [SHARE_HEADER]: shared.token } });
    expect(page.status).toBe(200);
    const view = await page.json() as { comments: Array<{ actorName: string; body: string }> };
    expect(view.comments.find((comment) => comment.body.startsWith("请找"))).toMatchObject({ actorName: USER, body: `请找${legacy}看看` });
    expect(view.comments.find((comment) => comment.body === "代理评论")?.actorName).toBe("记录员");
    expect(view.comments.find((comment) => comment.body === "外部评论")?.actorName).toBe("octocat");
  });

  it("seeds demo humans as User and keeps recorder and Folio samples", async () => {
    const desk = await boot({ demo: true });
    opened.push(desk);
    expect(desk.store.getSetting("human_name")).toBeNull();
    const tasks = desk.store.listTasks({});
    const byTitle = (title: string) => tasks.find((task) => task.title === title);
    expect(byTitle("核对空状态是否会假装有代理在线")).toMatchObject({ owner_name: "记录员", reviewer_name: USER });
    expect(byTitle("权限请求留在 Paseo 里处理")).toMatchObject({ owner_name: USER, reviewer_name: USER });
    expect(byTitle("给受信任的客户端签发管理令牌")).toMatchObject({ owner_name: "记录员", reviewer_name: USER });
    expect(byTitle("整理一条 X 时间线周报的格式")).toMatchObject({ owner_name: USER, reviewer_name: USER });
    expect(byTitle("抖音选题表只作为示例")).toMatchObject({ owner_name: USER, reviewer_name: USER });
    const flow = byTitle("把标准研发流程挂到任务详情上");
    expect(flow).toMatchObject({ owner_name: USER, reviewer_name: USER });
    expect(desk.store.listComments(flow!.id).find((row) => row.actor_type === "human")?.actor_name).toBe(USER);
    expect(desk.store.listArtifacts(byTitle("核对空状态是否会假装有代理在线")!.id)[0]?.created_by).toBe("记录员");
    expect(desk.store.listActivity(byTitle("核对空状态是否会假装有代理在线")!.id)[0]).toMatchObject({ actor_type: "agent", actor_name: "记录员" });
    expect(desk.store.listActivity(byTitle("权限请求留在 Paseo 里处理")!.id)[0]).toMatchObject({ actor_type: "system", actor_name: "Folio" });
    expect(desk.store.listStageRuns(flow!.id).find((run) => run.delivered_by)?.delivered_by).toBe("Folio");
    expect(desk.store.db.prepare("SELECT DISTINCT created_by AS name FROM task_links").all()).toEqual([{ name: USER }]);
    expect(desk.store.db.prepare("SELECT author FROM external_events").get()).toEqual({ author: "负责人" });
  });

  it("attributes same-name deliveries and artifacts by their own evidence, then stays put", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-same-name-"));
    const file = path.join(root, "desk", "desk.sqlite");
    const name = "旧个人名";
    const store = new DeskStore(file);
    store.setSetting("human_name", name);
    store.setSetting("owner_hash", hashSecret("migrate-pass"));
    store.insertProject({ id: "prj", name: "同名", summary: "", created_at: "2020-01-01T00:00:00.000Z", updated_at: "2020-01-01T00:00:00.000Z" });
    store.insertToken({
      id: "tok_same", name, token_hash: "hash-same", token_prefix: "desk_same", scope: "admin",
      can_approve_human_stages: 1, created_at: "2020-01-01T00:00:00.000Z", revoked_at: null,
    });
    store.insertTask({
      id: "tsk", project_id: "prj", title: "同名归属", description: "", status: "in_progress", owner_type: "human",
      owner_name: "历史负责人", owner_agent_key: null, reviewer_name: "历史验收人", next_action: "", acceptance_criteria: "",
      created_at: "2020-01-01T00:00:00.000Z", updated_at: "2020-01-01T00:00:00.000Z",
    });
    for (const [id, position, stageName, kind] of [
      ["tstg_design", 0, "设计", "human_only"],
      ["tstg_review", 1, "审查", "agent"],
      ["tstg_build", 2, "实现", "agent"],
    ] as const) {
      store.db.prepare("INSERT INTO task_stages(id, task_id, position, name, kind, created_at, updated_at) VALUES (?, 'tsk', ?, ?, ?, '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z')").run(id, position, stageName, kind);
    }
    const deliver = (id: string, stage: string, attempt: number, finished: string) => store.insertStageRun({
      id, task_id: "tsk", task_stage_id: stage, attempt, kind: "agent", status: "delivered",
      connection_id: null, paseo_agent_id: null, paseo_agent_title: null, paseo_workspace_id: null, paseo_endpoint_generation: null,
      provider: null, candidate_index: 0, fallback_history_json: "[]", spawn_nonce: null, unreconciled_nonce: null, pending_switch_json: null,
      cwd: null, wake_at: null, delivery_summary: "交了", delivered_by: name, last_message: null, error: null,
      started_at: finished, finished_at: finished, updated_at: finished, auto_reject_parked: 0,
    });
    deliver("run_design", "tstg_design", 1, "2020-03-01T00:00:00.000Z");
    deliver("run_review", "tstg_review", 1, "2020-03-02T00:00:00.000Z");
    deliver("run_build_human", "tstg_build", 1, "2020-03-03T00:00:00.000Z");
    deliver("run_build_agent", "tstg_build", 2, "2020-03-04T00:00:00.000Z");
    const act = (id: string, type: "human" | "agent", at: string, body: string) => store.insertActivity({
      id, task_id: "tsk", actor_type: type, actor_name: name, kind: type === "human" && body.startsWith("加上") ? "artifact" : body.startsWith("提交") ? "artifact" : "stage_delivered", body, created_at: at,
    });
    act("act_design", "human", "2020-03-01T00:00:00.001Z", "设计 已交付。");
    act("act_review", "agent", "2020-03-02T00:00:00.001Z", "审查 已交付。");
    act("act_build_human", "human", "2020-03-03T00:00:00.001Z", "实现 已交付。");
    act("act_build_agent", "agent", "2020-03-04T00:00:00.001Z", "实现 已交付。");
    store.insertArtifact({ id: "art_human", task_id: "tsk", label: "说明", href: "https://example.test/h", created_by: name, created_at: "2020-04-01T00:00:00.000Z" });
    store.insertArtifact({ id: "art_admin", task_id: "tsk", label: "说明", href: "https://example.test/a", created_by: name, created_at: "2020-04-02T00:00:00.000Z" });
    store.insertArtifact({ id: "art_mcp", task_id: "tsk", label: "无活动", href: "https://example.test/m", created_by: name, created_at: "2020-04-03T00:00:00.000Z" });
    act("act_art_human", "human", "2020-04-01T00:00:00.001Z", "加上产物：说明");
    act("act_art_admin", "agent", "2020-04-02T00:00:00.001Z", "提交产物：说明");
    store.close();

    const expectAttributed = (deskStore: DeskStore) => {
      expect(deskStore.getStageRun("run_design")?.delivered_by).toBe(USER);
      expect(deskStore.getStageRun("run_review")?.delivered_by).toBe(name);
      expect(deskStore.getStageRun("run_build_human")?.delivered_by).toBe(USER);
      expect(deskStore.getStageRun("run_build_agent")?.delivered_by).toBe(name);
      expect(deskStore.listArtifacts("tsk").map((row) => [row.id, row.created_by]).sort()).toEqual([
        ["art_admin", name], ["art_human", USER], ["art_mcp", name],
      ]);
    };
    const migrated = new DeskStore(file);
    expectAttributed(migrated);
    migrated.close();
    const again = new DeskStore(file);
    expectAttributed(again);
    again.close();

    const desk = openDesk({ DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk") });
    opened.push({ root, close: desk.close });
    const auth = await login(desk.app, "migrate-pass");
    const detail = await json<{
      artifacts: Array<{ id: string; createdBy: string }>;
      runs: Array<{ id: string; deliveredBy: string | null }>;
    }>(desk, auth, "GET", "/api/tasks/tsk");
    expect(detail.artifacts.map((row) => [row.id, row.createdBy]).sort()).toEqual([
      ["art_admin", name], ["art_human", USER], ["art_mcp", name],
    ]);
    expect(Object.fromEntries(detail.runs.map((row) => [row.id, row.deliveredBy]))).toMatchObject({
      run_design: USER, run_review: name, run_build_human: USER, run_build_agent: name,
    });
  });

  it("uses the legacy name for an artifact whose own label has no activity", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-artifact-fallback-"));
    const file = path.join(root, "desk.sqlite");
    const name = "旧个人名";
    const store = new DeskStore(file);
    store.setSetting("human_name", name);
    store.insertProject({ id: "prj", name: "兜底", summary: "", created_at: "2020-01-01T00:00:00.000Z", updated_at: "2020-01-01T00:00:00.000Z" });
    store.insertTask({
      id: "tsk", project_id: "prj", title: "两件产物", description: "", status: "backlog", owner_type: "human",
      owner_name: "历史负责人", owner_agent_key: null, reviewer_name: "历史验收人", next_action: "", acceptance_criteria: "",
      created_at: "2020-01-01T00:00:00.000Z", updated_at: "2020-01-01T00:00:00.000Z",
    });
    store.insertArtifact({ id: "art_known", task_id: "tsk", label: "甲", href: "https://example.test/1", created_by: name, created_at: "2020-05-01T00:00:00.000Z" });
    store.insertArtifact({ id: "art_silent", task_id: "tsk", label: "乙", href: "https://example.test/2", created_by: name, created_at: "2020-05-02T00:00:00.000Z" });
    store.insertActivity({ id: "act_known", task_id: "tsk", actor_type: "human", actor_name: name, kind: "artifact", body: "加上产物：甲", created_at: "2020-05-01T00:00:00.001Z" });
    store.close();
    for (const _ of [1, 2]) {
      const migrated = new DeskStore(file);
      expect(migrated.listArtifacts("tsk").map((row) => [row.id, row.created_by]).sort()).toEqual([
        ["art_known", USER], ["art_silent", USER],
      ]);
      migrated.close();
    }
  });

  it("does not give one human artifact activity to a same-label MCP row", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-mcp-label-"));
    const file = path.join(root, "desk", "desk.sqlite");
    const name = "旧个人名";
    const store = new DeskStore(file);
    store.setSetting("human_name", name);
    store.setSetting("owner_hash", hashSecret("migrate-pass"));
    store.insertProject({ id: "prj", name: "同标签", summary: "", created_at: "2020-01-01T00:00:00.000Z", updated_at: "2020-01-01T00:00:00.000Z" });
    store.insertToken({
      id: "tok_same", name, token_hash: "hash-mcp", token_prefix: "desk_mcp", scope: "admin",
      can_approve_human_stages: 1, created_at: "2020-01-01T00:00:00.000Z", revoked_at: null,
    });
    store.insertTask({
      id: "tsk", project_id: "prj", title: "同标签 MCP", description: "", status: "backlog", owner_type: "human",
      owner_name: "历史负责人", owner_agent_key: null, reviewer_name: "历史验收人", next_action: "", acceptance_criteria: "",
      created_at: "2020-01-01T00:00:00.000Z", updated_at: "2020-01-01T00:00:00.000Z",
    });
    store.insertArtifact({ id: "art_mcp", task_id: "tsk", label: "说明", href: "https://example.test/mcp", created_by: name, created_at: "2020-06-01T00:00:00.000Z" });
    store.insertArtifact({ id: "art_human", task_id: "tsk", label: "说明", href: "https://example.test/human", created_by: name, created_at: "2020-06-01T00:00:02.000Z" });
    store.insertActivity({ id: "act_human", task_id: "tsk", actor_type: "human", actor_name: name, kind: "artifact", body: "加上产物：说明", created_at: "2020-06-01T00:00:02.001Z" });
    store.close();
    const expectSplit = (deskStore: DeskStore) => {
      expect(deskStore.listArtifacts("tsk").map((row) => [row.id, row.created_by]).sort()).toEqual([
        ["art_human", USER], ["art_mcp", name],
      ]);
    };
    const migrated = new DeskStore(file);
    expectSplit(migrated);
    migrated.close();
    const again = new DeskStore(file);
    expectSplit(again);
    again.close();
    const desk = openDesk({ DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk") });
    opened.push({ root, close: desk.close });
    const auth = await login(desk.app, "migrate-pass");
    const detail = await json<{ artifacts: Array<{ id: string; createdBy: string }> }>(desk, auth, "GET", "/api/tasks/tsk");
    expect(detail.artifacts.map((row) => [row.id, row.createdBy]).sort()).toEqual([
      ["art_human", USER], ["art_mcp", name],
    ]);
  });

  it("does not attach an earlier human activity to the next admin artifact", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-artifact-order-"));
    const file = path.join(root, "desk.sqlite");
    const name = "旧个人名";
    const store = new DeskStore(file);
    store.setSetting("human_name", name);
    store.setSetting("owner_hash", hashSecret("migrate-pass"));
    store.insertProject({ id: "prj", name: "时序", summary: "", created_at: "2020-01-01T00:00:00.000Z", updated_at: "2020-01-01T00:00:00.000Z" });
    store.insertToken({
      id: "tok_same", name, token_hash: "hash-order", token_prefix: "desk_order", scope: "admin",
      can_approve_human_stages: 1, created_at: "2020-01-01T00:00:00.000Z", revoked_at: null,
    });
    store.insertTask({
      id: "tsk", project_id: "prj", title: "紧邻事务", description: "", status: "backlog", owner_type: "human",
      owner_name: "历史负责人", owner_agent_key: null, reviewer_name: "历史验收人", next_action: "", acceptance_criteria: "",
      created_at: "2020-01-01T00:00:00.000Z", updated_at: "2020-01-01T00:00:00.000Z",
    });
    store.insertArtifact({ id: "art_human", task_id: "tsk", label: "说明", href: "https://example.test/h", created_by: name, created_at: "2020-07-01T00:00:00.000Z" });
    store.insertActivity({ id: "act_human", task_id: "tsk", actor_type: "human", actor_name: name, kind: "artifact", body: "加上产物：说明", created_at: "2020-07-01T00:00:00.001Z" });
    store.insertArtifact({ id: "art_admin", task_id: "tsk", label: "说明", href: "https://example.test/a", created_by: name, created_at: "2020-07-01T00:00:00.002Z" });
    store.insertActivity({ id: "act_admin", task_id: "tsk", actor_type: "agent", actor_name: name, kind: "artifact", body: "提交产物：说明", created_at: "2020-07-01T00:00:00.005Z" });
    store.close();
    const expectOrder = (deskStore: DeskStore) => {
      expect(deskStore.listArtifacts("tsk").map((row) => [row.id, row.created_by]).sort()).toEqual([
        ["art_admin", name], ["art_human", USER],
      ]);
    };
    const migrated = new DeskStore(file);
    expectOrder(migrated);
    migrated.close();
    const again = new DeskStore(file);
    expectOrder(again);
    again.close();
    const desk = openDesk({ DESK_DEMO: "0", DESK_DATA_DIR: root });
    opened.push({ root, close: desk.close });
    const auth = await login(desk.app, "migrate-pass");
    const detail = await json<{ artifacts: Array<{ id: string; createdBy: string }> }>(desk, auth, "GET", "/api/tasks/tsk");
    expect(detail.artifacts.map((row) => [row.id, row.createdBy]).sort()).toEqual([
      ["art_admin", name], ["art_human", USER],
    ]);
  });

  it("keeps same-millisecond same-label artifacts instead of guessing by id", async () => {
    const stamp = "2020-08-01T00:00:00.000Z";
    const name = "旧个人名";
    const writeOrders = [["mcp", "human"], ["human", "mcp"]] as const;
    const idOrders = [
      { human: "art_A_human", mcp: "art_Z_mcp" },
      { human: "art_Z_human", mcp: "art_A_mcp" },
    ];
    for (const writeOrder of writeOrders) {
      for (const ids of idOrders) {
        const root = await mkdtemp(path.join(tmpdir(), "folio-same-ms-"));
        const file = path.join(root, "desk", "desk.sqlite");
        const store = new DeskStore(file);
        store.setSetting("human_name", name);
        store.setSetting("owner_hash", hashSecret("migrate-pass"));
        store.insertProject({ id: "prj", name: "同毫秒", summary: "", created_at: stamp, updated_at: stamp });
        store.insertToken({
          id: "tok_same", name, token_hash: "hash-ms", token_prefix: "desk_ms", scope: "admin",
          can_approve_human_stages: 1, created_at: stamp, revoked_at: null,
        });
        store.insertTask({
          id: "tsk", project_id: "prj", title: "同毫秒", description: "", status: "backlog", owner_type: "human",
          owner_name: "历史负责人", owner_agent_key: null, reviewer_name: "历史验收人", next_action: "", acceptance_criteria: "",
          created_at: stamp, updated_at: stamp,
        });
        for (const who of writeOrder) {
          const id = who === "human" ? ids.human : ids.mcp;
          const href = who === "human" ? "https://example.test/human" : "https://example.test/mcp";
          store.insertArtifact({ id, task_id: "tsk", label: "说明", href, created_by: name, created_at: stamp });
        }
        store.insertActivity({ id: "act_human", task_id: "tsk", actor_type: "human", actor_name: name, kind: "artifact", body: "加上产物：说明", created_at: stamp });
        store.close();
        const expected = [[ids.human, name], [ids.mcp, name]].sort();
        const migrated = new DeskStore(file);
        expect(migrated.listArtifacts("tsk").map((row) => [row.id, row.created_by]).sort(), `${writeOrder.join(" then ")} ${ids.human}/${ids.mcp}`).toEqual(expected);
        migrated.close();
        const again = new DeskStore(file);
        expect(again.listArtifacts("tsk").map((row) => [row.id, row.created_by]).sort()).toEqual(expected);
        again.close();
        const desk = openDesk({ DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk") });
        try {
          const auth = await login(desk.app, "migrate-pass");
          const detail = await json<{ artifacts: Array<{ id: string; createdBy: string }> }>(desk, auth, "GET", "/api/tasks/tsk");
          expect(detail.artifacts.map((row) => [row.id, row.createdBy]).sort()).toEqual(expected);
        } finally {
          await desk.close();
          await cleanup(root);
        }
      }
    }
    const bareRoot = await mkdtemp(path.join(tmpdir(), "folio-same-ms-bare-"));
    const bareFile = path.join(bareRoot, "desk.sqlite");
    const bare = new DeskStore(bareFile);
    bare.setSetting("human_name", name);
    bare.insertProject({ id: "prj", name: "同毫秒", summary: "", created_at: stamp, updated_at: stamp });
    bare.insertTask({
      id: "tsk", project_id: "prj", title: "无令牌", description: "", status: "backlog", owner_type: "human",
      owner_name: "历史负责人", owner_agent_key: null, reviewer_name: "历史验收人", next_action: "", acceptance_criteria: "",
      created_at: stamp, updated_at: stamp,
    });
    bare.insertArtifact({ id: "art_A_human", task_id: "tsk", label: "说明", href: "https://example.test/human", created_by: name, created_at: stamp });
    bare.insertArtifact({ id: "art_Z_mcp", task_id: "tsk", label: "说明", href: "https://example.test/mcp", created_by: name, created_at: stamp });
    bare.insertActivity({ id: "act_human", task_id: "tsk", actor_type: "human", actor_name: name, kind: "artifact", body: "加上产物：说明", created_at: stamp });
    bare.close();
    const bareMigrated = new DeskStore(bareFile);
    expect(bareMigrated.listArtifacts("tsk").map((row) => [row.id, row.created_by]).sort()).toEqual([
      ["art_A_human", name], ["art_Z_mcp", name],
    ]);
    bareMigrated.close();
    await cleanup(bareRoot);
  });

  it("still rewrites one same-millisecond artifact when its human activity is the only row", async () => {
    const stamp = "2020-08-02T00:00:00.000Z";
    const name = "旧个人名";
    const root = await mkdtemp(path.join(tmpdir(), "folio-one-ms-"));
    const file = path.join(root, "desk.sqlite");
    const store = new DeskStore(file);
    store.setSetting("human_name", name);
    store.insertProject({ id: "prj", name: "唯一", summary: "", created_at: stamp, updated_at: stamp });
    store.insertTask({
      id: "tsk", project_id: "prj", title: "唯一产物", description: "", status: "backlog", owner_type: "human",
      owner_name: "历史负责人", owner_agent_key: null, reviewer_name: "历史验收人", next_action: "", acceptance_criteria: "",
      created_at: stamp, updated_at: stamp,
    });
    store.insertArtifact({ id: "art_only", task_id: "tsk", label: "说明", href: "https://example.test/only", created_by: name, created_at: stamp });
    store.insertActivity({ id: "act_only", task_id: "tsk", actor_type: "human", actor_name: name, kind: "artifact", body: "加上产物：说明", created_at: stamp });
    store.close();
    const migrated = new DeskStore(file);
    expect(migrated.listArtifacts("tsk")[0]?.created_by).toBe(USER);
    migrated.close();
    const again = new DeskStore(file);
    expect(again.listArtifacts("tsk")[0]?.created_by).toBe(USER);
    again.close();
    await cleanup(root);
  });
});

async function send(desk: OpenedDesk, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown): Promise<Response> {
  return desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

async function json<T>(desk: OpenedDesk, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown): Promise<T> {
  const response = await send(desk, auth, method, pathname, body);
  expect(response.status, `${method} ${pathname}`).toBeGreaterThanOrEqual(200);
  expect(response.status, `${method} ${pathname}`).toBeLessThan(300);
  return response.json() as Promise<T>;
}

async function uploadFile(desk: OpenedDesk, auth: { cookie: string; csrf: string }, taskId: string): Promise<Response> {
  const form = new FormData();
  form.set("file", new File([new Uint8Array([1, 2, 3])], "note.txt", { type: "text/plain" }));
  const headers = new Headers();
  headers.set("cookie", auth.cookie);
  headers.set("origin", "http://localhost");
  headers.set("x-desk-csrf", auth.csrf);
  return desk.app.request(`http://localhost/api/tasks/${taskId}/attachments`, { method: "POST", headers, body: form });
}

async function connect(desk: OpenedDesk, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await json<{ connection: { id: string } }>(desk, auth, "POST", "/api/connections", { name: "早报机", url: "ws://127.0.0.1:6767/ws" });
  expect((await send(desk, auth, "POST", `/api/connections/${created.connection.id}/watch`, {})).status).toBe(200);
  return created.connection.id;
}

function succeededRun(): ScheduleRunRaw {
  return {
    id: "run_ok", scheduledFor: "2026-12-01T01:00:00.000Z", startedAt: "2026-12-01T01:00:01.000Z", endedAt: "2026-12-01T01:00:09.000Z",
    status: "succeeded", agentId: "agt_import", workspaceId: "ws_import", output: "发现登录页文案过期，需要跟进。", error: null,
  };
}

function scheduleWith(run: ScheduleRunRaw): ScheduleRecordRaw {
  return {
    id: "sch_morning", name: "早报", prompt: "汇总今天的变更", cadence: { type: "cron", expression: "0 9 * * *", timezone: "Asia/Shanghai" },
    target: { type: "agent", agentId: "agt_target" }, status: "active", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
    nextRunAt: null, lastRunAt: run.startedAt, pausedAt: null, expiresAt: null, maxRuns: null, runs: [run],
  };
}
