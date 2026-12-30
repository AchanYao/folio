import { expect, it, vi } from "vitest";
import { SHARE_HEADER } from "../shared/share-link.js";
import { buildTaskProgressSnapshot, buildWatchNotificationMessage } from "../server/domain/session-watch-messages.js";
import { FakeSession } from "./helpers.js";
import { callMcp, capture, createTarget, createTask, site, withWorker } from "./execution-webhook-fixture.js";

it("redacts retained target credentials in another Webhook run, ordinary Paseo output, events, and read projections", async () => {
  const session = new FakeSession();
  session.holdWaits = true;
  await withWorker(async (worker) => {
    const supplied = ["fixture", "signing", "secret", "alpha"].join("-");
    const a = await createTarget(worker, { signingSecret: supplied,
      customHeaders: { "x-fixture-secret": "old-header-value", "x-event": "stage", "x-equals": "=", "x-slash": "/", "x-dash": "-" } });
    const subscribed = await worker.human("/outbound-webhooks", "POST", { name: "Notification fixture", url: `${worker.target}/notify`, eventTypes: ["stage.delivered"] });
    expect(subscribed.status).toBe(201);
    await worker.desk.start();
    const firstTask = await createTask(worker, a.connection.id);
    expect((await worker.human(`/tasks/${firstTask}/start`, "POST", {})).status).toBe(200);
    await capture(worker, 0);
    expect((await worker.human(`/connections/${a.connection.id}`, "PATCH", {
      configGeneration: 1, url: `${worker.target}/new-a`, customHeaders: {}, rotateSecret: true,
    })).status).toBe(200);
    const b = await createTarget(worker, { url: `${worker.target}/independent`, customHeaders: {} });
    const secondTask = await createTask(worker, b.connection.id);
    expect((await worker.human(`/tasks/${secondTask}/start`, "POST", {})).status).toBe(200);
    const { envelope } = await capture(worker, 1);
    const sensitive = [a.url, supplied, "old-header-value"];
    const carrierOnly = ["carrier", "only", "fixture"].join("-");
    const echo = `Receiver output: ${sensitive.join(" | ")} | password=${carrierOnly}`;
    const assertSafe = (value: unknown) => {
      const serialized = typeof value === "string" ? value : JSON.stringify(value);
      for (const secret of sensitive) expect(serialized).not.toContain(secret);
      expect(serialized).not.toContain(carrierOnly);
      expect(serialized).toContain("Receiver output: [REDACTED] | [REDACTED] | [REDACTED]");
    };
    expect((await worker.agent(envelope.callback.commentsUrl!, envelope.callback.token!, { body: echo })).status).toBe(201);
    assertSafe(worker.desk.store.collaboration.listComments(secondTask));
    expect((await worker.human(`/tasks/${secondTask}/comments`, "POST", { body: echo })).status).toBe(201);
    const shared = await worker.human(`/tasks/${secondTask}/shares`, "POST", { preset: "1d", includeComments: true });
    expect(shared.status).toBe(201);
    const { token: shareToken } = await shared.json() as { token: string };
    const share = await worker.desk.app.request(`${site}/api/share`, { headers: { [SHARE_HEADER]: shareToken } });
    expect(share.status).toBe(200);
    assertSafe(await share.text());
    const read = await worker.agent(envelope.callback.commentsUrl!, envelope.callback.token!);
    expect(read.status).toBe(200);
    assertSafe(await read.text());

    const host = await worker.human("/connections", "POST", { name: "Paseo fixture", url: "ws://127.0.0.1:6767/ws" });
    expect(host.status).toBe(201);
    const { connection } = await host.json() as { connection: { id: string } };
    expect((await worker.human(`/connections/${connection.id}/watch`, "POST", {})).status).toBe(200);
    const made = await worker.human("/templates", "POST", { name: "Paseo probe", catalogConnectionId: connection.id,
      stages: [{ kind: "agent", name: "Observe", connectionId: connection.id, cwd: "/repo", provider: "codex/gpt", autoAdvance: true }] });
    expect(made.status).toBe(201);
    const { template } = await made.json() as { template: { id: string } };
    const taskResponse = await worker.human("/tasks", "POST", { title: "Paseo probe", templateId: template.id });
    const { task } = await taskResponse.json() as { task: { id: string } };
    const sourceId = "src_fixture-a";
    worker.desk.store.db.prepare("UPDATE tasks SET external_source_id = ?, external_url = ? WHERE id = ?").run(sourceId, a.url, task.id);
    expect((await worker.human(`/tasks/${task.id}/start`, "POST", {})).status).toBe(200);
    const run = worker.desk.store.runs.listStageRuns(task.id)[0]!;
    const token = session.creates[0]?.options.env?.FOLIO_TOKEN;
    expect(token).toBeTruthy();
    expect((await worker.agent(`${site}/api/agent/v1/tasks/${task.id}/deliver`, token!, { summary: echo })).status).toBe(200);
    // Events are redacted before storage, not just when read via HTTP.
    const logs = worker.desk.store.db.prepare("SELECT payload_json FROM task_events WHERE task_id = ? AND type = 'stage.delivered'").pluck().all(task.id);
    expect(logs).toHaveLength(1);
    assertSafe(logs[0]);
    await vi.waitFor(() => {
      const outbound = worker.requests.find((request) => request.path === "/notify");
      expect(outbound).toBeDefined();
      expect(outbound!.headers["x-folio-event"]).toBe("stage.delivered");
      expect(JSON.parse(outbound!.body.toString("utf8"))).toMatchObject({ eventType: "stage.delivered", task: { id: task.id, stageRunId: run.id, external: { sourceId, url: "[REDACTED]" } } });
      assertSafe(outbound!.body.toString("utf8"));
    });
    const paseoshare = await worker.human(`/tasks/${task.id}/shares`, "POST", { preset: "1d", includeWorkflow: true });
    const { token: paseoshareToken } = await paseoshare.json() as { token: string };
    assertSafe(await (await worker.desk.app.request(`${site}/api/share`, { headers: { [SHARE_HEADER]: paseoshareToken } })).text());
    expect(worker.desk.store.runs.getStageRun(run.id)?.status).toBe("delivered");
    const store = worker.desk.store;
    const secrets = store.knownSecrets();
    const { progress } = buildTaskProgressSnapshot(store, store.tasks.getTask(task.id)!, site, secrets);
    const reminder = buildWatchNotificationMessage({ kind: "completed", progress, knownSecrets: secrets });
    expect(reminder).toContain(`直达入口：${site}/tasks/${task.id}`);
    assertSafe(reminder);
  }, { session, cannedStatus: 204, passwordProtected: true });
});

it("rejects embedded short credentials in callback metadata and object keys before parsing or writing", async () => {
  await withWorker(async (worker) => {
    const short = ["98", "76", "54"].join("");
    const { connection } = await createTarget(worker, { url: `${worker.target}/bot/v1?k=abc12`,
      customHeaders: { "x-fixture-pin": short, "x-fixture-mode": "on", "x-ref": "run_", "x-key": "options" } });
    const taskId = await createTask(worker, connection.id, { allowAgentEditFutureStages: true, allowAgentSubmitSetupProposal: true });
    expect((await worker.human(`/tasks/${taskId}/start`, "POST", {})).status).toBe(200);
    const { envelope } = await capture(worker, 0);
    const run = worker.desk.store.runs.getStageRun(envelope.run.id)!;
    expect((await worker.human(`/connections/${connection.id}`, "PATCH", { configGeneration: 1, url: `${worker.target}/new`, customHeaders: {} })).status).toBe(200);
    const token = envelope.callback.token!;
    const patchUrl = `${site}/api/agent/v1/tasks/${taskId}/workflow/patch`;
    const wrapPatch = (ops: unknown[]) => ({ expectedRunId: run.id, expectedStageId: run.task_stage_id, reason: "Add follow-ups", ops });
    const ok = await worker.agent(patchUrl, token, wrapPatch([{ op: "insert_stage", at: 1, stage: { kind: "agent", name: "Follow-up", connectionId: connection.id } }]));
    expect(ok.status, await ok.clone().text()).toBe(200); // The persisted con_… reference contains "on".
    const next = worker.desk.store.workflow.listTaskStages(taskId)[1]!;
    const patch = (fields: Record<string, unknown>) => wrapPatch([{ op: "update_stage", stageId: next.id, fields }]);
    for (const fields of [{ cwd: `/tmp/${short}` }, { cwd: `/tmp/[${short}]` }, { provider: `openai/${short}` }, { modeId: `m-${short}` },
      { cwd: "/tmp/bot/v1/input" }, { modeId: "mode:k=abc12" }, { [`unknown_${short}`]: false }, { options: false }]) {
      const response = await worker.agent(patchUrl, token, patch(fields));
      expect(response.status).toBe(400);
      const raw = await response.text();
      expect(raw).toContain("must not contain credentials");
      expect(raw).not.toContain(short);
      expect(raw).not.toContain("options");
    }
    const mcp = await callMcp(worker, envelope, "add_comment", { body: "Must not be saved", idempotencyKey: `meta-[${short}]` });
    const mcpBody = await mcp.text();
    expect(mcpBody).toContain("must not contain credentials");
    expect(mcpBody).not.toContain(short);
    const ref = await worker.agent(envelope.callback.commentsUrl!, token, { body: "Valid reference", refs: [{ kind: "stage_run", id: run.id }], imageAnnotations: [] });
    expect(ref.status, await ref.clone().text()).toBe(201);
    expect(await ref.json()).toMatchObject({ comment: { refs: [{ kind: "stage_run", id: run.id }] } });
    const proposalPath = `${site}/api/agent/v1/tasks/${taskId}/setup-proposal`;
    for (const extras of [{ options: false }, { metadata: { options: false } }, { cwd: { options: false } }]) {
      const proposal = await worker.agent(proposalPath, token, { templates: [{ key: "next", name: "Worker next",
        stages: [{ name: "External", kind: "agent", connectionId: connection.id, ...extras }],
      }] });
      expect(proposal.status, await proposal.clone().text()).toBe(400);
      expect(await proposal.text()).not.toContain("options");
    }
    expect(worker.desk.store.setupProposals.latestSetupProposal(taskId)).toBeNull();
    const brief = { approvalEffect: "complete_stage", title: "Review", bottomLine: "Ready", sections: [{ id: `s_${short}`, heading: "Proof", body: "Details" }] };
    for (const [endpoint, body] of [[envelope.callback.reviewBriefUrl!, brief], [envelope.callback.deliverUrl!, { brief }]] as const) {
      const response = await worker.agent(endpoint, token, body);
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain(short);
    }
    expect(worker.desk.store.collaboration.listComments(taskId).every((item) => !item.body.includes(short))).toBe(true);
    expect(worker.desk.store.reviewBriefs.listTaskBriefs(taskId)).toHaveLength(0);
    expect(worker.desk.store.workflow.getTaskStage(next.id)).toEqual(next);
    worker.desk.secrets.reconcileWebhookDrivers(new Map());
    const missing = await worker.agent(patchUrl, token, patch({ [`unknown_${short}`]: false }));
    expect(missing.status).toBe(409);
    expect(await missing.text()).not.toContain(short);
    expect((await worker.agent(envelope.callback.deliverUrl!, token, {})).status).toBe(200);
  }, { cannedStatus: 204 });
});

it("redacts bracketed short credentials before persisting worker receipt metadata", async () => {
  await withWorker(async (worker) => {
    const short = ["98", "76", "54"].join("");
    const { connection } = await createTarget(worker, { customHeaders: { "x-fixture-pin": short } });
    const taskId = await createTask(worker, connection.id);
    expect((await worker.human(`/tasks/${taskId}/start`, "POST", {})).status).toBe(200);
    const { request, envelope } = await capture(worker, 0);
    request.response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ externalRunId: `worker-[${short}]` }));
    await worker.desk.bridge.drain();
    const run = worker.desk.store.runs.getStageRun(envelope.run.id)!;
    expect(run.status).toBe("running");
    expect(run.driver_dispatch_json).not.toContain(short);
    expect(JSON.parse(run.driver_dispatch_json!)).toMatchObject({ verdict: { state: "accepted", externalRunId: "worker-[[REDACTED]]" } });
  });
});

it.each([false, true])("rejects isolated Webhook patches with worktreeEnabled=%s across REST, MCP, custom start and a paused current stage", async (worktreeEnabled) => {
  await withWorker(async (worker) => {
    const { connection } = await createTarget(worker);
    const projectResponse = await worker.human("/projects", "POST", { name: "Execution fixture", defaultConnectionId: connection.id, worktreeEnabled });
    expect(projectResponse.status).toBe(201);
    const { project } = await projectResponse.json() as { project: { id: string } };
    const templateResponse = await worker.human("/templates", "POST", { name: "Isolation fixture", stages: [
      { kind: "agent", name: "Current", connectionId: connection.id, autoAdvance: false, allowAgentEditFutureStages: true },
      { kind: "agent", name: "Future", connectionId: connection.id },
    ] });
    expect(templateResponse.status).toBe(201);
    const { template } = await templateResponse.json() as { template: { id: string; stages: { id: string }[] } };
    const create = async (title: string) => {
      const response = await worker.human("/tasks", "POST", { title, projectId: project.id, templateId: template.id, worktreeEnabled });
      expect(response.status).toBe(201);
      return (await response.json() as { task: { id: string } }).task.id;
    };
    const taskId = await create("Live patch check");
    expect((await worker.human(`/tasks/${taskId}/start`, "POST", {})).status).toBe(200);
    const { envelope } = await capture(worker, 0);
    const [current, future] = worker.desk.store.workflow.listTaskStages(taskId);
    const ops = [{ op: "update_stage", stageId: future!.id, fields: { isolateWorkspace: true } }];
    const patch = { expectedStageId: current!.id, expectedRunId: envelope.run.id, reason: "Isolate the worker", ops };
    const response = await worker.agent(`${site}/api/agent/v1/tasks/${taskId}/workflow/patch`, envelope.callback.token!, patch);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "bad_isolation" } });
    const mcp = await callMcp(worker, envelope, "patch_task_workflow", patch);
    const { result } = await mcp.json() as { result: { isError: boolean; content: { text: string }[] } };
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ status: 400, code: "bad_isolation" });
    expect(worker.desk.store.workflow.getTaskStage(future!.id)?.isolate_workspace).toBe(0);
    expect(worker.desk.store.tasks.getTask(taskId)?.template_id).toBe(template.id);
    expect(worker.desk.store.tasks.getTask(taskId)?.current_run_id).toBe(envelope.run.id);

    const sibling = await create("Custom start check");
    const admin = await worker.human("/tokens", "POST", { name: "Custom start fixture" });
    expect(admin.status).toBe(201);
    const { secret } = await admin.json() as { secret: string };
    const start = await worker.agent(`${site}/api/agent/v1/tasks/${sibling}/start`, secret, { stagePatches: [
      { op: "update_stage", stageId: template.stages[1]!.id, fields: { isolateWorkspace: true } },
    ] });
    expect(start.status).toBe(400);
    expect(await start.json()).toMatchObject({ error: { code: "bad_isolation" } });
    expect(worker.desk.store.runs.listStageRuns(sibling)).toHaveLength(0);
    expect(worker.requests).toHaveLength(1);
    // The active run's token remains usable after both rejected patch requests.
    expect((await worker.agent(envelope.callback.contextUrl!, envelope.callback.token!)).status).toBe(200);
    expect((await worker.agent(envelope.callback.deliverUrl!, envelope.callback.token!, { summary: "Pause for approval" })).status).toBe(200);
    const paused = worker.desk.store.tasks.getTask(taskId)!;
    expect(paused.current_stage_id).toBe(current!.id);
    const rejected = await worker.agent(`${site}/api/agent/v1/tasks/${taskId}/workflow/patch`, secret, {
      expectedStageId: paused.current_stage_id, expectedRunId: paused.current_run_id, reason: "Retarget after review", ops: [
        { op: "update_stage", stageId: current!.id, fields: { isolateWorkspace: true } },
      ],
    });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ error: { code: "bad_isolation" } });
    expect(worker.desk.store.workflow.getTaskStage(current!.id)).toMatchObject({ status: "delivered", isolate_workspace: 0 });
  }, { cannedStatus: 204 });
});

it("does not reinterpret a delivered isolated Paseo stage using a later project Webhook default", async () => {
  const session = new FakeSession();
  session.holdWaits = true;
  await withWorker(async (worker) => {
    const { connection: hook } = await createTarget(worker);
    const host = await worker.human("/connections", "POST", { name: "Worktree owner", url: "ws://127.0.0.1:6767/ws" });
    const { connection: paseo } = await host.json() as { connection: { id: string } };
    expect((await worker.human(`/connections/${paseo.id}/watch`, "POST", {})).status).toBe(200);
    const made = await worker.human("/projects", "POST", { name: "Migration fixture", defaultConnectionId: paseo.id, defaultCwd: "/repo", worktreeEnabled: true });
    const { project } = await made.json() as { project: { id: string; version: number } };
    const designed = await worker.human("/templates", "POST", { name: "Historical isolated stage", catalogConnectionId: paseo.id, stages: [
      { kind: "agent", name: "Paseo owner", isolateWorkspace: true, provider: "codex/gpt", autoAdvance: true },
      { kind: "human_only", name: "Human checkpoint" }, { kind: "agent", name: "Future worker", connectionId: hook.id },
    ] });
    expect(designed.status).toBe(201);
    const { template } = await designed.json() as { template: { id: string } };
    const response = await worker.human("/tasks", "POST", { title: "Default switch", projectId: project.id, templateId: template.id });
    const { task } = await response.json() as { task: { id: string } };
    expect((await worker.human(`/tasks/${task.id}/start`, "POST", {})).status).toBe(200);
    const [historical, current, future] = worker.desk.store.workflow.listTaskStages(task.id);
    expect(historical!.connection_id).toBeNull();
    await vi.waitFor(() => expect(session.creates).toHaveLength(1));
    const token = session.creates[0]?.options.env?.FOLIO_TOKEN;
    expect((await worker.agent(`${site}/api/agent/v1/tasks/${task.id}/deliver`, token!, {})).status).toBe(200);
    const switched = await worker.human(`/projects/${project.id}`, "PATCH", { defaultConnectionId: hook.id, version: project.version });
    expect(switched.status, await switched.clone().text()).toBe(200);
    const admin = await worker.human("/tokens", "POST", { name: "Workflow edit fixture" });
    const { secret } = await admin.json() as { secret: string };
    const change = await worker.agent(`${site}/api/agent/v1/tasks/${task.id}/workflow/patch`, secret, {
      expectedStageId: current!.id, expectedRunId: worker.desk.store.tasks.getTask(task.id)!.current_run_id,
      reason: "Clarify the future instructions", ops: [{ op: "update_stage", stageId: future!.id, fields: { promptTemplate: "Verify the output." } }],
    });
    expect(change.status, await change.clone().text()).toBe(200);
    expect(worker.desk.store.workflow.getTaskStage(historical!.id)).toMatchObject({ isolate_workspace: 1, connection_id: null, status: "delivered" });
    expect(worker.desk.store.workflow.getTaskStage(future!.id)?.prompt_template).toBe("Verify the output.");
    expect(worker.requests).toHaveLength(0);
  }, { session });
});
