import { createHmac } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { FolioStore } from "../server/store/index.js";
import { ingestExternalEvent } from "../server/domain/events.js";
import type { WorkflowEngine } from "../server/domain/workflow/engine.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { onFolioEvent } from "../server/events/bus.js";
import { readBoundedBody } from "../server/http-body.js";
import { HttpError } from "../server/errors.js";
import { fixturePassphrase, authed, catalogConnectionFor, cleanup, FakeSession, login, withStoredVersion } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("external events", () => {
  it("returns a webhook secret only when it is created or rotated", async () => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const created = await human(desk, auth, "POST", "/api/event-sources", {
      name: "公司 Jira",
      sourceType: "jira",
      webhookSecret: "jira-secret-once",
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { webhookSecret?: string; source: { id: string; hasWebhookSecret: boolean; sourceType: string } };
    expect(createdBody.webhookSecret).toBe("jira-secret-once");
    expect(createdBody.source.hasWebhookSecret).toBe(true);
    expect(createdBody.source.sourceType).toBe("jira");
    const listed = JSON.stringify(await (await human(desk, auth, "GET", "/api/event-sources")).json());
    expect(listed).not.toContain("jira-secret-once");
    expect(listed).toContain("hasWebhookSecret");
    const rows = desk.store.db.prepare("SELECT * FROM event_sources").all() as Array<Record<string, unknown>>;
    expect(JSON.stringify(rows)).not.toContain("jira-secret-once");
    expect(desk.secrets.getEventSecret(createdBody.source.id)).toBe("jira-secret-once");

    const tokenResponse = await human(desk, auth, "POST", "/api/tokens", {
      name: "同步器",
    });
    const token = ((await tokenResponse.json()) as { secret: string }).secret;
    const github = await agent(desk, token, "POST", "/api/agent/v1/event-sources", { name: "GitHub", sourceType: "github" });
    expect(github.status).toBe(201);
    const githubBody = (await github.json()) as { webhookSecret?: string; source: { id: string; hasWebhookSecret: boolean } };
    expect(githubBody.webhookSecret).toBeUndefined();
    expect(githubBody.source.hasWebhookSecret).toBe(true);
    const storedSecret = desk.secrets.getEventSecret(githubBody.source.id);
    expect(storedSecret).toMatch(/^whs_/);
    expect(JSON.stringify(githubBody)).not.toContain(storedSecret ?? "missing");
    const hidden = JSON.stringify(await (await agent(desk, token, "GET", "/api/agent/v1/event-sources")).json());
    expect(hidden).not.toContain(storedSecret ?? "missing");

    const chat = await human(desk, auth, "POST", "/api/event-sources", { name: "聊天整理", sourceType: "chat_digest", webhookSecret: null });
    expect(chat.status).toBe(201);
    const chatBody = (await chat.json()) as { webhookSecret?: string; source: { hasWebhookSecret: boolean } };
    expect(chatBody.webhookSecret).toBeUndefined();
    expect(chatBody.source.hasWebhookSecret).toBe(false);
  });

  it("verifies GitHub webhooks, starts a task once, and folds later comments into it", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "仓库", connectionId);
    const templateId = await makeTemplate(desk, auth);
    const secret = "github-hook-secret";
    const source = await human(desk, auth, "POST", "/api/event-sources", {
      name: "GitHub Repo",
      sourceType: "github",
      webhookSecret: secret,
      defaultProjectId: project,
      defaultTemplateId: templateId,
      autoStart: true,
    });
    const sourceId = ((await source.json()) as { source: { id: string } }).source.id;
    const naked = await human(desk, auth, "POST", "/api/event-sources", {
      name: "没密钥",
      sourceType: "github",
      webhookSecret: null,
      defaultProjectId: project,
    });
    const nakedId = ((await naked.json()) as { source: { id: string } }).source.id;

    const opened = githubIssue("opened", "11111111-1111-1111-1111-111111111111");
    const bad = await hook(desk, sourceId, opened.raw, {
      "x-github-event": "issues",
      "x-github-delivery": opened.delivery,
      "x-hub-signature-256": sign("wrong-secret", opened.raw),
    });
    expect(bad.status).toBe(401);
    expect(desk.store.tasks.listTasks({})).toHaveLength(0);

    const unsigned = await hook(desk, nakedId, opened.raw, {
      "x-github-event": "issues",
      "x-github-delivery": opened.delivery,
      "x-hub-signature-256": sign(secret, opened.raw),
    });
    expect(unsigned.status).toBe(401);

    const good = await hook(desk, sourceId, opened.raw, {
      "x-github-event": "issues",
      "x-github-delivery": opened.delivery,
      "x-hub-signature-256": sign(secret, opened.raw),
    });
    expect(good.status).toBe(200);
    const first = (await good.json()) as { status: string; task: { id: string; workflowState: string; title: string } | null };
    expect(first.status).toBe("processed");
    expect(first.task?.title).toBe("登录失败");
    expect(first.task?.workflowState).not.toBe("idle");
    expect(desk.store.tasks.listTasks({})).toHaveLength(1);

    const replay = await hook(desk, sourceId, opened.raw, {
      "x-github-event": "issues",
      "x-github-delivery": opened.delivery,
      "x-hub-signature-256": sign(secret, opened.raw),
    });
    expect(replay.status).toBe(200);
    const replayed = (await replay.json()) as { status: string; task: { id: string } | null };
    expect(replayed.status).toBe("deduplicated");
    expect(replayed.task?.id).toBe(first.task?.id);
    expect(desk.store.tasks.listTasks({})).toHaveLength(1);
    expect(desk.store.collaboration.listComments(first.task!.id)).toHaveLength(0);

    const comment = githubComment("22222222-2222-2222-2222-222222222222");
    const folded = await hook(desk, sourceId, comment.raw, {
      "x-github-event": "issue_comment",
      "x-github-delivery": comment.delivery,
      "x-hub-signature-256": sign(secret, comment.raw),
    });
    expect(folded.status).toBe(200);
    const foldedBody = (await folded.json()) as { status: string; task: { id: string } | null };
    expect(foldedBody.status).toBe("processed");
    expect(foldedBody.task?.id).toBe(first.task?.id);
    expect(desk.store.tasks.listTasks({})).toHaveLength(1);
    const comments = desk.store.collaboration.listComments(first.task!.id);
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("补一句口径");
    expect(comments[0]?.body).toContain("octocat");
  });

  it("routes Jira events by label and can ignore them", async () => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const general = await makeProject(desk, auth, "综合", null);
    const backend = await makeProject(desk, auth, "后端", null);
    const templateId = await makeTemplate(desk, auth);
    const secret = "jira-hook-secret";
    const source = await human(desk, auth, "POST", "/api/event-sources", {
      name: "Jira",
      sourceType: "jira",
      webhookSecret: secret,
      defaultProjectId: general,
      defaultTemplateId: templateId,
      autoStart: false,
      routingRules: [
        { match: { labelsAny: ["backend"] }, action: "create_or_update", projectId: backend, templateId, autoStart: false },
        { match: { labelsAny: ["noise"] }, action: "ignore" },
      ],
    });
    const sourceId = ((await source.json()) as { source: { id: string } }).source.id;

    const labeled = jira("jira:issue_created", "API-7", ["backend"], "接口超时");
    const created = await hook(desk, sourceId, labeled, {
      authorization: `Bearer ${secret}`,
    });
    expect(created.status).toBe(200);
    const createdBody = (await created.json()) as { status: string; event: { startStatus: string }; task: { id: string; projectId: string } | null };
    expect(createdBody.status).toBe("processed");
    expect(createdBody.task?.projectId).toBe(backend);
    expect(createdBody.event.startStatus).toBe("not_requested");
    const task = desk.store.tasks.getTask(createdBody.task!.id);
    expect(task?.template_id).toBe(templateId);
    expect(desk.store.workflow.listTaskStages(task!.id)).toHaveLength(0);

    const ignored = jira("jira:issue_created", "API-8", ["noise"], "无关噪音");
    const skip = await hook(desk, sourceId, ignored, { authorization: `Bearer ${secret}` });
    expect(skip.status).toBe(200);
    expect(((await skip.json()) as { status: string }).status).toBe("ignored");
    expect(desk.store.tasks.listTasks({}).map((item) => item.title)).toEqual(["接口超时"]);

    const fallback = jira("jira:issue_updated", "API-9", [], "普通更新");
    const generalTask = await hook(desk, sourceId, fallback, {
      "x-folio-signature-256": sign(secret, fallback),
    });
    expect(generalTask.status).toBe(200);
    expect(((await generalTask.json()) as { task: { projectId: string } }).task.projectId).toBe(general);

    const log = await human(desk, auth, "GET", `/api/events?sourceId=${sourceId}&status=ignored`);
    expect(log.status).toBe(200);
    const events = ((await log.json()) as { events: Array<{ status: string; title: string }> }).events;
    expect(events.map((event) => event.title)).toContain("无关噪音");
    expect(events.every((event) => event.status === "ignored")).toBe(true);
  });

  it("lets an admin agent ingest a chat digest and fold a second note into the same task", async () => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const project = await makeProject(desk, auth, "待办", null);
    const token = ((await human(desk, auth, "POST", "/api/tokens", {
      name: "整理员",
    })).json()) as Promise<{ secret: string }>;
    const secret = (await token).secret;
    const source = await agent(desk, secret, "POST", "/api/agent/v1/event-sources", {
      name: "聊天待办",
      sourceType: "chat_digest",
      defaultProjectId: project,
    });
    const sourceId = ((await source.json()) as { source: { id: string } }).source.id;
    const input = {
      sourceId,
      sourceType: "chat_digest",
      externalKey: "chat:2026-11-25-msg-881",
      deliveryId: "chat-del-1",
      eventType: "todo.extracted",
      title: "买咖啡",
      body: "明天下午和供应商碰头",
      externalUrl: "https://chat.example/m/881",
      author: "负责人",
      projectId: project,
    };
    const first = await agent(desk, secret, "POST", "/api/agent/v1/events/ingest", input);
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { status: string; task: { id: string } | null };
    expect(firstBody.status).toBe("processed");
    const artifacts = desk.store.collaboration.listArtifacts(firstBody.task!.id);
    expect(artifacts.map((artifact) => artifact.href)).toContain("https://chat.example/m/881");

    const second = await rpc(desk, secret, {
      name: "ingest_external_event",
      arguments: { ...input, deliveryId: "chat-del-2", body: "改到四点" },
    });
    expect(second.status).toBe(200);
    const secondBody = toolJson(second.body) as { status: string; task: { id: string } | null };
    expect(secondBody.status).toBe("processed");
    expect(secondBody.task?.id).toBe(firstBody.task?.id);
    expect(desk.store.tasks.listTasks({})).toHaveLength(1);
    expect(desk.store.collaboration.listComments(firstBody.task!.id).some((comment) => comment.body.includes("改到四点"))).toBe(true);

    const listed = await rpc(desk, secret, { name: "list_external_events", arguments: { sourceId } });
    const events = toolJson(listed.body) as { events: Array<{ externalKey: string }> };
    expect(events.events.length).toBeGreaterThanOrEqual(2);
    expect(events.events.every((event) => event.externalKey === "chat:2026-11-25-msg-881")).toBe(true);
  });

  it("stops a webhook stream at 1MiB even when Content-Length lies", async () => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const secret = "bounded-hook";
    const source = await human(desk, auth, "POST", "/api/event-sources", { name: "限流", sourceType: "generic", webhookSecret: secret });
    const sourceId = ((await source.json()) as { source: { id: string } }).source.id;
    const limit = 1024 * 1024;
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled > limit + 256 * 1024) {
          controller.close();
          return;
        }
        const chunk = new Uint8Array(32 * 1024);
        pulled += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    const response = await desk.app.request(new Request(`http://localhost/api/hooks/events/${sourceId}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-folio-signature-256": "sha256=00" },
      body: stream,
      duplex: "half",
    } as RequestInit));
    expect(response.status).toBe(413);
    expect(pulled).toBeLessThanOrEqual(limit + 32 * 1024);
    const exact = `${JSON.stringify({ externalKey: "k", eventType: "issue.opened", title: "t" })}${" ".repeat(limit)}`.slice(0, limit);
    expect(Buffer.byteLength(exact)).toBe(limit);
    const ok = await hook(desk, sourceId, exact, { "x-folio-signature-256": sign(secret, exact) });
    expect(ok.status).not.toBe(413);
    const one = 1024 * 1024;
    const core = JSON.stringify({ name: "边界", sourceType: "generic", webhookSecret: "edge-secret" });
    const padded = `${core}${" ".repeat(one - Buffer.byteLength(core))}`;
    expect(Buffer.byteLength(padded)).toBe(one);
    const accepted = await desk.app.request("http://localhost/api/event-sources", authed(auth, { method: "POST", body: padded }));
    expect(accepted.status).toBe(201);
    const oversized = await desk.app.request("http://localhost/api/event-sources", authed(auth, { method: "POST", body: `${padded} ` }));
    expect(oversized.status).toBe(413);

    let lied = 0;
    const lying = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (lied > 8 * 1024) {
          controller.close();
          return;
        }
        const chunk = new Uint8Array(1024);
        lied += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    await expect(readBoundedBody(new Request("http://localhost/x", {
      method: "POST",
      headers: { "content-length": "4" },
      body: lying,
      duplex: "half",
    } as RequestInit), 2048, "too big")).rejects.toBeInstanceOf(HttpError);
    expect(lied).toBeLessThanOrEqual(2048 + 1024);
  });

  it("keeps two Jira sources and two routed projects from sharing a card", async () => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const alpha = await makeProject(desk, auth, "甲", null);
    const beta = await makeProject(desk, auth, "乙", null);
    const secret = "jira-ns";
    const first = await human(desk, auth, "POST", "/api/event-sources", {
      name: "Jira A",
      sourceType: "jira",
      webhookSecret: secret,
      defaultProjectId: alpha,
    });
    const second = await human(desk, auth, "POST", "/api/event-sources", {
      name: "Jira B",
      sourceType: "jira",
      webhookSecret: secret,
      defaultProjectId: alpha,
    });
    const sourceA = ((await first.json()) as { source: { id: string } }).source.id;
    const sourceB = ((await second.json()) as { source: { id: string } }).source.id;
    const issue = jira("jira:issue_created", "PROJ-123", [], "同号");
    const createdA = await hook(desk, sourceA, issue, { authorization: `Bearer ${secret}`, "x-atlassian-webhook-identifier": "del-a" });
    const createdB = await hook(desk, sourceB, issue, { authorization: `Bearer ${secret}`, "x-atlassian-webhook-identifier": "del-a" });
    expect(createdA.status).toBe(200);
    expect(createdB.status).toBe(200);
    const taskA = ((await createdA.json()) as { task: { id: string } }).task.id;
    const taskB = ((await createdB.json()) as { task: { id: string } }).task.id;
    expect(taskA).not.toBe(taskB);

    const routed = await human(desk, auth, "POST", "/api/event-sources", {
      name: "分流",
      sourceType: "jira",
      webhookSecret: secret,
      defaultProjectId: alpha,
      routingRules: [
        { match: { labelsAny: ["beta"] }, action: "create_or_update", projectId: beta },
      ],
    });
    const sourceC = ((await routed.json()) as { source: { id: string } }).source.id;
    const left = jira("jira:issue_created", "SAME-1", [], "左边");
    const right = jira("jira:issue_created", "SAME-1", ["beta"], "右边");
    const leftRes = await hook(desk, sourceC, left, { "x-jira-delivery": "same-left", authorization: `Bearer ${secret}` });
    const rightRes = await hook(desk, sourceC, right, { "x-jira-delivery": "same-right", authorization: `Bearer ${secret}` });
    const leftId = ((await leftRes.json()) as { task: { id: string; projectId: string } }).task;
    const rightId = ((await rightRes.json()) as { task: { id: string; projectId: string } }).task;
    expect(leftId.projectId).toBe(alpha);
    expect(rightId.projectId).toBe(beta);
    expect(leftId.id).not.toBe(rightId.id);
    const again = await hook(desk, sourceC, left, { "x-jira-delivery": "same-left-2", authorization: `Bearer ${secret}` });
    expect(((await again.json()) as { task: { id: string } }).task.id).toBe(leftId.id);
    expect(desk.store.collaboration.listComments(rightId.id)).toHaveLength(0);

    const directKey = "direct-card";
    const replayId = "direct-delivery-1";
    expect((await human(desk, auth, "DELETE", `/api/event-sources/${sourceA}`)).status).toBe(200);
    const kept = desk.store.db.prepare("SELECT source_id, source_namespace FROM external_events WHERE source_namespace = ?").get(`src:${sourceA}`) as { source_id: string | null; source_namespace: string };
    expect(kept.source_id).toBeNull();
    expect(kept.source_namespace).toBe(`src:${sourceA}`);
    const direct = await human(desk, auth, "POST", "/api/events/ingest", {
      sourceType: "jira",
      externalKey: directKey,
      deliveryId: "del-a",
      eventType: "issue.opened",
      title: "无源",
      projectId: alpha,
    });
    expect(direct.status).toBe(200);
    expect(((await direct.json()) as { status: string }).status).toBe("processed");
    const secondDirect = await human(desk, auth, "POST", "/api/events/ingest", {
      sourceType: "jira",
      externalKey: directKey,
      deliveryId: replayId,
      eventType: "issue.updated",
      title: "无源第二次",
      projectId: alpha,
    });
    expect(((await secondDirect.json()) as { status: string }).status).toBe("processed");
    const third = await human(desk, auth, "POST", "/api/events/ingest", {
      sourceType: "jira",
      externalKey: directKey,
      deliveryId: replayId,
      eventType: "issue.updated",
      title: "无源重复",
      projectId: alpha,
    });
    expect(((await third.json()) as { status: string }).status).toBe("deduplicated");
  });

  it("rejects unknown routing keys and honors priority plus payloadEquals", async () => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const general = await makeProject(desk, auth, "综合", null);
    const urgent = await makeProject(desk, auth, "紧急", null);
    const bad = await human(desk, auth, "POST", "/api/event-sources", {
      name: "坏规则",
      sourceType: "generic",
      webhookSecret: "x",
      routingRules: [{ match: { matchesEverything: true }, action: "ignore" }],
    });
    expect(bad.status).toBe(400);
    const secret = "route-secret";
    const source = await human(desk, auth, "POST", "/api/event-sources", {
      name: "优先级",
      sourceType: "generic",
      webhookSecret: secret,
      defaultProjectId: general,
      routingRules: [{
        match: { priorities: ["High"], payloadEquals: { "issue.team": "api" } },
        action: "create_or_update",
        projectId: urgent,
      }],
    });
    expect(source.status).toBe(201);
    const sourceId = ((await source.json()) as { source: { id: string } }).source.id;
    const raw = JSON.stringify({
      externalKey: "card-1",
      eventType: "issue.opened",
      title: "紧急单",
      priority: "High",
      payload: { issue: { team: "api" }, priority: "Low" },
    });
    const hit = await hook(desk, sourceId, raw, { "x-folio-signature-256": sign(secret, raw), "x-folio-delivery": "prio-1" });
    expect(hit.status).toBe(200);
    expect(((await hit.json()) as { task: { projectId: string } }).task.projectId).toBe(urgent);
    const miss = JSON.stringify({ externalKey: "card-2", eventType: "issue.opened", title: "普通", priority: "Low", payload: { issue: { team: "api" } } });
    const other = await hook(desk, sourceId, miss, { "x-folio-signature-256": sign(secret, miss), "x-folio-delivery": "prio-2" });
    expect(((await other.json()) as { task: { projectId: string } }).task.projectId).toBe(general);
  });

  it("binds the project default template when autoStart fires and records it separately", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "默认模板", connectionId);
    const templateId = await makeTemplate(desk, auth);
    expect((await human(desk, auth, "PATCH", `/api/projects/${project}`, { defaultTemplateId: templateId })).status).toBe(200);
    const secret = "inherit-secret";
    const source = await human(desk, auth, "POST", "/api/event-sources", {
      name: "继承",
      sourceType: "generic",
      webhookSecret: secret,
      defaultProjectId: project,
      autoStart: true,
    });
    const sourceId = ((await source.json()) as { source: { id: string } }).source.id;
    const raw = JSON.stringify({ externalKey: "inherit-1", eventType: "issue.opened", title: "用项目模板" });
    const created = await hook(desk, sourceId, raw, { "x-folio-signature-256": sign(secret, raw), "x-folio-delivery": "inherit-1" });
    const body = (await created.json()) as { status: string; event: { id: string; startStatus: string }; task: { id: string } };
    expect(body.status).toBe("processed");
    expect(body.event.startStatus).toBe("launching");
    await desk.bridge.drain();
    expect(desk.store.events.getExternalEvent(body.event.id)?.start_status).toBe("started");
    const savedSummary = JSON.parse(desk.store.events.getExternalEvent(body.event.id)?.run_summary_json ?? "{}") as { summaryText: string; updated?: { startStatus?: string } };
    expect(savedSummary.updated?.startStatus).toBe("started");
    expect((desk.store.db.prepare("SELECT body FROM activity WHERE task_id = ? AND kind = 'event_ingested'").all(body.task.id) as Array<{ body: string }>).map((row) => row.body)).toEqual([savedSummary.summaryText]);
    expect(desk.store.tasks.getTask(body.task.id)?.template_id).toBe(templateId);
    expect(desk.store.workflow.listTaskStages(body.task.id).length).toBeGreaterThan(0);

    const seen: string[] = [];
    const stop = onFolioEvent((event) => seen.push(event.type));
    const noted = await human(desk, auth, "POST", `/api/tasks/${body.task.id}/comments`, { body: "人类评论" });
    expect(noted.status).toBe(201);
    expect(seen).toContain("comment.created");
    stop();

    const humanTemplate = await human(desk, auth, "POST", "/api/templates", {
      name: "只等人",
      stages: [{ name: "验收", kind: "human_only", position: 0 }],
    });
    const humanTemplateId = ((await humanTemplate.json()) as { template: { id: string } }).template.id;
    const humanTask = await human(desk, auth, "POST", "/api/tasks", { projectId: project, title: "验收一下", templateId: humanTemplateId });
    const humanTaskId = ((await humanTask.json()) as { task: { id: string } }).task.id;
    expect((await human(desk, auth, "POST", `/api/tasks/${humanTaskId}/start`, {})).status).toBe(200);
    const completed: string[] = [];
    const stopCompleted = onFolioEvent((event) => completed.push(event.type));
    const accepted = await human(desk, auth, "POST", `/api/tasks/${humanTaskId}/accept`, { expectedRunId: desk.store.tasks.getTask(humanTaskId)?.current_run_id });
    expect(accepted.status).toBe(200);
    expect(completed).toContain("workflow.completed");
    stopCompleted();
  });

  it("persists a scrubbed start failure instead of dropping the task", async () => {
    const session = new FakeSession();
    const leaked = "upstream folio_run_SuperSecretToken desk_SuperSecretToken Bearer SuperSecretToken https://user:SuperSecretToken@example.com/x";
    session.failCreate = new Error(leaked);
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "失败启动", connectionId);
    const templateId = await makeTemplate(desk, auth);
    const secret = "fail-start";
    const source = await human(desk, auth, "POST", "/api/event-sources", {
      name: "失败",
      sourceType: "generic",
      webhookSecret: secret,
      defaultProjectId: project,
      defaultTemplateId: templateId,
      autoStart: true,
    });
    const sourceId = ((await source.json()) as { source: { id: string } }).source.id;
    const raw = JSON.stringify({ externalKey: "fail-1", eventType: "issue.opened", title: "启动失败" });
    const created = await hook(desk, sourceId, raw, { "x-folio-signature-256": sign(secret, raw), "x-folio-delivery": "fail-1" });
    expect(created.status).toBe(200);
    const body = (await created.json()) as { event: { id: string; startStatus: string; error: string | null; taskId: string | null } };
    expect(body.event.startStatus).toBe("launching");
    expect(body.event.error).toBeNull();
    expect(body.event.taskId).toBeTruthy();
    await desk.bridge.drain();
    const savedEvent = desk.store.events.getExternalEvent(body.event.id);
    expect(savedEvent?.start_status).toBe("failed");
    expect(JSON.stringify(body)).not.toContain("SuperSecretToken");
    expect(JSON.stringify(savedEvent)).not.toContain("SuperSecretToken");
    const runs = desk.store.runs.listStageRuns(body.event.taskId!);
    const activity = desk.store.db.prepare("SELECT body FROM activity WHERE task_id = ?").all(body.event.taskId) as Array<{ body: string }>;
    expect(JSON.stringify(runs)).not.toContain("SuperSecretToken");
    expect(JSON.stringify(activity)).not.toContain("SuperSecretToken");

    const catalog = await human(desk, auth, "GET", `/api/connections/${connectionId}/catalog`);
    session.failCatalog = new Error(leaked);
    const denied = await human(desk, auth, "GET", `/api/connections/${connectionId}/catalog`);
    expect(denied.status).toBe(502);
    expect(JSON.stringify(await denied.json())).not.toContain("SuperSecretToken");
    expect(catalog.status).toBe(200);
  });

  it("upgrades duplicate sourceless deliveries without taking the direct namespace", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-old-events-"));
    const file = path.join(root, "desk.sqlite");
    const raw = new Database(file);
    raw.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        default_template_id TEXT,
        default_connection_id TEXT,
        default_cwd TEXT NOT NULL DEFAULT '',
        max_concurrency INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO projects(id, name, summary, created_at, updated_at) VALUES ('prj_old', '旧项目', '', 't0', 't2');
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        owner_type TEXT NOT NULL,
        owner_name TEXT NOT NULL,
        owner_agent_key TEXT,
        reviewer_name TEXT NOT NULL,
        next_action TEXT NOT NULL DEFAULT '',
        acceptance_criteria TEXT NOT NULL DEFAULT '',
        template_id TEXT,
        current_stage_id TEXT,
        workflow_state TEXT NOT NULL DEFAULT 'idle',
        external_ref TEXT,
        external_url TEXT NOT NULL DEFAULT '',
        external_source_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO tasks(
        id, project_id, title, description, status, owner_type, owner_name, reviewer_name,
        external_ref, external_source_id, created_at, updated_at
      ) VALUES
        ('tsk_old', 'prj_old', '旧卡', '', 'backlog', 'human', '负责人', '负责人', 'jira:SAME', 'src_old', 't0', 't0'),
        ('tsk_new', 'prj_old', '新卡', '', 'backlog', 'human', '负责人', '负责人', 'jira:SAME', 'src_old', 't1', 't2');
      CREATE TABLE external_events (
        id TEXT PRIMARY KEY,
        source_id TEXT,
        source_type TEXT NOT NULL,
        external_key TEXT NOT NULL,
        delivery_id TEXT,
        event_type TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        external_url TEXT NOT NULL DEFAULT '',
        author TEXT NOT NULL DEFAULT '',
        labels_json TEXT NOT NULL DEFAULT '[]',
        payload_json TEXT NOT NULL DEFAULT '{}',
        task_id TEXT,
        status TEXT NOT NULL,
        error TEXT,
        created_at TEXT NOT NULL
      );
      INSERT INTO external_events(id, source_id, source_type, external_key, delivery_id, event_type, title, status, created_at)
        VALUES
          ('evt_a', NULL, 'jira', 'PROJ-1', 'legacy-del', 'issue.opened', '第一', 'processed', 't0'),
          ('evt_b', NULL, 'jira', 'PROJ-1', 'legacy-del', 'issue.updated', '第二', 'processed', 't1');
    `);
    raw.close();
    const first = new FolioStore(file);
    first.close();
    const store = new FolioStore(file);
    try {
      const legacy = store.db.prepare("SELECT id, source_namespace FROM external_events ORDER BY id").all() as Array<{ id: string; source_namespace: string }>;
      expect(legacy.map((row) => row.source_namespace)).toEqual(["legacy:jira:evt_a", "legacy:jira:evt_b"]);
      expect(store.tasks.getTask("tsk_new")?.external_namespace).toBe("src:src_old");
      expect(store.tasks.getTask("tsk_old")?.external_namespace).toBeNull();
      expect(store.tasks.getTask("tsk_old")?.title).toBe("旧卡");
      expect(() => store.db.prepare(
        `INSERT INTO tasks(
          id, project_id, title, description, status, owner_type, owner_name, reviewer_name,
          next_action, acceptance_criteria, workflow_state, external_ref, external_url, external_namespace, created_at, updated_at
        ) VALUES ('tsk_third', 'prj_old', '重复', '', 'backlog', 'human', '负责人', '负责人', '', '', 'idle', 'jira:SAME', '', 'src:src_old', 't3', 't3')`,
      ).run()).toThrow(/UNIQUE/);
      const engine = { startWorkflow: async () => undefined } as unknown as WorkflowEngine;
      const input = {
        sourceId: null,
        sourceType: "jira",
        externalKey: "PROJ-9",
        deliveryId: "legacy-del",
        eventType: "issue.opened",
        title: "新直投",
        body: "",
        externalUrl: "",
        author: "",
        labels: [] as string[],
        priority: null,
        projectId: "prj_old",
        templateId: null,
        autoStart: false,
        payload: {},
      };
      const created = await ingestExternalEvent(store, engine, input);
      expect(created.status).toBe("processed");
      const replayed = await ingestExternalEvent(store, engine, { ...input, title: "再投一次" });
      expect(replayed.status).toBe("deduplicated");
      expect(store.db.prepare("SELECT COUNT(*) AS n FROM external_events").get()).toEqual({ n: 3 });
      expect(store.db.prepare("SELECT source_namespace FROM external_events WHERE id = 'evt_a'").get()).toEqual({ source_namespace: "legacy:jira:evt_a" });
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("folds a raced external identity into the existing card", async () => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const project = await makeProject(desk, auth, "归并", null);
    const first = await human(desk, auth, "POST", "/api/events/ingest", {
      sourceType: "jira",
      externalKey: "RACE-1",
      deliveryId: "race-1",
      eventType: "issue.opened",
      title: "第一张",
      projectId: project,
    });
    expect(first.status).toBe(200);
    const taskId = ((await first.json()) as { task: { id: string } }).task.id;
    const saved = desk.store.tasks.getTask(taskId);
    if (!saved) throw new Error("missing task");
    expect(() => desk.store.tasks.insertTask({ ...saved, id: "tsk_dup" })).toThrow(/UNIQUE/);
    let miss = true;
    const original = desk.store.tasks.findTaskByExternalIdentity.bind(desk.store.tasks);
    desk.store.tasks.findTaskByExternalIdentity = (projectId, namespace, ref) => {
      if (miss) {
        miss = false;
        return null;
      }
      return original(projectId, namespace, ref);
    };
    const second = await human(desk, auth, "POST", "/api/events/ingest", {
      sourceType: "jira",
      externalKey: "RACE-1",
      deliveryId: "race-2",
      eventType: "issue.updated",
      title: "还是这一张",
      projectId: project,
    });
    expect(second.status).toBe(200);
    const body = (await second.json()) as { status: string; task: { id: string } };
    expect(body.status).toBe("processed");
    expect(body.task.id).toBe(taskId);
    expect(desk.store.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE external_ref = 'jira:RACE-1'").get()).toEqual({ n: 1 });
    expect(desk.store.collaboration.listComments(taskId).length).toBeGreaterThan(0);
  });

  it("rejects blank routing filters instead of matching everything", async () => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const samples = [
      [{ match: { priorities: ["  "] }, action: "ignore" }],
      [{ match: { labelsAny: [] }, action: "ignore" }],
      [{ match: { payloadEquals: {} }, action: "ignore" }],
      [{ match: { titleContains: "   " }, action: "ignore" }],
    ];
    for (const routingRules of samples) {
      const response = await human(desk, auth, "POST", "/api/event-sources", {
        name: "空白过滤",
        sourceType: "generic",
        routingRules,
      });
      expect(response.status).toBe(400);
    }
  });

  it("records skipped_no_template when autoStart has nothing to run", async () => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const project = await makeProject(desk, auth, "无模板", null);
    const created = await human(desk, auth, "POST", "/api/events/ingest", {
      sourceType: "generic",
      externalKey: "no-tpl",
      eventType: "issue.opened",
      title: "先不跑",
      projectId: project,
      autoStart: true,
    });
    expect(created.status).toBe(200);
    const body = (await created.json()) as { event: { startStatus: string }; task: { id: string } };
    expect(body.event.startStatus).toBe("skipped_no_template");
    expect(desk.store.tasks.getTask(body.task.id)?.workflow_state).toBe("idle");
    expect(desk.store.tasks.getTask(body.task.id)?.template_id).toBeNull();
    expect(desk.store.workflow.listTaskStages(body.task.id)).toHaveLength(0);
  });

  it("starts a pending external event after restart", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "恢复", connectionId);
    const templateId = await makeTemplate(desk, auth);
    const task = await human(desk, auth, "POST", "/api/tasks", { projectId: project, title: "崩溃窗口", templateId });
    expect(task.status).toBe(201);
    const taskBody = (await task.json()) as { task: { id: string } };
    const taskId = taskBody.task.id;
    expect(desk.store.tasks.getTask(taskId)?.workflow_state).toBe("idle");
    expect(desk.store.tasks.getTask(taskId)?.template_id).toBe(templateId);
    expect(desk.store.workflow.listTaskStages(taskId)).toHaveLength(0);
    desk.store.events.insertExternalEvent({
      id: "evt_pending",
      source_id: null,
      source_namespace: "direct:generic",
      source_type: "generic",
      external_key: "crash",
      delivery_id: "crash-1",
      event_type: "issue.opened",
      title: "崩溃窗口",
      body: "",
      external_url: "",
      author: "",
      labels_json: "[]",
      payload_json: "{}",
      task_id: taskId,
      status: "processed",
      start_status: "pending",
      error: null,
      run_summary_json: null,
      created_at: "2026-11-25T00:00:00.000Z",
    });
    await desk.engine.reconcileAfterConnect();
    expect(desk.store.tasks.getTask(taskId)?.workflow_state).not.toBe("idle");
    expect(desk.store.tasks.getTask(taskId)?.template_id).toBe(templateId);
    expect(desk.store.workflow.listTaskStages(taskId)).toHaveLength(1);
    expect(desk.store.events.getExternalEvent("evt_pending")?.start_status).toBe("started");
    expect(desk.store.runs.listStageRuns(taskId)).toHaveLength(1);
    await desk.engine.reconcileAfterConnect();
    expect(desk.store.runs.listStageRuns(taskId)).toHaveLength(1);
  });

  it("stores only an explicit template preference at creation and keeps the project default out", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "偏好", connectionId);
    const projectDefault = await makeTemplate(desk, auth, "项目默认阶段");
    const explicit = await makeTemplate(desk, auth, "显式偏好阶段");
    expect((await human(desk, auth, "PATCH", `/api/projects/${project}`, { defaultTemplateId: projectDefault })).status).toBe(200);

    const explicitResponse = await human(desk, auth, "POST", "/api/events/ingest", {
      sourceType: "generic",
      externalKey: "pref-1",
      deliveryId: "pref-1-delivery",
      eventType: "issue.opened",
      title: "显式模板",
      projectId: project,
      templateId: explicit,
    });
    expect(explicitResponse.status).toBe(200);
    const explicitBody = (await explicitResponse.json()) as { event: { startStatus: string }; task: { id: string } };
    expect(explicitBody.event.startStatus).toBe("not_requested");
    expect(desk.store.tasks.getTask(explicitBody.task.id)?.template_id).toBe(explicit);
    expect(desk.store.workflow.listTaskStages(explicitBody.task.id)).toHaveLength(0);
    const replayedResponse = await human(desk, auth, "POST", "/api/events/ingest", {
      sourceType: "generic",
      externalKey: "pref-1",
      deliveryId: "pref-1-delivery",
      eventType: "issue.opened",
      title: "显式模板重复投递",
      projectId: project,
      templateId: explicit,
    });
    expect(replayedResponse.status).toBe(200);
    const replayedBody = (await replayedResponse.json()) as { status: string; task: { id: string } };
    expect(replayedBody.status).toBe("deduplicated");
    expect(replayedBody.task.id).toBe(explicitBody.task.id);
    expect(desk.store.workflow.listTaskStages(explicitBody.task.id)).toHaveLength(0);

    const inheritedResponse = await human(desk, auth, "POST", "/api/events/ingest", {
      sourceType: "generic",
      externalKey: "pref-2",
      eventType: "issue.opened",
      title: "跟随默认",
      projectId: project,
    });
    expect(inheritedResponse.status).toBe(200);
    const inheritedBody = (await inheritedResponse.json()) as { event: { startStatus: string }; task: { id: string } };
    expect(inheritedBody.event.startStatus).toBe("not_requested");
    expect(desk.store.tasks.getTask(inheritedBody.task.id)?.template_id).toBeNull();
    expect(desk.store.workflow.listTaskStages(inheritedBody.task.id)).toHaveLength(0);
    expect(desk.store.tasks.getProject(project)?.default_template_id).toBe(projectDefault);

    const missingTemplate = await human(desk, auth, "POST", "/api/events/ingest", {
      sourceType: "generic",
      externalKey: "pref-missing",
      eventType: "issue.opened",
      title: "不存在的模板",
      projectId: project,
      templateId: "tpl_missing",
    });
    expect(missingTemplate.status).toBe(400);
    const missingBody = (await missingTemplate.json()) as { error: { code: string } };
    expect(missingBody.error.code).toBe("bad_template");
    expect(desk.store.tasks.listTasks({}).some((item) => item.title === "不存在的模板")).toBe(false);
  });

  it("resumes a pending external event against the project default current at restart", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "重启默认", connectionId);
    const templateA = await makeTemplate(desk, auth, "A 阶段");
    const templateB = await makeTemplate(desk, auth, "B 阶段");
    expect((await human(desk, auth, "PATCH", `/api/projects/${project}`, { defaultTemplateId: templateA })).status).toBe(200);

    const created = await human(desk, auth, "POST", "/api/tasks", { projectId: project, title: "重启跟随默认" });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { task: { id: string } };
    const taskId = createdBody.task.id;
    expect(desk.store.tasks.getTask(taskId)?.workflow_state).toBe("idle");
    expect(desk.store.tasks.getTask(taskId)?.template_id).toBeNull();
    expect(desk.store.workflow.listTaskStages(taskId)).toHaveLength(0);

    expect((await human(desk, auth, "PATCH", `/api/projects/${project}`, { defaultTemplateId: templateB })).status).toBe(200);
    desk.store.events.insertExternalEvent({
      id: "evt_pending_default",
      source_id: null,
      source_namespace: "direct:generic",
      source_type: "generic",
      external_key: "crash-default",
      delivery_id: "crash-default-1",
      event_type: "issue.opened",
      title: "重启跟随默认",
      body: "",
      external_url: "",
      author: "",
      labels_json: "[]",
      payload_json: "{}",
      task_id: taskId,
      status: "processed",
      start_status: "pending",
      error: null,
      run_summary_json: null,
      created_at: "2026-11-25T00:00:00.000Z",
    });
    await desk.engine.reconcileAfterConnect();
    expect(desk.store.tasks.getTask(taskId)?.workflow_state).not.toBe("idle");
    expect(desk.store.tasks.getTask(taskId)?.template_id).toBe(templateB);
    expect(desk.store.workflow.listTaskStages(taskId).map((stage) => stage.name)).toEqual(["B 阶段"]);
    expect(["started", "launching", "queued"]).toContain(desk.store.events.getExternalEvent("evt_pending_default")?.start_status);
    await desk.engine.reconcileAfterConnect();
    expect(desk.store.workflow.listTaskStages(taskId)).toHaveLength(1);
  });

  it("settles a no_template race as skipped without dropping the task", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "竞态", connectionId);
    expect((await human(desk, auth, "PATCH", `/api/projects/${project}`, { defaultConnectionId: null, defaultCwd: "" })).status).toBe(200);
    const templateId = await makeTemplate(desk, auth);
    expect((await human(desk, auth, "PATCH", `/api/projects/${project}`, { defaultTemplateId: templateId })).status).toBe(200);

    const racingEngine = {
      startWorkflow: async (
        taskId: string,
        actor: Parameters<WorkflowEngine["startWorkflow"]>[1],
        options?: Parameters<WorkflowEngine["startWorkflow"]>[2],
      ) => {
        desk.store.tasks.clearProjectDefaultTemplate(templateId);
        return desk.engine.startWorkflow(taskId, actor, options);
      },
    } as unknown as WorkflowEngine;

    const result = await ingestExternalEvent(desk.store, racingEngine, {
      sourceId: null,
      sourceType: "generic",
      externalKey: "race-1",
      deliveryId: "race-1",
      eventType: "issue.opened",
      title: "模板被清空",
      body: "",
      externalUrl: "",
      author: "",
      labels: [],
      priority: null,
      projectId: project,
      templateId: null,
      autoStart: true,
      payload: {},
    });
    expect(result.status).toBe("processed");
    expect(result.event.start_status).toBe("skipped_no_template");
    const task = desk.store.tasks.getTask(result.task!.id);
    expect(task?.workflow_state).toBe("idle");
    expect(task?.template_id).toBeNull();
    expect(desk.store.workflow.listTaskStages(result.task!.id)).toHaveLength(0);
  });
});

function sign(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

function githubIssue(action: string, delivery: string): { raw: string; delivery: string } {
  return {
    delivery,
    raw: JSON.stringify({
      action,
      issue: {
        number: 42,
        title: "登录失败",
        body: "点击登录没有反应",
        html_url: "https://github.com/acme/app/issues/42",
        user: { login: "octocat" },
        labels: [{ name: "bug" }],
      },
      repository: { full_name: "acme/app" },
    }),
  };
}

function githubComment(delivery: string): { raw: string; delivery: string } {
  return {
    delivery,
    raw: JSON.stringify({
      action: "created",
      issue: {
        number: 42,
        title: "登录失败",
        html_url: "https://github.com/acme/app/issues/42",
      },
      comment: { body: "补一句口径", user: { login: "octocat" } },
      repository: { full_name: "acme/app" },
    }),
  };
}

function jira(webhookEvent: string, key: string, labels: string[], summary: string): string {
  return JSON.stringify({
    webhookEvent,
    issue: {
      key,
      fields: { summary, description: "详情", labels },
    },
  });
}

async function boot(session: FakeSession): Promise<OpenedFolio & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-events-"));
  const dataDir = path.join(root, "desk");
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 30 },
  );
  const passphrase = fixturePassphrase(desk.store);
  const openedDesk = { ...desk, root, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await human(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const id = ((await created.json()) as { connection: { id: string } }).connection.id;
  expect((await human(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string, connectionId: string | null): Promise<string> {
  const response = await human(desk, auth, "POST", "/api/projects", {
    name,
    summary: "",
    ...(connectionId ? { defaultConnectionId: connectionId, defaultCwd: "/work/app" } : {}),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { project: { id: string } }).project.id;
}

async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, stageName = "处理"): Promise<string> {
  const response = await human(desk, auth, "POST", "/api/templates", {
    name: "事件模板",
    catalogConnectionId: catalogConnectionFor(desk.store),
    stages: [
      {
        name: stageName,
        kind: "agent",
        position: 0,
        modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
        autoAdvance: true,
      },
    ],
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
}

function human(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(
    desk.app.request(
      `http://localhost${pathname}`,
      authed(auth, { method, ...(body === undefined ? {} : { body: JSON.stringify(withStoredVersion(desk.store, method, pathname, body)) }) }),
    ),
  );
}

function agent(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(
    desk.app.request(`http://localhost${pathname}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(withStoredVersion(desk.store, method, pathname, body)) }),
    }),
  );
}

function hook(desk: OpenedFolio, sourceId: string, raw: string, headers: Record<string, string>): Promise<Response> {
  return Promise.resolve(
    desk.app.request(`http://localhost/api/hooks/events/${sourceId}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: raw,
    }),
  );
}

async function rpc(desk: OpenedFolio, token: string, params: unknown): Promise<{ status: number; body: { result?: { content?: Array<{ text?: string }>; isError?: boolean } } }> {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
  });
  return { status: response.status, body: (await response.json()) as { result?: { content?: Array<{ text?: string }>; isError?: boolean } } };
}

function toolJson(body: { result?: { content?: Array<{ text?: string }> } }): Record<string, unknown> {
  return JSON.parse(body.result?.content?.[0]?.text ?? "{}") as Record<string, unknown>;
}
