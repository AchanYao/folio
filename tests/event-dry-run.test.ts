import { afterEach, expect, it } from "vitest";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindRunToken, boot, cleanup, login } from "./helpers.js";

const opened: Array<OpenedFolio & { root: string }> = [];

afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

function counts(desk: OpenedFolio) {
  const n = (sql: string) => (desk.store.db.prepare(sql).get() as { n: number }).n;
  return {
    tasks: n("SELECT COUNT(*) AS n FROM tasks"),
    comments: n("SELECT COUNT(*) AS n FROM comments"),
    events: n("SELECT COUNT(*) AS n FROM external_events"),
    activity: n("SELECT COUNT(*) AS n FROM activity"),
    links: n("SELECT COUNT(*) AS n FROM task_links"),
    runs: n("SELECT COUNT(*) AS n FROM stage_runs"),
  };
}

it("dry-runs routing without writes, then a real ingest stores the run summary on the event and the task", async () => {
  const desk = await boot();
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const project = await (await desk.app.request("http://localhost/api/projects", authed(auth, { method: "POST", body: JSON.stringify({ name: "事件项目" }) }))).json() as { project: { id: string } };
  const template = await (await desk.app.request("http://localhost/api/templates", authed(auth, {
    method: "POST",
    body: JSON.stringify({ name: "事件模板", stages: [{ position: 0, name: "人工", kind: "human_only", promptTemplate: "看" }] }),
  }))).json() as { template: { id: string } };
  const source = await (await desk.app.request("http://localhost/api/event-sources", authed(auth, {
    method: "POST",
    body: JSON.stringify({
      name: "源",
      sourceType: "generic",
      defaultProjectId: project.project.id,
      defaultTemplateId: template.template.id,
      autoStart: true,
      routingRules: [{ match: { titleContains: "忽略" }, action: "ignore" }, { match: { eventTypes: ["issue"] }, action: "create_or_update", autoStart: true }],
    }),
  }))).json() as { source: { id: string } };
  const body = { sourceId: source.source.id, externalKey: "EXT-1", deliveryId: "del-1", eventType: "issue", title: "新问题", body: "正文" };
  const before = counts(desk);
  const dry = await desk.app.request("http://localhost/api/events/dry-run", authed(auth, { method: "POST", body: JSON.stringify(body) }));
  expect(dry.status).toBe(200);
  const predicted = await dry.json() as { dryRun: true; outcome: string; matchedRuleIndex: number; autoStart: string; projectId: string; templateId: string; deduplicated: boolean; summaryText: string };
  expect(predicted.dryRun).toBe(true);
  expect(predicted.outcome).toBe("created_task");
  expect(predicted.deduplicated).toBe(false);
  expect(predicted.matchedRuleIndex).toBe(1);
  expect(predicted.autoStart).toBe("start");
  expect(predicted.projectId).toBe(project.project.id);
  expect(predicted.templateId).toBe(template.template.id);
  expect(predicted.summaryText).toContain("会新建任务");
  expect(counts(desk)).toEqual(before);
  expect(desk.session.creates).toEqual([]);

  const ignored = await (await desk.app.request("http://localhost/api/events/dry-run", authed(auth, {
    method: "POST",
    body: JSON.stringify({ ...body, title: "请忽略", deliveryId: "del-ignore" }),
  }))).json() as { outcome: string };
  expect(ignored.outcome).toBe("ignored");
  expect(counts(desk)).toEqual(before);

  const real = await desk.app.request("http://localhost/api/events/ingest", authed(auth, { method: "POST", body: JSON.stringify(body) }));
  expect(real.status).toBe(200);
  const ingested = await real.json() as { status: string; task: { id: string } | null; event: { runSummary: { outcome: string; summaryText: string; notifications: string[] } | null } };
  expect(ingested.status).toBe("processed");
  expect(ingested.event.runSummary?.outcome).toBe("created_task");
  expect(ingested.event.runSummary?.summaryText).toContain("已新建任务");
  expect(ingested.event.runSummary?.notifications).toContain("workflow.start");
  const activity = desk.store.collaboration.listActivity(ingested.task?.id ?? "");
  expect(activity.some((row) => row.kind === "event_ingested" && row.body.includes("已新建任务"))).toBe(true);

  const againBefore = counts(desk);
  const replay = await (await desk.app.request("http://localhost/api/events/dry-run", authed(auth, { method: "POST", body: JSON.stringify(body) }))).json() as { outcome: string; deduplicated: boolean };
  expect(replay.deduplicated).toBe(true);
  expect(replay.outcome).toBe("deduplicated");
  expect(counts(desk)).toEqual(againBefore);

  const commentDry = await (await desk.app.request("http://localhost/api/events/dry-run", authed(auth, {
    method: "POST",
    body: JSON.stringify({ ...body, deliveryId: "del-2", title: "追加" }),
  }))).json() as { outcome: string; targetTaskId: string | null };
  expect(commentDry.outcome).toBe("appended_comment");
  expect(commentDry.targetTaskId).toBe(ingested.task?.id);
  expect(counts(desk)).toEqual(againBefore);

  const task = await desk.app.request("http://localhost/api/tasks", authed(auth, { method: "POST", body: JSON.stringify({ title: "令牌", projectId: project.project.id, templateId: template.template.id }) }));
  const taskBody = await task.json() as { task: { id: string } };
  await desk.app.request(`http://localhost/api/tasks/${taskBody.task.id}/start`, authed(auth, { method: "POST", body: "{}" }));
  const token = bindRunToken(desk.store, desk.store.tasks.getTask(taskBody.task.id)!.current_run_id!);
  const denied = await desk.app.request("http://localhost/api/events/dry-run", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  expect(denied.status).toBe(403);
  const agentDenied = await desk.app.request("http://localhost/api/agent/v1/events/dry-run", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(agentDenied.status).toBe(403);
});
