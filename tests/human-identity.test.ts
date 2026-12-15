import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SHARE_HEADER } from "@shared/share-link.js";
import { FolioStore } from "../server/store/index.js";
import { ingestExternalEvent } from "../server/domain/events.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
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

describe("human display name", () => {
  it("returns User for login and me in both languages until a display name is saved", async () => {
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
    expect(protectedDesk.store.settings.getSetting("human_name")).toBeNull();
    const auth = await login(protectedDesk.app, protectedDesk.passphrase);
    const profile = await protectedDesk.app.request("http://localhost/api/profile", authed(auth));
    expect(profile.status).toBe(200);
    expect(await profile.json()).toEqual({ humanName: USER });
    expect(protectedDesk.store.settings.getSetting("human_name")).toBeNull();
    expect(protectedDesk.store.settings.getSetting("owner_hash")).toBeTruthy();

    const root = await mkdtemp(path.join(tmpdir(), "folio-open-"));
    const open = openFolio({ DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk") });
    opened.push({ root, close: open.close });
    const anonymous = await open.app.request("http://localhost/api/auth/me", { headers: { "x-folio-language": "en" } });
    expect(anonymous.status).toBe(200);
    expect(await anonymous.json()).toMatchObject({ humanName: USER, authRequired: false });
    expect(open.store.settings.getSetting("human_name")).toBeNull();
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
    expect(desk.store.collaboration.listActivity(created.task.id).find((row) => row.kind === "accepted")).toMatchObject({
      actor_type: "human", actor_name: USER, body: `${USER} 验收通过。`,
    });

    const flow = await json<{ template: { id: string } }>(desk, auth, "POST", "/api/templates", {
      name: "人工", stages: [{ name: "人工验收", kind: "human_only", position: 0 }, { name: "收尾", kind: "human_only", position: 1 }],
    });
    const flowed = await json<{ task: { id: string } }>(desk, auth, "POST", "/api/tasks", {
      projectId: project.project.id, title: "有流程", templateId: flow.template.id,
    });
    expect((await send(desk, auth, "POST", `/api/tasks/${flowed.task.id}/start`, {})).status).toBe(200);
    const running = desk.store.tasks.getTask(flowed.task.id)!;
    const stageId = running.current_stage_id!;
    expect((await send(desk, auth, "POST", `/api/tasks/${flowed.task.id}/stages/${stageId}/reject`, {
      reason: "请重做", expectedRunId: running.current_run_id, targetStageId: stageId,
    })).status).toBe(200);
    const rejectedRunId = desk.store.tasks.getTask(flowed.task.id)?.current_run_id;
    const rejection = JSON.parse(desk.store.runs.getStageRun(rejectedRunId ?? "")?.rejection_json ?? "null") as { actorType: string; actorName: string; reason: string };
    expect(rejection).toMatchObject({ actorType: "human", actorName: USER, reason: "请重做" });

    const approved = await json<{ task: { id: string } }>(desk, auth, "POST", "/api/tasks", {
      projectId: project.project.id, title: "待通过", templateId: flow.template.id,
    });
    expect((await send(desk, auth, "POST", `/api/tasks/${approved.task.id}/start`, {})).status).toBe(200);
    const active = desk.store.tasks.getTask(approved.task.id)!;
    expect((await send(desk, auth, "POST", `/api/tasks/${approved.task.id}/stages/${active.current_stage_id}/approve`, {
      summary: "通过", expectedRunId: active.current_run_id,
    })).status).toBe(200);
    expect(desk.store.runs.listStageRuns(approved.task.id).find((run) => run.status === "delivered")?.delivered_by).toBe(USER);

    const closing = await json<{ task: { id: string } }>(desk, auth, "POST", "/api/tasks", { projectId: project.project.id, title: "关闭" });
    const upload = await uploadFile(desk, auth, closing.task.id);
    expect(upload.status).toBe(201);
    expect((await upload.json()).attachment.uploadedByName).toBe(USER);
    expect((await send(desk, auth, "POST", `/api/tasks/${closing.task.id}/close`, { reason: "不做了", expectedRunId: null })).status).toBe(200);
    expect(desk.store.tasks.getTask(closing.task.id)?.closed_by).toBe(USER);
    const artifact = await json<{ artifact: { createdBy: string } }>(desk, auth, "POST", `/api/tasks/${named.task.id}/artifacts`, {
      label: "说明", href: "https://example.test/note",
    });
    expect(artifact.artifact.createdBy).toBe(USER);
    expect(desk.store.collaboration.listActivity(named.task.id).find((row) => row.kind === "artifact")).toMatchObject({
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
    const shareRows = desk.store.collaboration.listActivity(created.task.id).filter((row) => row.kind === "share_created" || row.kind === "share_revoked");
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
    const external = desk.store.tasks.getTask(ingested.task?.id ?? "");
    expect(external).toMatchObject({ owner_name: USER, reviewer_name: USER });
    expect(desk.store.collaboration.listArtifacts(external!.id)[0]?.created_by).toBe("Folio");
    expect(desk.store.collaboration.listActivity(external!.id)[0]).toMatchObject({ actor_type: "system", actor_name: "Folio" });
    expect(desk.store.db.prepare("SELECT author FROM external_events WHERE task_id = ?").get(external!.id)).toEqual({ author: "octocat" });

    const connectionId = await connect(desk, auth);
    session.schedules.push(scheduleWith(succeededRun()));
    const preview = await json<{ previewToken: string }>(desk, auth, "GET", `/api/connections/${connectionId}/schedules/sch_morning/runs/run_ok/task-preview`);
    const imported = await json<{ task: { id: string; ownerName: string; reviewerName: string } }>(desk, auth, "POST", `/api/connections/${connectionId}/schedules/sch_morning/runs/run_ok/task`, {
      projectId: project.project.id, previewToken: preview.previewToken,
    });
    expect(imported.task).toMatchObject({ ownerName: USER, reviewerName: USER });
    expect(desk.store.collaboration.listActivity(imported.task.id).find((row) => row.kind === "created")).toMatchObject({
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
    expect(desk.store.collaboration.listActivity(agentBody.task.id).find((row) => row.kind === "created")).toMatchObject({ actor_type: "agent", actor_name: "记录员" });
  });

  it("rejects an invalid display name and does not let an agent token set it", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const cases = [
      { name: "   ", zh: "显示名不能为空。", en: "Display name cannot be empty." },
      { name: "\n\t", zh: "显示名不能为空。", en: "Display name cannot be empty." },
      { name: "", zh: "显示名不能为空。", en: "Display name cannot be empty." },
      { name: "名".repeat(41), zh: "显示名太长。", en: "Display name is too long." },
      { name: "阿\n婵", zh: "显示名不能包含换行或控制字符。", en: "Display name cannot contain line breaks or control characters." },
      { name: "阿\u0001婵", zh: "显示名不能包含换行或控制字符。", en: "Display name cannot contain line breaks or control characters." },
      { name: "阿婵\u007f", zh: "显示名不能包含换行或控制字符。", en: "Display name cannot contain line breaks or control characters." },
      { name: 12, zh: "显示名需要是文字。", en: "Display name must be text." },
    ];
    for (const item of cases) {
      for (const language of ["zh-CN", "en"] as const) {
        const response = await desk.app.request("http://localhost/api/profile", authed(auth, {
          method: "PATCH",
          headers: { "x-folio-language": language },
          body: JSON.stringify({ name: item.name }),
        }));
        expect(response.status, `${language} ${JSON.stringify(item.name)}`).toBe(400);
        const body = await response.json() as { error: { code: string; message: string; translations?: Record<"zh-CN" | "en", { message: string }> } };
        expect(body.error.code).toBe("bad_field");
        expect(body.error.message).toBe(language === "zh-CN" ? item.zh : item.en);
        expect(body.error.translations?.["zh-CN"]?.message).toBe(item.zh);
        expect(body.error.translations?.en?.message).toBe(item.en);
      }
    }
    expect(desk.store.settings.getSetting("human_name")).toBeNull();
    expect((await desk.app.request("http://localhost/api/profile")).status).toBe(401);
    expect((await desk.app.request("http://localhost/api/profile", {
      method: "PATCH",
      headers: { origin: "http://localhost", "content-type": "application/json" },
      body: JSON.stringify({ name: "匿名" }),
    })).status).toBe(401);
    expect((await desk.app.request("http://localhost/api/profile", {
      method: "PATCH",
      headers: { origin: "http://localhost", cookie: auth.cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "缺令牌" }),
    })).status).toBe(403);
    expect((await desk.app.request("http://localhost/api/profile", {
      method: "PATCH",
      headers: { origin: "http://evil.example", cookie: auth.cookie, "x-desk-csrf": auth.csrf, "content-type": "application/json" },
      body: JSON.stringify({ name: "外站" }),
    })).status).toBe(403);

    const issued = await json<{ secret: string }>(desk, auth, "POST", "/api/tokens", { name: "记录员" });
    const agent = await desk.app.request("http://localhost/api/profile", {
      method: "PATCH",
      headers: { authorization: `Bearer ${issued.secret}`, origin: "http://localhost", "content-type": "application/json" },
      body: JSON.stringify({ name: "代理改名" }),
    });
    expect(agent.status).toBe(401);
    const agentRoute = await desk.app.request("http://localhost/api/agent/v1/profile", {
      method: "PATCH",
      headers: { authorization: `Bearer ${issued.secret}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "代理改名" }),
    });
    expect(agentRoute.status).not.toBe(200);
    expect(desk.store.settings.getSetting("human_name")).toBeNull();

    expect(await json(desk, auth, "PATCH", "/api/profile", { name: "  阿 婵  " })).toEqual({ humanName: "阿 婵" });
    expect(desk.store.settings.getSetting("human_name")).toBe("阿 婵");
    const forty = "名".repeat(40);
    expect(await json(desk, auth, "PATCH", "/api/profile", { name: forty })).toEqual({ humanName: forty });
    expect((await send(desk, auth, "PATCH", "/api/profile", { name: `${forty}extra` })).status).toBe(400);
    expect(desk.store.settings.getSetting("human_name")).toBe(forty);
  });

  it("uses a saved display name only for later human actions and keeps it after reopen", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const project = await json<{ project: { id: string } }>(desk, auth, "POST", "/api/projects", { name: "显示名" });
    const earlier = await json<{ task: { id: string; ownerName: string; reviewerName: string } }>(desk, auth, "POST", "/api/tasks", {
      projectId: project.project.id, title: "改名前",
    });
    expect(earlier.task).toMatchObject({ ownerName: USER, reviewerName: USER });
    expect((await json<{ comment: { actorName: string } }>(desk, auth, "POST", `/api/tasks/${earlier.task.id}/comments`, { body: "旧评论" })).comment.actorName).toBe(USER);

    expect(await json(desk, auth, "PATCH", "/api/profile", { name: "阿婵" })).toEqual({ humanName: "阿婵" });
    const relog = await desk.app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost", "x-folio-language": "en" },
      body: JSON.stringify({ passphrase: desk.passphrase }),
    });
    expect(relog.status).toBe(200);
    expect(await relog.json()).toMatchObject({ humanName: "阿婵" });
    const me = await desk.app.request("http://localhost/api/auth/me", { headers: { cookie: auth.cookie, "x-folio-language": "zh-CN" } });
    expect(await me.json()).toMatchObject({ humanName: "阿婵" });

    expect((await json<{ comment: { actorName: string } }>(desk, auth, "POST", `/api/tasks/${earlier.task.id}/comments`, { body: "新评论" })).comment.actorName).toBe("阿婵");
    expect(desk.store.collaboration.listComments(earlier.task.id).map((row) => [row.body, row.actor_name])).toEqual([
      ["旧评论", USER],
      ["新评论", "阿婵"],
    ]);
    const later = await json<{ task: { id: string; ownerName: string; reviewerName: string } }>(desk, auth, "POST", "/api/tasks", {
      projectId: project.project.id, title: "改名后",
    });
    expect(later.task).toMatchObject({ ownerName: "阿婵", reviewerName: "阿婵" });
    expect(desk.store.tasks.getTask(earlier.task.id)).toMatchObject({ owner_name: USER, reviewer_name: USER });
    const named = await json<{ task: { ownerName: string; reviewerName: string } }>(desk, auth, "POST", "/api/tasks", {
      projectId: project.project.id, title: "显式归属", ownerName: "历史负责人", reviewerName: "历史验收人",
    });
    expect(named.task).toMatchObject({ ownerName: "历史负责人", reviewerName: "历史验收人" });

    const checklist = await json<{ task: { id: string } }>(desk, auth, "POST", "/api/tasks", {
      projectId: project.project.id, title: "清单", acceptanceCriteria: "- 核对署名",
    });
    const detail = await json<{ acceptanceChecklist: Array<{ itemKey: string }>; acceptanceChecklistRevision: number }>(
      desk, auth, "GET", `/api/tasks/${checklist.task.id}`,
    );
    const itemKey = detail.acceptanceChecklist[0]?.itemKey ?? "";
    const checked = await json<{ acceptanceChecklist: Array<{ checkedBy: string | null }> }>(
      desk, auth, "PUT", `/api/tasks/${checklist.task.id}/acceptance-checks/${itemKey}`,
      { checked: true, expectedRevision: detail.acceptanceChecklistRevision },
    );
    expect(checked.acceptanceChecklist[0]?.checkedBy).toBe("阿婵");
    expect((await send(desk, auth, "PATCH", `/api/tasks/${later.task.id}`, { status: "awaiting_review" })).status).toBe(200);
    expect((await send(desk, auth, "POST", `/api/tasks/${later.task.id}/accept`, {})).status).toBe(200);
    expect(desk.store.collaboration.listActivity(later.task.id).find((row) => row.kind === "accepted")).toMatchObject({
      actor_type: "human", actor_name: "阿婵", body: "阿婵 验收通过。",
    });

    const ingested = await ingestExternalEvent(desk.store, desk.engine, {
      sourceId: null, sourceType: "github", externalKey: "example/repo#2", deliveryId: "del-2", eventType: "issue.opened",
      title: "外部单", body: "正文", externalUrl: "https://example.test/2", author: "octocat", labels: [], priority: null,
      projectId: project.project.id, templateId: null, autoStart: false, payload: {},
    });
    expect(desk.store.tasks.getTask(ingested.task?.id ?? "")).toMatchObject({ owner_name: "阿婵", reviewer_name: "阿婵" });
    expect(desk.store.collaboration.listActivity(ingested.task?.id ?? "")[0]).toMatchObject({ actor_type: "system", actor_name: "Folio" });

    const issued = await json<{ secret: string }>(desk, auth, "POST", "/api/tokens", { name: "记录员" });
    const agentResponse = await desk.app.request("http://localhost/api/agent/v1/tasks", {
      method: "POST",
      headers: { authorization: `Bearer ${issued.secret}`, "content-type": "application/json" },
      body: JSON.stringify({ projectId: project.project.id, title: "令牌建单" }),
    });
    expect(agentResponse.status).toBe(201);
    expect((await agentResponse.json() as { task: { ownerName: string } }).task.ownerName).toBe("记录员");

    const file = path.join(desk.root, "desk", "desk.sqlite");
    const comments = desk.store.collaboration.listComments(earlier.task.id).map((row) => [row.body, row.actor_name]);
    opened.pop();
    try {
      await desk.close();
      const again = new FolioStore(file);
      try {
        expect(again.settings.getSetting("human_name")).toBe("阿婵");
        expect(again.collaboration.listComments(earlier.task.id).map((row) => [row.body, row.actor_name])).toEqual(comments);
        expect(again.tasks.getTask(earlier.task.id)).toMatchObject({ owner_name: USER, reviewer_name: USER });
        expect(again.db.prepare("SELECT checked_by FROM task_acceptance_checks").get()).toEqual({ checked_by: "阿婵" });
      } finally {
        again.close();
      }
    } finally {
      await cleanup(desk.root);
    }
  });

  it("keeps a stored display name and historical signatures when the database reopens", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-name-"));
    const file = path.join(root, "desk", "desk.sqlite");
    const now = "2020-01-01T00:00:00.000Z";
    const legacy = "旧个人名";
    const store = new FolioStore(file);
    store.settings.setSetting("human_name", legacy);
    store.tasks.insertProject({ id: "prj", name: "旧项目", summary: "", created_at: now, updated_at: now });
    store.tasks.insertTask({
      id: "tsk", project_id: "prj", title: "历史", description: "", status: "backlog", owner_type: "human",
      owner_name: "历史负责人", owner_agent_key: null, reviewer_name: "历史验收人", next_action: "", acceptance_criteria: "",
      created_at: now, updated_at: now,
    });
    store.collaboration.insertComment({ id: "cmt_human", task_id: "tsk", stage_run_id: null, actor_type: "human", actor_name: legacy, body: "旧评论", created_at: now });
    store.collaboration.insertComment({ id: "cmt_agent", task_id: "tsk", stage_run_id: null, actor_type: "agent", actor_name: "记录员", body: "代理评论", created_at: now });
    store.collaboration.insertActivity({ id: "act_human", task_id: "tsk", actor_type: "human", actor_name: legacy, kind: "accepted", body: `${legacy} 验收通过。`, created_at: now });
    store.db.prepare("INSERT INTO task_acceptance_checks(task_id, item_key, checked_by, checked_at) VALUES ('tsk', 'item', ?, ?)").run(legacy, now);
    store.close();
    for (let pass = 0; pass < 2; pass += 1) {
      const again = new FolioStore(file);
      expect(again.settings.getSetting("human_name"), `reopen ${pass + 1}`).toBe(legacy);
      expect(again.collaboration.listComments("tsk").map((row) => [row.actor_type, row.actor_name])).toEqual([
        ["human", legacy],
        ["agent", "记录员"],
      ]);
      expect(again.collaboration.listActivity("tsk").map((row) => [row.actor_type, row.actor_name, row.body])).toEqual([
        ["human", legacy, `${legacy} 验收通过。`],
      ]);
      expect(again.tasks.getTask("tsk")).toMatchObject({ owner_name: "历史负责人", reviewer_name: "历史验收人" });
      expect(again.db.prepare("SELECT checked_by FROM task_acceptance_checks").get()).toEqual({ checked_by: legacy });
      again.close();
    }
    await cleanup(root);
  });

  it("seeds demo humans as User and keeps recorder and Folio samples", async () => {
    const desk = await boot({ demo: true });
    opened.push(desk);
    expect(desk.store.settings.getSetting("human_name")).toBeNull();
    const tasks = desk.store.tasks.listTasks({});
    const byTitle = (title: string) => tasks.find((task) => task.title === title);
    expect(byTitle("核对空状态是否会假装有代理在线")).toMatchObject({ owner_name: "记录员", reviewer_name: USER });
    expect(byTitle("权限请求留在 Paseo 里处理")).toMatchObject({ owner_name: USER, reviewer_name: USER });
    expect(byTitle("给受信任的客户端签发管理令牌")).toMatchObject({ owner_name: "记录员", reviewer_name: USER });
    expect(byTitle("整理一条 X 时间线周报的格式")).toMatchObject({ owner_name: USER, reviewer_name: USER });
    expect(byTitle("抖音选题表只作为示例")).toMatchObject({ owner_name: USER, reviewer_name: USER });
    const flow = byTitle("把标准研发流程挂到任务详情上");
    expect(flow).toMatchObject({ owner_name: USER, reviewer_name: USER });
    expect(desk.store.collaboration.listComments(flow!.id).find((row) => row.actor_type === "human")?.actor_name).toBe(USER);
    expect(desk.store.collaboration.listArtifacts(byTitle("核对空状态是否会假装有代理在线")!.id)[0]?.created_by).toBe("记录员");
    expect(desk.store.collaboration.listActivity(byTitle("核对空状态是否会假装有代理在线")!.id)[0]).toMatchObject({ actor_type: "agent", actor_name: "记录员" });
    expect(desk.store.collaboration.listActivity(byTitle("权限请求留在 Paseo 里处理")!.id)[0]).toMatchObject({ actor_type: "system", actor_name: "Folio" });
    expect(desk.store.runs.listStageRuns(flow!.id).find((run) => run.delivered_by)?.delivered_by).toBe("Folio");
    expect(desk.store.db.prepare("SELECT DISTINCT created_by AS name FROM task_links").all()).toEqual([{ name: USER }]);
    expect(desk.store.db.prepare("SELECT author FROM external_events").get()).toEqual({ author: "负责人" });
  });

});

async function send(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown): Promise<Response> {
  return desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

async function json<T>(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown): Promise<T> {
  const response = await send(desk, auth, method, pathname, body);
  expect(response.status, `${method} ${pathname}`).toBeGreaterThanOrEqual(200);
  expect(response.status, `${method} ${pathname}`).toBeLessThan(300);
  return response.json() as Promise<T>;
}

async function uploadFile(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string): Promise<Response> {
  const form = new FormData();
  form.set("file", new File([new Uint8Array([1, 2, 3])], "note.txt", { type: "text/plain" }));
  const headers = new Headers();
  headers.set("cookie", auth.cookie);
  headers.set("origin", "http://localhost");
  headers.set("x-desk-csrf", auth.csrf);
  return desk.app.request(`http://localhost/api/tasks/${taskId}/attachments`, { method: "POST", headers, body: form });
}

async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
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
