import { afterEach, expect, it } from "vitest";
import { buildEventRunSummary } from "../shared/event-run-summary.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, boot, cleanup, login } from "./helpers.js";

const opened: Array<OpenedFolio & { root: string }> = [];
afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

it("refreshes the stored run summary and task activity when launch status changes later", async () => {
  const desk = await boot();
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const send = (path: string, body: unknown) => desk.app.request(`http://localhost/api${path}`, authed(auth, { method: "POST", body: JSON.stringify(body) }));
  const project = await (await send("/projects", { name: "摘要项目" })).json() as { project: { id: string } };
  const template = await (await send("/templates", { name: "摘要模板", stages: [{ position: 0, name: "人工", kind: "human_only", promptTemplate: "看" }] })).json() as { template: { id: string } };
  const ingested = await (await send("/events/ingest", {
    projectId: project.project.id,
    templateId: template.template.id,
    sourceType: "generic",
    externalKey: "SUM-1",
    eventType: "issue",
    title: "摘要",
    autoStart: true,
  })).json() as { task: { id: string }; event: { id: string; runSummary: { created: { artifactId?: string }; summaryText: string } } };
  const launching = buildEventRunSummary({
    outcome: "created_task",
    matchedRuleIndex: 0,
    matchedRuleAction: "create_or_update",
    taskId: ingested.task.id,
    artifactId: "art_kept",
    startStatus: "launching",
    templateId: template.template.id,
  });
  desk.store.db.prepare("UPDATE external_events SET start_status = 'launching', run_summary_json = ? WHERE id = ?").run(JSON.stringify(launching), ingested.event.id);
  desk.store.db.prepare("UPDATE activity SET body = ? WHERE task_id = ? AND kind = 'event_ingested'").run(launching.summaryText, ingested.task.id);
  desk.store.events.markLaunchingEventsStarted(ingested.task.id, "started");
  const started = desk.store.events.getExternalEvent(ingested.event.id);
  const startedSummary = JSON.parse(started?.run_summary_json ?? "{}") as { summaryText: string; created: { artifactId?: string }; updated: { startStatus?: string } };
  expect(startedSummary.updated.startStatus).toBe("started");
  expect(startedSummary.summaryText).toContain("started");
  expect(startedSummary.summaryText).not.toContain("launching");
  expect(startedSummary.created.artifactId).toBe("art_kept");
  expect(desk.store.collaboration.listActivity(ingested.task.id).find((row) => row.kind === "event_ingested")?.body).toBe(startedSummary.summaryText);

  desk.store.db.prepare("UPDATE external_events SET start_status = 'pending' WHERE id = ?").run(ingested.event.id);
  desk.store.events.closePendingExternalStarts(ingested.task.id);
  const closed = JSON.parse(desk.store.events.getExternalEvent(ingested.event.id)?.run_summary_json ?? "{}") as { summaryText: string; updated: { startStatus?: string } };
  expect(closed.updated.startStatus).toBe("failed");
  expect(closed.summaryText).toContain("任务已关闭。");
  expect(desk.store.collaboration.listActivity(ingested.task.id).find((row) => row.kind === "event_ingested")?.body).toContain("任务已关闭。");
});
