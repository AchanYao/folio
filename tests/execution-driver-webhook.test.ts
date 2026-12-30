import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createHmac } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { openFolio } from "../server/open.js";
import type { OutboundWebhookLookup } from "../server/outbound-webhook-sender.js";
import { FakeSession, upsertResourcePool } from "./helpers.js";
import { callMcp, capture, createTarget, createTask, site, withWorker } from "./execution-webhook-fixture.js";

it("creates a Webhook execution target without exposing credentials on subsequent reads", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "folio-execution-webhook-"));
  const folio = openFolio({ DESK_DATA_DIR: dir, DESK_PORT: "0" });
  const origin = "http://127.0.0.1:47321";
  try {
    const me = await folio.app.request(`${origin}/api/auth/me`);
    const cookie = me.headers.get("set-cookie")!.split(";")[0]!;
    const { csrf } = await me.json() as { csrf: string };
    const headers = { cookie, origin, "x-desk-csrf": csrf, "content-type": "application/json" };
    const url = "https://worker.example.com/run/private-path?key=private-query";
    const response = await folio.app.request(`${origin}/api/connections`, {
      method: "POST", headers,
      body: JSON.stringify({ driverType: "webhook", name: "External worker", url, customHeaders: { "x-worker": "private-header" } }),
    });
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { connection, signingSecret } = await response.json() as { connection: unknown; signingSecret: string };
    expect(connection).toMatchObject({ driverType: "webhook", capabilities: { interactiveChat: false, worktree: false } });
    expect(signingSecret).toMatch(/^whs_/);
    const list = await folio.app.request(`${origin}/api/connections`, { headers: { cookie } });
    expect(list.status).toBe(200);
    const projection = await list.text();
    for (const secret of [signingSecret, "private-path", "private-query", "private-header"]) expect(projection).not.toContain(secret);
    const secretFile = readFileSync(path.join(dir, "secrets.json"), "utf8");
    expect(secretFile).toContain(url);
    expect(secretFile).toContain(signingSecret);
  } finally {
    await folio.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("binds a model-free template, signs the real request, and accepts a synchronous authenticated delivery", async () => {
  await withWorker(async (worker) => {
    const { connection, signingSecret, url } = await createTarget(worker);
    const taskId = await createTask(worker, connection.id);
    expect((await worker.human(`/tasks/${taskId}/start`, "POST", {})).status).toBe(200);
    const { request, envelope } = await capture(worker, 0);
    expect(envelope.task.id).toBe(taskId);
    expect(envelope.stage.prompt).toContain('Quote "these" instructions');
    expect(request.headers["user-agent"]).toBe("Folio-ExecutionDriver/1.0");
    expect(request.headers["x-worker-credential"]).toBe("old-header-value");
    expect(request.headers["x-folio-signature-256"]).toBe(`sha256=${createHmac("sha256", signingSecret).update(request.body).digest("hex")}`);
    const { token, contextUrl, commentsUrl, deliverUrl } = envelope.callback as Record<"token" | "contextUrl" | "commentsUrl" | "deliverUrl", string>;
    expect((await worker.agent(contextUrl, token)).status).toBe(200);
    expect((await worker.agent(commentsUrl, token, { body: `echo ${token} ${new URL(url).pathname} ${signingSecret} old-header-value` })).status).toBe(201);
    expect((await worker.agent(deliverUrl, token, { summary: `done ${new URL(url).search} ${token}` })).status).toBe(200);
    request.response.writeHead(400).end();
    await worker.desk.bridge.drain();
    expect(worker.desk.store.runs.getStageRun(envelope.run.id)?.status).toBe("delivered");
    expect(worker.desk.store.tasks.getTask(taskId)?.workflow_state).toBe("completed");
    expect((await worker.agent(contextUrl, token)).status).toBe(401);
    const persisted = JSON.stringify([worker.desk.store.collaboration.listComments(taskId), worker.desk.store.runs.getStageRun(envelope.run.id)]);
    for (const secret of [token, signingSecret, url, "old-query", "old-header-value", "/work/private-stage-route"]) expect(persisted).not.toContain(secret);
    expect(worker.requests).toHaveLength(1);
  });
});

it.each([302, 401, 503])("adjudicates HTTP %i once and preserves credentials only for unknown outcomes", async (status) => {
  await withWorker(async (worker) => {
    const { connection } = await createTarget(worker);
    const taskId = await createTask(worker, connection.id);
    expect((await worker.human(`/tasks/${taskId}/start`, "POST", {})).status).toBe(200);
    const { envelope } = await capture(worker, 0);
    await vi.waitFor(() => {
      const run = worker.desk.store.runs.getStageRun(envelope.run.id);
      if (status === 503) expect(run?.unreconciled_nonce).toBeTruthy();
      else expect(run?.status).toBe("error");
    });
    await worker.restart();
    expect(worker.requests).toHaveLength(1);
    const { token, contextUrl, deliverUrl } = envelope.callback as Record<"token" | "contextUrl" | "deliverUrl", string>;
    expect((await worker.agent(contextUrl, token)).status).toBe(status === 503 ? 200 : 401);
    if (status === 503) {
      expect(worker.desk.store.runs.getStageRun(envelope.run.id)?.paseo_unreachable_at).toBeNull();
      expect((await worker.agent(deliverUrl, token, { summary: "late completion" })).status).toBe(200);
    } else expect(worker.desk.store.tasks.getTask(taskId)?.workflow_state).toBe("failed");
  }, { cannedStatus: status });
});

it.each([200, 401, 503])("accepts a run-token brief before HTTP %i without replacing the verdict or running clock", async (status) => {
  await withWorker(async (worker) => {
    const { connection } = await createTarget(worker);
    const taskId = await createTask(worker, connection.id);
    expect((await worker.human(`/tasks/${taskId}/start`, "POST", {})).status).toBe(200);
    const { request, envelope } = await capture(worker, 0);
    const { token, reviewBriefUrl } = envelope.callback as Record<"token" | "reviewBriefUrl", string>;
    const brief = { kind: "decision", title: "Approve result", bottomLine: "Work is complete", sections: [{ id: "s", heading: "Evidence", body: "Passed" }],
      decisions: [{ id: "decision", prompt: "Accept?", options: [{ id: "yes", label: "Accept" }, { id: "no", label: "Reject" }] }] };
    const rejected = await worker.agent(reviewBriefUrl, token, { ...brief, approvalEffect: "continue_stage" });
    expect(rejected.status).toBe(400);
    expect(worker.desk.store.reviewBriefs.listTaskBriefs(taskId)).toHaveLength(0);
    expect(worker.desk.store.runs.getStageRun(envelope.run.id)?.status).toBe("starting");
    const submitted = await worker.agent(reviewBriefUrl, token, { ...brief, approvalEffect: "complete_stage" });
    expect(submitted.status, await submitted.clone().text()).toBe(201);
    const { brief: accepted } = await submitted.json() as { brief: { id: string; taskStageId: string; latestRev: number } };
    const began = worker.desk.store.runs.getStageRun(envelope.run.id)?.active_running_since;
    request.response.writeHead(status, { "content-type": "application/json" }).end('{"externalRunId":"late-http-observation"}');
    await worker.desk.bridge.drain();
    const run = worker.desk.store.runs.getStageRun(envelope.run.id)!;
    expect(run.status).toBe("running");
    expect(run.active_running_since).toBeTruthy();
    expect(run.active_running_since).toBe(began);
    expect(run.unreconciled_nonce).toBeNull();
    const dispatch = JSON.parse(run.driver_dispatch_json!) as { observation?: { externalRunId: string; httpStatus: number } };
    expect(dispatch.observation).toEqual(status === 200 ? expect.objectContaining({ externalRunId: "late-http-observation", httpStatus: 200 }) : undefined);
    expect((await worker.human(`/tasks/${taskId}/briefs/${accepted.id}/decide`, "POST", { action: "approve",
      expectedStageId: run.task_stage_id, expectedRunId: run.id, expectedRev: 1, expectedStatus: "pending_review",
      choices: [{ decisionId: "decision", optionId: "yes" }] })).status).toBe(200);
    expect(worker.desk.store.tasks.getTask(taskId)?.workflow_state).toBe("completed");
  });
});

it("uses a single ping without a token and safely interpolates JSON template strings on a real dispatch", async () => {
  await withWorker(async (worker) => {
    const { connection } = await createTarget(worker, { payloadTemplate: { note: "{{stage.prompt}}", callback: "{{callback.deliverUrl}}", key: "{{callback.token}}" } });
    expect((await worker.human(`/connections/${connection.id}/test`, "POST", {})).status).toBe(200);
    expect(JSON.parse(worker.requests[0]!.body.toString("utf8"))).toMatchObject({ event: "driver.ping", target: { id: connection.id } });
    expect(worker.requests[0]!.body.toString("utf8")).not.toMatch(/folio_run_|callback/);
    const taskId = await createTask(worker, connection.id);
    expect((await worker.human(`/tasks/${taskId}/start`, "POST", {})).status).toBe(200);
    await vi.waitFor(() => expect(worker.requests).toHaveLength(2));
    const payload = JSON.parse(worker.requests[1]!.body.toString("utf8")) as { note: string; key: string; callback: string };
    expect(payload.note).toBe('Quote "these" instructions');
    expect((await worker.agent(payload.callback, payload.key, { summary: "ok" })).status).toBe(200);
  }, { cannedStatus: 204 });
});

it("blocks demo sends without resolving or connecting to an otherwise allowed origin", async () => {
  await withWorker(async (worker) => {
    const { connection } = await createTarget(worker);
    expect((await worker.human(`/connections/${connection.id}/test`, "POST", {})).status).toBe(403);
    const taskId = await createTask(worker, connection.id);
    expect((await worker.human(`/tasks/${taskId}/start`, "POST", {})).status).toBe(200);
    await vi.waitFor(() => expect(worker.desk.store.tasks.getTask(taskId)?.workflow_state).toBe("failed"));
    expect(worker.requests).toHaveLength(0);
  }, { demo: true });
});

it("retains the original credential generation after rotation and deletion until the run settles", async () => {
  await withWorker(async (worker) => {
    const { connection, signingSecret } = await createTarget(worker);
    const taskId = await createTask(worker, connection.id);
    expect((await worker.human(`/tasks/${taskId}/start`, "POST", {})).status).toBe(200);
    const { envelope } = await capture(worker, 0);
    await vi.waitFor(() => expect(worker.desk.store.runs.getStageRun(envelope.run.id)?.status).toBe("running"));
    const changed = await worker.human(`/connections/${connection.id}`, "PATCH", { configGeneration: 1, rotateSecret: true, url: `${worker.target}/next`, customHeaders: {} });
    expect(changed.status).toBe(200);
    expect((await worker.human(`/connections/${connection.id}`, "PATCH", { configGeneration: 1, rotateSecret: true })).status).toBe(409);
    expect((await worker.human(`/connections/${connection.id}`, "DELETE")).status).toBe(200);
    await worker.restart();
    expect(worker.requests).toHaveLength(1);
    const { token, deliverUrl } = envelope.callback as Record<"token" | "deliverUrl", string>;
    expect((await worker.agent(deliverUrl, token, { summary: `done old-header-value ${signingSecret} /work/private-stage-route?key=old-query` })).status).toBe(200);
    const run = worker.desk.store.runs.getStageRun(envelope.run.id);
    expect(run?.delivery_summary).toContain("[REDACTED]");
    for (const secret of [signingSecret, "old-header-value", "private-stage-route", "old-query"]) expect(run?.delivery_summary).not.toContain(secret);
    expect(worker.desk.secrets.getWebhookDriverGeneration(connection.id, 1)).toBeUndefined();
  }, { cannedStatus: 204 });
});

it.each(["before_rename", "before_sqlite_commit", "after_sqlite_commit"])("dispatches only the committed generation after restart at %s", async (window) => {
  await withWorker(async (worker) => {
    const { connection, signingSecret } = await createTarget(worker);
    const newSecret = ["fresh", "fixture", "signing", "secret"].join("-");
    const taskId = await createTask(worker, connection.id);
    const committed = window === "after_sqlite_commit";
    const collect = vi.spyOn(worker.desk.webhookDrivers, "collect").mockImplementationOnce(() => undefined);
    if (window === "before_rename") vi.spyOn(worker.desk.secrets, "stageWebhookDriverGeneration").mockImplementationOnce(() => { throw Error("injected storage failure"); });
    if (window === "before_sqlite_commit") vi.spyOn(worker.desk.store.connections, "updateConnection").mockImplementationOnce(() => { throw Error("injected commit failure"); });
    const response = await worker.human(`/connections/${connection.id}`, "PATCH", { configGeneration: 1, url: `${worker.target}/new-path`,
      signingSecret: newSecret, customHeaders: {}, payloadTemplate: { test: "new envelope" } });
    expect(response.status).toBe(committed ? 200 : 500);
    expect(collect).toHaveBeenCalledOnce();
    expect(Boolean(worker.desk.secrets.getWebhookDriverGeneration(connection.id, 2))).toBe(window !== "before_rename");
    await worker.restart();
    expect(worker.desk.secrets.getWebhookDriverGeneration(connection.id, committed ? 1 : 2)).toBeUndefined();
    expect((await worker.human(`/tasks/${taskId}/start`, "POST", {})).status).toBe(200);
    await vi.waitFor(() => expect(worker.requests).toHaveLength(1));
    const dispatch = worker.requests[0]!;
    expect(dispatch.path).toBe(committed ? "/new-path" : "/work/private-stage-route?key=old-query");
    expect(dispatch.headers["x-folio-signature-256"]).toBe(`sha256=${createHmac("sha256", committed ? newSecret : signingSecret).update(dispatch.body).digest("hex")}`);
    if (committed) expect(JSON.parse(dispatch.body.toString("utf8"))).toEqual({ test: "new envelope" });
  }, { cannedStatus: 204 });
});

it.each(["preconnect", "reset", "timeout", "http401", "http200"])("distinguishes the send phase from a received HTTP status: %s", async (scenario) => {
  const lookup: OutboundWebhookLookup | undefined = scenario === "preconnect" ? async () => {
    throw Object.assign(new Error("synthetic unresolvable host"), { code: "ENOTFOUND" });
  } : undefined;
  await withWorker(async (worker) => {
    const { connection } = await createTarget(worker, scenario === "preconnect" ? { url: "https://unresolvable.example.com/" } : {});
    const taskId = await createTask(worker, connection.id);
    expect((await worker.human(`/tasks/${taskId}/start`, "POST", {})).status).toBe(200);
    const run = worker.desk.store.runs.listStageRuns(taskId)[0]!;
    if (scenario !== "preconnect") {
      const { request } = await capture(worker, 0);
      if (scenario === "reset") request.response.destroy();
      else if (scenario === "http401" || scenario === "http200") {
        request.response.writeHead(scenario === "http401" ? 401 : 200, { "content-length": 99, "content-type": "application/json" });
        request.response.write("{", () => request.response.destroy());
      }
    }
    const expected = scenario === "preconnect" || scenario === "http401" ? "error" : scenario === "http200" ? "running" : "starting";
    await vi.waitFor(() => {
      const fresh = worker.desk.store.runs.getStageRun(run.id);
      expect(fresh?.status).toBe(expected);
      if (expected === "starting") expect(fresh?.unreconciled_nonce).toBeTruthy();
    });
    expect(worker.requests).toHaveLength(scenario === "preconnect" ? 0 : 1);
    expect(worker.desk.store.auth.activeRunTokens(run.id)).toHaveLength(expected === "error" ? 0 : 1);
  }, { lookup, timeoutMs: scenario === "timeout" ? 250 : 1500 });
});

it("recovers an armed attempt interrupted before any verdict without ever resending", async () => {
  await withWorker(async (worker) => {
    const { connection } = await createTarget(worker);
    const taskId = await createTask(worker, connection.id);
    expect((await worker.human(`/tasks/${taskId}/start`, "POST", {})).status).toBe(200);
    const { envelope } = await capture(worker, 0);
    const waiting = worker.desk.store.runs.getStageRun(envelope.run.id)!;
    expect(waiting.spawn_nonce).toBeTruthy();
    expect(waiting.unreconciled_nonce).toBeNull();
    expect(JSON.parse(waiting.driver_dispatch_json!)).not.toHaveProperty("verdict");
    await worker.restart();
    const recovered = worker.desk.store.runs.getStageRun(envelope.run.id)!;
    expect(recovered.unreconciled_nonce).toBe(waiting.spawn_nonce);
    expect(recovered.paseo_unreachable_at).toBeNull();
    const { token, deliverUrl } = envelope.callback as Record<"token" | "deliverUrl", string>;
    expect((await worker.agent(deliverUrl, token, { summary: "Recovered callback" })).status).toBe(200);
    expect(worker.requests).toHaveLength(1);
  });
});

it("starts a replacement only for a new rejected attempt, ignoring the first POST's late failure", async () => {
  await withWorker(async (worker) => {
    const { connection } = await createTarget(worker);
    const made = await worker.human("/templates", "POST", { name: "Webhook return path", stages: [
      { kind: "agent", name: "Produce", connectionId: connection.id, autoAdvance: true },
      { kind: "agent", name: "Check", connectionId: connection.id, autoAdvance: true, defaultRejectPosition: 0 },
    ] });
    expect(made.status).toBe(201);
    const { template } = await made.json() as { template: { id: string } };
    const createdTask = await worker.human("/tasks", "POST", { title: "Webhook return path", templateId: template.id });
    const { task } = await createdTask.json() as { task: { id: string } };
    expect((await worker.human(`/tasks/${task.id}/start`, "POST", {})).status).toBe(200);
    const first = await capture(worker, 0);
    expect((await worker.agent(first.envelope.callback.deliverUrl!, first.envelope.callback.token!, { summary: "Ready for check" })).status).toBe(200);
    first.request.response.writeHead(204).end();
    const second = await capture(worker, 1);
    const { token, rejectUrl, contextUrl } = second.envelope.callback as Record<"token" | "rejectUrl" | "contextUrl", string>;
    expect((await worker.agent(rejectUrl, token, { reason: "Try a fresh attempt" })).status).toBe(200);
    const replacement = await capture(worker, 2);
    second.request.response.writeHead(503).end();
    replacement.request.response.writeHead(204).end();
    await worker.desk.bridge.drain();
    expect(worker.requests).toHaveLength(3);
    expect(second.request.headers["x-folio-delivery"]).not.toBe(replacement.request.headers["x-folio-delivery"]);
    expect((await worker.agent(contextUrl, token)).status).toBe(401);
    expect(worker.desk.store.runs.listStageRuns(task.id).map((run) => run.status)).toEqual(["delivered", "rejected", "running"]);
  });
});

it("archives a preceding Paseo workspace after Webhook terminal delivery and invokes both lifecycle hooks", async () => {
  const session = new FakeSession();
  session.holdWaits = true;
  await withWorker(async (worker) => {
    const { connection: webhook } = await createTarget(worker);
    const created = await worker.human("/connections", "POST", { name: "Paseo fixture", url: "ws://127.0.0.1:6767/ws" });
    const { connection: paseo } = await created.json() as { connection: { id: string } };
    expect((await worker.human(`/connections/${paseo.id}/watch`, "POST", {})).status).toBe(200);
    const templates = await worker.human("/templates", "POST", { name: "Mixed execution", catalogConnectionId: paseo.id,
      archiveAgentOnStageDeliver: true, archiveWorkspaceOnWorkflowComplete: true, stages: [
        { name: "Paseo worktree", kind: "agent", connectionId: paseo.id, cwd: "/repo", provider: "codex/gpt", isolateWorkspace: true, autoAdvance: true },
        { name: "Webhook terminal", kind: "agent", connectionId: webhook.id, autoAdvance: true },
      ],
    });
    expect(templates.status).toBe(201);
    const { template } = await templates.json() as { template: { id: string } };
    const createdTask = await worker.human("/tasks", "POST", { title: "Mixed workflow", templateId: template.id, worktreeEnabled: true });
    const { task } = await createdTask.json() as { task: { id: string } };
    expect((await worker.human(`/tasks/${task.id}/start`, "POST", {})).status).toBe(200);
    await vi.waitFor(() => expect(worker.desk.store.runs.listStageRuns(task.id)[0]?.status).toBe("running"));
    const firstRun = worker.desk.store.runs.listStageRuns(task.id)[0]!;
    const webhookTerminal = vi.spyOn(worker.desk.engine.driver("webhook"), "onWorkflowTerminal");
    const token = session.creates[0]?.options.env?.FOLIO_TOKEN;
    expect(token).toBeTruthy();
    expect((await worker.agent(`${site}/api/agent/v1/tasks/${task.id}/deliver`, token!, { summary: "Paseo step complete" })).status).toBe(200);
    const { envelope } = await capture(worker, 0);
    expect((await worker.agent(envelope.callback.deliverUrl!, envelope.callback.token!, { summary: "Webhook complete" })).status).toBe(200);
    await worker.desk.bridge.drain();
    expect(worker.desk.store.tasks.getTask(task.id)?.workflow_state).toBe("completed");
    expect(session.archivedWorkspaces).toEqual([firstRun.paseo_workspace_id]);
    expect(webhookTerminal).toHaveBeenCalledWith({ taskId: task.id, outcome: "completed" }, expect.any(Function));
    expect(session.creates).toHaveLength(1);
  }, { session, cannedStatus: 204 });
});

it("fails closed before arming if the committed credential snapshot is absent", async () => {
  await withWorker(async (worker) => {
    const { connection } = await createTarget(worker);
    const taskId = await createTask(worker, connection.id);
    worker.desk.secrets.reconcileWebhookDrivers(new Map());
    expect((await worker.human(`/tasks/${taskId}/start`, "POST", {})).status).toBe(200);
    const run = worker.desk.store.runs.listStageRuns(taskId)[0]!;
    await vi.waitFor(() => expect(worker.desk.store.runs.getStageRun(run.id)?.status).toBe("error"));
    expect(worker.requests).toHaveLength(0);
    expect(worker.desk.store.runs.getStageRun(run.id)?.spawn_nonce).toBeNull();
    expect(worker.desk.store.auth.activeRunTokens(run.id)).toHaveLength(0);
  });
});

it("preserves no-text settlement when the armed generation is missing, but rejects diagnostic text", async () => {
  await withWorker(async (worker) => {
    const { connection } = await createTarget(worker);
    const taskId = await createTask(worker, connection.id);
    expect((await worker.human(`/tasks/${taskId}/start`, "POST", {})).status).toBe(200);
    const { envelope } = await capture(worker, 0);
    worker.desk.secrets.reconcileWebhookDrivers(new Map());
    const { token, deliverUrl } = envelope.callback as Record<"token" | "deliverUrl", string>;
    const failed = await worker.agent(deliverUrl, token, { summary: "diagnostic text" });
    expect(failed.status).toBe(409);
    expect(await failed.json()).toMatchObject({ error: { code: "webhook_credentials_missing" } });
    expect((await worker.agent(deliverUrl, token, {})).status).toBe(200);
    expect(worker.desk.store.tasks.getTask(taskId)?.workflow_state).toBe("completed");
  }, { cannedStatus: 204 });
});

it("a short execution header cannot mutate a task.terminal event and strand another run", async () => {
  await withWorker(async (worker) => {
    const { connection } = await createTarget(worker, { customHeaders: { "x-mode": "on", "x-terminal": "done" } });
    const waiter = await createTask(worker, connection.id);
    const created = await worker.human("/tasks", "POST", { title: "Independent human task" });
    const { task: target } = await created.json() as { task: { id: string } };
    expect((await worker.human(`/tasks/${waiter}/start`, "POST", {})).status).toBe(200);
    const { envelope } = await capture(worker, 0);
    await vi.waitFor(() => expect(worker.desk.store.runs.getStageRun(envelope.run.id)?.status).toBe("running"));
    const waiting = await worker.agent(`${site}/api/agent/v1/tasks/${waiter}/stage-wait`, envelope.callback.token!, {
      conditions: [{ eventType: "task.terminal", targetTaskId: target.id }],
    });
    expect(waiting.status).toBe(200);
    expect(await waiting.json()).toMatchObject({ waited: true });
    expect((await worker.human(`/tasks/${target.id}`, "PATCH", { status: "awaiting_review" })).status).toBe(200);
    expect((await worker.human(`/tasks/${target.id}/accept`, "POST", { expectedRunId: null })).status).toBe(200);
    expect(worker.desk.store.workflow.getLatestTaskEventPayload(target.id, "task.status_changed")).toMatchObject({ to: "done" });
    await vi.waitFor(() => expect(worker.requests).toHaveLength(2));
    expect(worker.desk.store.runs.listStageRuns(waiter).map((run) => run.id)).not.toEqual([envelope.run.id]);
  }, { cannedStatus: 204 });
});

it("does not store credentials supplied as callback metadata, including over MCP", async () => {
  await withWorker(async (worker) => {
    const { connection } = await createTarget(worker);
    const taskId = await createTask(worker, connection.id);
    expect((await worker.human(`/tasks/${taskId}/start`, "POST", {})).status).toBe(200);
    const { envelope } = await capture(worker, 0);
    const token = envelope.callback.token!;
    expect((await worker.agent(envelope.callback.commentsUrl!, token, { body: "Note", idempotencyKey: "old-header-value" })).status).toBe(400);
    const mcp = await callMcp(worker, envelope, "add_comment", { body: "MCP echo: old-header-value and /work/private-stage-route?key=old-query" });
    expect(mcp.status).toBe(200);
    const result = await mcp.json() as { result: { content: Array<{ type: string; text: string }> } };
    expect(JSON.parse(result.result.content[0]!.text)).toMatchObject({ comment: { body: "MCP echo: [REDACTED] and [REDACTED]" } });
    const badBrief = await worker.agent(envelope.callback.reviewBriefUrl!, token, { title: "Review", approvalEffect: "complete_stage", bottomLine: "Done",
      sections: [{ id: "old-header-value", heading: "Section", body: "Details" }],
    });
    expect(badBrief.status).toBe(400);
    const multipart = new FormData();
    multipart.append("file", new Blob(["fixture file\n"], { type: "text/plain" }), "old-header-value.txt");
    const upload = await worker.desk.app.request(`${site}/api/agent/v1/tasks/${taskId}/attachments`, {
      method: "POST", headers: { authorization: `Bearer ${token}` }, body: multipart,
    });
    expect(upload.status).toBe(201);
    const response = await upload.text();
    expect(response).not.toContain("old-header-value");
    expect(JSON.stringify(worker.desk.store.collaboration.listComments(taskId))).not.toMatch(/old-header-value|private-stage-route|old-query/);
    expect(worker.desk.store.collaboration.listComments(taskId)).toHaveLength(1);
    expect(worker.desk.store.reviewBriefs.listTaskBriefs(taskId)).toHaveLength(0);
  }, { cannedStatus: 204 });
});

it.each(["rest", "mcp"])("protects privileged dispatch writes through %s after a generation rotation", async (surface) => {
  await withWorker(async (worker) => {
    const { connection } = await createTarget(worker);
    const taskId = await createTask(worker, connection.id, { allowAgentDispatch: true });
    expect((await worker.human(`/tasks/${taskId}/start`, "POST", {})).status).toBe(200);
    const { envelope } = await capture(worker, 0);
    expect((await worker.human(`/connections/${connection.id}`, "PATCH", { configGeneration: 1, rotateSecret: true, customHeaders: {}, url: `${worker.target}/new` })).status).toBe(200);
    const input = { action: "complete", reason: "Confirmed at /work/private-stage-route?key=old-query", summary: "Complete old-header-value" };
    const response = surface === "rest"
      ? await worker.agent(`${site}/api/agent/v1/tasks/${taskId}/dispatch`, envelope.callback.token!, input)
      : await callMcp(worker, envelope, "dispatch_task", input);
    expect(response.status, await response.clone().text()).toBe(200);
    const raw = JSON.stringify(worker.desk.store.runs.getStageRun(envelope.run.id));
    expect(raw).toContain("[REDACTED]");
    expect(raw).not.toMatch(/old-header-value|private-stage-route|old-query/);
    expect(worker.desk.store.tasks.getTask(taskId)?.workflow_state).toBe("completed");
  }, { cannedStatus: 204 });
});

it("rejects a preserved old credential in workflow-patch model configuration and fails closed after loss", async () => {
  await withWorker(async (worker) => {
    const { connection } = await createTarget(worker, { customHeaders: { "x-fixture-secret": "old-header-value", "x-mode": "on" } });
    const taskId = await createTask(worker, connection.id, { allowAgentEditFutureStages: true });
    expect((await worker.human(`/tasks/${taskId}/start`, "POST", {})).status).toBe(200);
    const { envelope } = await capture(worker, 0);
    expect((await worker.human(`/connections/${connection.id}`, "PATCH", { configGeneration: 1, customHeaders: {} })).status).toBe(200);
    const patchUrl = `${site}/api/agent/v1/tasks/${taskId}/workflow/patch`;
    const run = worker.desk.store.runs.getStageRun(envelope.run.id)!;
    const makePatch = (at: number, provider: string) => ({ expectedRunId: run.id, expectedStageId: run.task_stage_id, reason: "Add a stage", ops: [{ op: "insert_stage", at,
      stage: { kind: "agent", name: `Follow-up ${at}`, connectionId: connection.id, modelCandidates: [{ provider }] } }] });
    const control = await worker.agent(patchUrl, envelope.callback.token!, makePatch(1, "codex/safe-model"));
    expect(control.status, await control.clone().text()).toBe(200);
    const patch = makePatch(2, "codex/old-header-value");
    const response = await worker.agent(patchUrl, envelope.callback.token!, patch);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "bad_field", message: "This field must not contain credentials: identifier or reference." } });
    worker.desk.secrets.reconcileWebhookDrivers(new Map());
    const missing = await worker.agent(patchUrl, envelope.callback.token!, patch);
    expect(missing.status).toBe(409);
    expect(await missing.json()).toMatchObject({ error: { code: "webhook_credentials_missing" } });
    expect(worker.desk.store.workflow.listTaskStages(taskId)).toHaveLength(2);
  }, { cannedStatus: 204 });
});

it("uses the frozen generation before storing a setup proposal's template plan", async () => {
  await withWorker(async (worker) => {
    const { connection } = await createTarget(worker);
    await createTarget(worker, { name: "Unrelated target", customHeaders: { "x-mode": "on" } });
    const taskId = await createTask(worker, connection.id, { allowAgentSubmitSetupProposal: true });
    expect((await worker.human(`/tasks/${taskId}/start`, "POST", {})).status).toBe(200);
    const { envelope } = await capture(worker, 0);
    expect((await worker.human(`/connections/${connection.id}`, "PATCH", { configGeneration: 1, customHeaders: {}, url: `${worker.target}/new` })).status).toBe(200);
    const path = `${site}/api/agent/v1/tasks/${taskId}/setup-proposal`;
    const request = { summary: "Connection plan old-header-value", templates: [{ key: "workflow", name: "Plan old-header-value",
      stages: [{ kind: "agent", name: "External", connectionId: connection.id, promptTemplate: "Echo /work/private-stage-route?key=old-query" }],
    }] };
    const posted = await worker.agent(path, envelope.callback.token!, request);
    expect(posted.status, await posted.clone().text()).toBe(201);
    expect(await posted.json()).toMatchObject({ setupProposal: { summary: "Connection plan [REDACTED]" } });
    const stored = worker.desk.store.setupProposals.latestSetupProposal(taskId)!;
    expect(stored.summary).toBe("Connection plan [REDACTED]");
    const raw = stored.payload_json;
    expect(raw).toContain("[REDACTED]");
    expect(raw).not.toMatch(/old-header-value|private-stage-route|old-query/);
  }, { cannedStatus: 204 });
});

it("rejects unsigned management writes and blocked targets without invoking a worker", async () => {
  await withWorker(async (worker) => {
    const body = { driverType: "webhook", name: "Unsafe target", url: "http://blocked.example.com/worker" };
    expect((await worker.human("/connections", "POST", body)).status).toBe(400);
    expect((await worker.human("/connections", "POST", { ...body, url: "https://169.254.169.254/worker" })).status).toBe(400);
    expect((await worker.human("/connections", "POST", { ...body, url: `${site}/worker` })).status).toBe(400);
    const admin = await worker.human("/tokens", "POST", { name: "Execution admin fixture" });
    const { secret } = await admin.json() as { secret: string };
    expect((await worker.agent(`${site}/api/connections`, secret, { ...body, url: `${worker.target}/worker` })).status).toBe(401);
    expect(worker.requests).toHaveLength(0);
  });
});

it("commits exactly one simultaneous edit for a generation and pings the winner's configuration", async () => {
  await withWorker(async (worker) => {
    const { connection } = await createTarget(worker);
    const [a, b] = await Promise.all(["a", "b"].map((ending) => worker.human(`/connections/${connection.id}`, "PATCH", {
      configGeneration: 1, url: `${worker.target}/${ending}`, rotateSecret: true, customHeaders: { "x-fixture-variant": ending },
    })));
    expect([a!.status, b!.status].sort()).toEqual([200, 409]);
    const winner = a!.ok ? "a" : "b";
    const { signingSecret } = await (a!.ok ? a! : b!).json() as { signingSecret: string };
    expect((await worker.human(`/connections/${connection.id}/test`, "POST", {})).status).toBe(200);
    const ping = worker.requests[0]!;
    expect(ping.path).toBe(`/${winner}`);
    expect(ping.headers["x-fixture-variant"]).toBe(winner);
    expect(ping.headers["x-folio-signature-256"]).toBe(`sha256=${createHmac("sha256", signingSecret).update(ping.body).digest("hex")}`);
  }, { cannedStatus: 204 });
});

it("does not publish a webhook acceptance when the review brief transaction rolls back", async () => {
  await withWorker(async (worker) => {
    const { connection } = await createTarget(worker);
    const taskId = await createTask(worker, connection.id);
    expect((await worker.human(`/tasks/${taskId}/start`, "POST", {})).status).toBe(200);
    const { request, envelope } = await capture(worker, 0);
    vi.spyOn(worker.desk.store.reviewBriefs, "insertRevision").mockImplementationOnce(() => { throw Error("injected revision failure"); });
    const response = await worker.agent(envelope.callback.reviewBriefUrl!, envelope.callback.token!, { approvalEffect: "complete_stage",
      title: "Candidate review", bottomLine: "Ready", sections: [{ heading: "Proof", body: "Details" }],
    });
    expect(response.status).toBe(500);
    expect(worker.desk.store.reviewBriefs.listTaskBriefs(taskId)).toHaveLength(0);
    const run = worker.desk.store.runs.getStageRun(envelope.run.id)!;
    expect(run.status).toBe("starting");
    expect(run.active_running_since).toBeNull();
    request.response.writeHead(204).end();
    await worker.desk.bridge.drain();
    expect(worker.desk.store.runs.getStageRun(envelope.run.id)?.status).toBe("running");
  });
});

it("accepts a late authenticated brief after the freed run slot was allocated elsewhere", async () => {
  await withWorker(async (worker) => {
    const { connection } = await createTarget(worker);
    upsertResourcePool(worker.desk.store, { name: "Execution slots", scope: "host", targetId: connection.id, capacity: 3, release: "run" });
    const holder = await createTask(worker, connection.id, { hostWeight: 3 });
    const templateId = worker.desk.store.tasks.getTask(holder)!.template_id;
    const queued = await worker.human("/tasks", "POST", { title: "Second in pool", templateId });
    const { task } = await queued.json() as { task: { id: string } };
    expect((await worker.human(`/tasks/${holder}/start`, "POST", {})).status).toBe(200);
    const first = await capture(worker, 0);
    expect((await worker.human(`/tasks/${task.id}/start`, "POST", {})).status).toBe(200);
    expect(worker.desk.store.tasks.getTask(task.id)?.workflow_state).toBe("waiting_slot");
    first.request.response.writeHead(503).end();
    const second = await capture(worker, 1);
    second.request.response.writeHead(204).end();
    await worker.desk.bridge.drain();
    const late = await worker.agent(first.envelope.callback.reviewBriefUrl!, first.envelope.callback.token!, { approvalEffect: "complete_stage",
      bottomLine: "External work did happen", sections: [{ heading: "Output", body: "The original request was accepted." }],
    });
    expect(late.status).toBe(201);
    expect(worker.desk.store.runs.getStageRun(first.envelope.run.id)?.status).toBe("running");
    expect(worker.desk.store.runs.getStageRun(second.envelope.run.id)?.status).toBe("running");
    expect(worker.requests).toHaveLength(2);
  });
});

it("escalates an accepted Webhook run by its clock without exposing a Paseo diagnostic", async () => {
  await withWorker(async (worker) => {
    const { connection } = await createTarget(worker);
    const taskId = await createTask(worker, connection.id, { timeoutSeconds: 60 });
    expect((await worker.human(`/tasks/${taskId}/start`, "POST", {})).status).toBe(200);
    const { envelope } = await capture(worker, 0);
    await worker.desk.bridge.drain();
    const run = worker.desk.store.runs.getStageRun(envelope.run.id)!;
    expect(run.active_running_since).toBeTruthy();
    await worker.desk.engine.processDueTimers(new Date(Date.parse(run.active_running_since!) + 65000));
    expect(worker.desk.store.runs.getStageRun(run.id)?.timeout_escalated_at).toBeTruthy();
    const diagnosed = await worker.human(`/tasks/${taskId}/stages/${run.task_stage_id}/timeout/diagnostics?runId=${run.id}`);
    expect(diagnosed.status).toBe(200);
    expect(await diagnosed.json()).toEqual({ available: false, reason: "unsupported", diagnostic: null });
  }, { cannedStatus: 204 });
});
