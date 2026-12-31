import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { CommentDto } from "../shared/dto/collaboration.js";
import type { NormalizedAgent } from "../shared/dto/connection.js";
import { FolioStore } from "../server/store/index.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { presentComment } from "../server/api/present.js";
import { newId } from "../server/crypto.js";
import { readRedactor } from "../server/read-redact.js";
import { authed, bindRunToken, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, login } from "./helpers.js";

const desks: (OpenedFolio & { root: string })[] = [];
const owner = { kind: "human", name: "Owner" } as const;
const body = "Please rerun the regression.";

afterEach(async () => {
  for (const desk of desks.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

async function setup({ archive = false, start = true }: { archive?: boolean; start?: boolean } = {}) {
  const desk = await boot();
  desks.push(desk);
  const { store, engine, session, bridge } = desk;
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(store);
  const request = (method: string, route: string, data?: unknown) => desk.app.request(`http://localhost${route}`, authed(auth, {
    method, body: data === undefined ? undefined : JSON.stringify(data),
  }));
  session.holdWaits = true;
  await bridge.watch(connectionId);
  const { project } = await (await request("POST", "/api/projects", { name: "Review", defaultConnectionId: connectionId, defaultCwd: "/repo" })).json();
  const { template } = await (await request("POST", "/api/templates", {
    name: "Review", catalogConnectionId: connectionId, archiveAgentOnStageDeliver: archive, reuseStageAgent: false,
    stages: [
      { kind: "agent", name: "Review", provider: "codex/gpt", autoAdvance: true },
      { kind: "agent", name: "Verify", provider: "codex/gpt", autoAdvance: true },
      { kind: "human_only", name: "Approve" }, { kind: "delay", name: "Wait", delaySeconds: 30 },
      { kind: "agent", name: "Archive", provider: "codex/gpt" },
    ],
  })).json();
  const { task } = await (await request("POST", "/api/tasks", { projectId: project.id, title: "Changes", templateId: template.id })).json();
  const id = task.id as string;
  bindTaskSnapshot(store, id, template.id);
  if (start) await engine.startWorkflow(id, owner);
  const detail = `/api/tasks/${id}`;
  const commentPath = `${detail}/comments`;
  return {
    ...desk, id, request, connectionId, detail, commentPath, stages: store.workflow.listTaskStages(id),
    run: () => store.runs.getStageRun(store.tasks.getTask(id)!.current_run_id!)!,
    post: (stageId?: string, submissionId?: string) => request("POST", commentPath, { body, notifyStageIds: stageId ? [stageId] : undefined, submissionId }),
    comments: async (): Promise<CommentDto[]> => (await (await request("GET", detail)).json()).comments,
    patchAgent: (id: string, patch: Partial<NormalizedAgent>) => { session.agents = session.agents.map((agent) => agent.id === id ? { ...agent, ...patch } : agent); },
  };
}

async function saved(response: Response) {
  expect(response.status).toBe(201);
  return (await response.json()).comment;
}

it("keeps plain text mentions, rejected edits and deletes, Agent REST and MCP comments silent", async () => {
  const f = await setup();
  const refresh = f.session.refreshCalls;
  const target = f.stages[0]!.id;
  const plain = await saved(await f.request("POST", f.commentPath, { body: "@Review is just text" }));
  expect(plain.notifications).toBeUndefined();
  expect((await f.request("PATCH", `${f.commentPath}/${plain.id}`, { body: "@Review edited", notifyStageIds: [target] })).status).toBe(400);
  expect((await f.request("DELETE", `${f.commentPath}/${plain.id}`)).status).toBe(403);
  const token = bindRunToken(f.store, f.run().id);
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const agent = await f.app.request(`http://localhost/api/agent/v1/tasks/${f.id}/comments`, {
    method: "POST", headers, body: JSON.stringify({ body: "@Review agent REST", notifyStageIds: [target] }),
  });
  expect((await saved(agent)).notifications).toBeUndefined();
  const mcp = await f.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST", headers: { ...headers, Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "add_comment", arguments: { body: "@Review agent MCP", notifyStageIds: [target] } } }),
  });
  expect(mcp.status).toBe(200);
  expect((await f.comments()).map((c) => c.body)).toEqual(["@Review is just text", "@Review agent REST", "@Review agent MCP"]);
  expect(f.session.sends).toEqual([]);
  expect(f.session.refreshCalls).toBe(refresh);
});

it("keeps explicit mention offsets separate from prose, delivery and immutable comments", async () => {
  const f = await setup();
  const stageId = f.stages[0]!.id;
  const name = "Review [*] <draft> | next";
  f.store.db.prepare("UPDATE task_stages SET name = ? WHERE id = ?").run(name, stageId);
  const label = `@#1 ${name}`;
  const prefix = "😀 Plain @Review (`@Review`) then ";
  const body = prefix + label;
  const mentions = [{ stageId, label, start: prefix.length, end: body.length }];
  const payload = { body, notifyStageIds: [stageId], mentions, submissionId: "inline-mention" };
  const comment = await saved(await f.request("POST", f.commentPath, payload));
  expect(comment).toMatchObject({ body, mentions, notifications: [{ stageId, status: "pending", phase: "checking" }] });
  await f.bridge.drain();
  const delivered = (await f.comments()).find((item) => item.id === comment.id)!;
  expect(delivered).toMatchObject({ body, mentions, notifications: [{ stageId, status: "sent" }] });
  expect(f.session.sends).toHaveLength(1);
  expect(f.session.sends[0]!.text.endsWith(body)).toBe(true);
  expect(f.session.sends[0]!.text).not.toContain(stageId);

  const editedBody = `A different prefix ${body}`;
  const patched = await f.request("PATCH", `${f.commentPath}/${comment.id}`, { body: editedBody, mentions, notifyStageIds: [stageId] });
  expect(patched.status).toBe(400);
  expect(await f.comments()).toContainEqual(delivered);
  expect(f.session.sends).toHaveLength(1);
});

it.each(["out of bounds", "overlap", "mismatch", "noncanonical", "unselected", "missing target mention"] as const)(
  "rejects malformed inline metadata before saving or looking up any Agent (%s)", async (defect) => {
    const f = await setup();
    const stageId = f.stages[0]!.id;
    const label = "@#1 Review";
    const body = `${label} also @false`;
    const mention = { stageId, label, start: 0, end: label.length };
    const mentions = defect === "out of bounds" ? [{ ...mention, end: 100 }]
      : defect === "overlap" ? [mention, mention]
      : defect === "mismatch" ? [{ ...mention, start: 1 }]
      : defect === "noncanonical" ? [{ ...mention, label: "@false", start: body.indexOf("@false"), end: body.length }]
      : [mention];
    const notifyStageIds = defect === "unselected" ? [] : defect === "missing target mention" ? [stageId, f.stages[1]!.id] : [stageId];
    const lookups = f.session.refreshCalls;
    const response = await f.request("POST", f.commentPath, { body, notifyStageIds, mentions });
    expect(response.status).toBe(400);
    expect(await f.comments()).toEqual([]);
    expect(f.session.refreshCalls).toBe(lookups);
    expect(f.session.sends).toEqual([]);
  },
);

it("notifies only the newest bound Agent at a past stage, preserves workflow and persists the receipt", async () => {
  const f = await setup();
  const first = f.run();
  await f.engine.rejectStage(f.id, first.task_stage_id, owner, { reason: "Retry review", expectedRunId: first.id });
  await f.bridge.drain();
  const latest = f.run();
  expect(latest.attempt).toBe(2);
  expect(latest.paseo_agent_id).not.toBe(first.paseo_agent_id);
  await f.engine.deliverStage(f.id, latest.id, owner, { summary: "Done" });
  await f.bridge.drain();
  expect(f.run().task_stage_id).toBe(f.stages[1]!.id);
  const beforeTask = f.store.tasks.getTask(f.id)!;
  const before = [f.store.workflow.listTaskStages(f.id), f.store.runs.listStageRuns(f.id), f.session.creates.length];
  const comment = await saved(await f.post(first.task_stage_id));
  expect(comment.notifications).toEqual([{ stageId: first.task_stage_id, stageName: "Review", stagePosition: 0, status: "pending", phase: "checking" }]);
  await f.bridge.drain();
  const delivered = (await f.comments()).find((item) => item.id === comment.id)!;
  expect(f.session.sends).toEqual([{ id: latest.paseo_agent_id, messageId: `comment:${comment.id}:${first.task_stage_id}`, behavior: "steer", text: expect.any(String) }]);
  for (const text of [f.id, "Changes", "Review", comment.actorName, comment.id, body]) expect(f.session.sends[0]!.text).toContain(text);
  expect(delivered.notifications).toEqual([{
    stageId: first.task_stage_id,
    stageName: "Review",
    stagePosition: 0,
    status: "sent",
    delivery: {
      connectionId: f.connectionId,
      endpointGeneration: latest.paseo_endpoint_generation ?? 0,
      agentId: latest.paseo_agent_id,
      messageId: `comment:${comment.id}:${first.task_stage_id}`,
    },
  }]);
  expect(await f.comments()).toContainEqual(delivered);
  const afterTask = f.store.tasks.getTask(f.id)!;
  expect({ ...afterTask, next_comment_seq: 0 }).toEqual({ ...beforeTask, next_comment_seq: 0 });
  expect(afterTask.next_comment_seq).toBe((beforeTask.next_comment_seq ?? 0) + 1);
  expect([f.store.workflow.listTaskStages(f.id), f.store.runs.listStageRuns(f.id), f.session.creates.length]).toEqual(before);
});

it.each([false, true])("delivers to the latest selected bindings, coalescing shared sessions (shared: %s)", async (shared) => {
  const f = await setup();
  const first = f.run();
  await f.engine.rejectStage(f.id, first.task_stage_id, owner, { reason: "Retry review", expectedRunId: first.id });
  await f.bridge.drain();
  const latest = f.run();
  await f.engine.deliverStage(f.id, latest.id, owner, { summary: "Done" });
  await f.bridge.drain();
  const current = f.run();
  if (shared) f.store.runs.updateStageRun(current.id, { paseo_agent_id: latest.paseo_agent_id, updated_at: current.updated_at });
  const stages = [latest.task_stage_id, current.task_stage_id];
  const beforeTask = f.store.tasks.getTask(f.id)!;
  const before = [f.store.workflow.listTaskStages(f.id), f.store.runs.listStageRuns(f.id)];
  expect((await (await f.request("GET", f.detail)).json()).commentStageIds).toEqual(stages);
  const firstLabel = "@#1 Review";
  const secondLabel = "@#2 Verify";
  const mentions = [
    { stageId: stages[0], label: firstLabel, start: 0, end: firstLabel.length },
    { stageId: stages[1], label: secondLabel, start: firstLabel.length + 1, end: firstLabel.length + 1 + secondLabel.length },
  ];
  const text = `${firstLabel} ${secondLabel} ${body}`;
  const post = () => f.request("POST", f.commentPath, { body: text, mentions, notifyStageIds: [...stages, stages[0]], submissionId: "same-action" });
  const comment = await saved(await post());
  expect(comment.mentions).toEqual(mentions);
  expect(comment.notifications).toEqual(stages.map((stageId) => expect.objectContaining({ stageId, status: "pending", phase: "checking" })));
  await f.bridge.drain();
  const delivered = (await f.comments()).find((item) => item.id === comment.id)!;
  expect(delivered.notifications).toEqual(stages.map((stageId) => expect.objectContaining({ stageId, status: "sent" })));
  expect((await (await post()).json()).comment).toEqual(delivered);
  expect((await f.comments()).filter((row) => row.actorType === "human" && row.body === text)).toEqual([delivered]);
  expect(f.session.sends.map(({ id, behavior, messageId }) => ({ id, behavior, messageId }))).toEqual([
    { id: latest.paseo_agent_id, behavior: "steer", messageId: `comment:${comment.id}:${stages[0]}` },
    ...(shared ? [] : [{ id: current.paseo_agent_id, behavior: "steer", messageId: `comment:${comment.id}:${stages[1]}` }]),
  ]);
  const afterTask = f.store.tasks.getTask(f.id)!;
  expect({ ...afterTask, next_comment_seq: 0 }).toEqual({ ...beforeTask, next_comment_seq: 0 });
  expect(afterTask.next_comment_seq).toBe((beforeTask.next_comment_seq ?? 0) + 1);
  expect([f.store.workflow.listTaskStages(f.id), f.store.runs.listStageRuns(f.id)]).toEqual(before);
});

it.each([false, true])("does not fall back to Paseo when a mixed mention's latest run is Webhook (switch during inspection: %s)", async (duringInspection) => {
  const f = await setup();
  const first = f.run();
  await f.engine.deliverStage(f.id, first.id, owner, { summary: "Done" });
  await f.bridge.drain();
  const current = f.run();
  f.store.runs.updateStageRun(current.id, { paseo_agent_id: first.paseo_agent_id, updated_at: current.updated_at });
  const target = await f.request("POST", "/api/connections", { driverType: "webhook", name: "Worker", url: "https://worker.example.com/receiver" });
  expect(target.status).toBe(201);
  const { connection } = await target.json() as { connection: { id: string } };
  const addWebhookAttempt = () => f.store.runs.insertStageRun({ ...first, id: newId("run"), attempt: first.attempt + 1,
    driver_type: "webhook", connection_id: connection.id, paseo_agent_id: null, paseo_workspace_id: null,
    paseo_agent_title: null, paseo_endpoint_generation: null, spawn_nonce: null,
  });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const inspect = f.session.refreshAgent.bind(f.session);
  if (duringInspection) f.session.refreshAgent = async (...args) => { entered.resolve(); await release.promise; return inspect(...args); };
  else addWebhookAttempt();
  const stages = [first.task_stage_id, current.task_stage_id];
  const payload = { body: "@#1 Review @#2 Verify", notifyStageIds: stages, submissionId: "mixed-drivers" };
  let comment: CommentDto;
  try {
    comment = await saved(await f.request("POST", f.commentPath, payload));
    expect(comment.notifications).toMatchObject(duringInspection
      ? [{ status: "pending" }, { status: "pending" }]
      : [{ status: "skipped", reason: "driver_unsupported" }, { status: "pending" }]);
    if (duringInspection) {
      await entered.promise;
      addWebhookAttempt();
    }
  } finally {
    release.resolve();
  }
  await f.bridge.drain();
  expect((await f.comments()).find((item) => item.id === comment.id)?.notifications).toMatchObject([
    { stageId: stages[0], status: "skipped", reason: "driver_unsupported" }, { stageId: stages[1], status: "sent" },
  ]);
  expect(f.session.sends).toEqual([expect.objectContaining({ id: first.paseo_agent_id, behavior: "steer", messageId: `comment:${comment.id}:${stages[1]}` })]);
  expect(f.session.sends[0]!.text.split("\n").find((line) => line.startsWith("Stages: "))).toBe("Stages: #2 Verify");
  expect((await f.request("POST", f.commentPath, payload)).status).toBe(200);
  expect(f.session.sends).toHaveLength(1);
});

it("keeps independent receipts when another selected stage has pending permissions; rejects an invalid whole submission", async () => {
  const f = await setup();
  const first = f.run();
  await f.engine.deliverStage(f.id, first.id, owner, { summary: "Done" });
  await f.bridge.drain();
  const current = f.run();
  f.patchAgent(first.paseo_agent_id!, { pendingPermissions: [{ id: "approval", name: "edit", kind: "tool", title: null, description: null }] });
  const notifyStageIds = [first.task_stage_id, current.task_stage_id];
  const before = await f.comments();
  expect((await f.request("POST", f.commentPath, { body, notifyStageIds: [...notifyStageIds, f.stages[2]!.id] })).status).toBe(400);
  expect(await f.comments()).toEqual(before);
  expect(f.session.sends).toEqual([]);
  const comment = await saved(await f.request("POST", f.commentPath, { body, notifyStageIds }));
  expect(comment.notifications).toEqual([
    expect.objectContaining({ stageId: first.task_stage_id, status: "pending", phase: "checking" }),
    expect.objectContaining({ stageId: current.task_stage_id, status: "pending", phase: "checking" }),
  ]);
  await f.bridge.drain();
  const delivered = (await f.comments()).find((item) => item.id === comment.id)!;
  expect(delivered.notifications).toEqual([
    expect.objectContaining({ stageId: first.task_stage_id, status: "skipped", reason: "permissions" }),
    expect.objectContaining({ stageId: current.task_stage_id, status: "sent" }),
  ]);
  expect(f.session.sends.map((send) => send.id)).toEqual([current.paseo_agent_id]);
  expect(await f.comments()).toContainEqual(delivered);
});

it.each(["permissions", "rejected", "unknown"] as const)("persists all three outcomes when a target is archived and another is %s", async (fault) => {
  const f = await setup();
  const initial = f.run();
  await f.engine.deliverStage(f.id, initial.id, owner, { summary: "Done" });
  await f.bridge.drain();
  const active = f.run();
  const thirdStage = f.stages[4]!;
  const archiveId = "archive-fixture";
  f.store.runs.insertStageRun({ ...initial, id: "run_archived_fixture", task_stage_id: thirdStage.id, status: "delivered", paseo_agent_id: archiveId });
  f.session.agents.push({ ...f.session.agents.find((agent) => agent.id === active.paseo_agent_id)!, id: archiveId, archivedAt: "2026-12-05T00:00:00Z" });
  if (fault === "permissions") {
    f.patchAgent(active.paseo_agent_id!, { pendingPermissions: [{ id: "approval", name: "edit", kind: "tool", title: null, description: null }] });
  }
  const send = f.session.send.bind(f.session);
  vi.spyOn(f.session, "send").mockImplementation(async (id, message, options) => {
    if (id === active.paseo_agent_id) {
      throw Object.assign(new Error("Bearer dont-persist password=secret"), fault === "unknown" ? { code: "DAEMON_REQUEST_TIMEOUT" } : { name: "DaemonRpcError" });
    }
    await send(id, message, options);
  });
  const comment = await saved(await f.request("POST", f.commentPath,
    { body, notifyStageIds: [initial.task_stage_id, thirdStage.id, active.task_stage_id] }));
  expect(comment.notifications).toMatchObject([
    { stageId: initial.task_stage_id, status: "pending", phase: "checking" },
    { stageId: thirdStage.id, status: "pending", phase: "checking" },
    { stageId: active.task_stage_id, status: "pending", phase: "checking" },
  ]);
  await f.bridge.drain();
  const delivered = (await f.comments()).find((item) => item.id === comment.id)!;
  expect(delivered.notifications).toMatchObject([
    { stageId: initial.task_stage_id, status: "sent" },
    { stageId: thirdStage.id, status: "skipped", reason: "archived" },
    { stageId: active.task_stage_id, status: fault === "permissions" ? "skipped" : fault === "unknown" ? "unknown" : "failed",
      reason: fault === "unknown" ? "unconfirmed" : fault },
  ]);
  expect(f.session.send).toHaveBeenCalledTimes(fault === "permissions" ? 1 : 2);
  expect(f.session.sends.map(({ id }) => id)).toEqual([initial.paseo_agent_id]);
  expect(f.session.archiveAgentHook).toBeUndefined();
  expect(f.session.permissionCalls).toBe(0);
  expect(JSON.stringify(delivered.notifications)).not.toMatch(/dont-persist|secret/);
  expect(await f.comments()).toContainEqual(delivered);
});

it("reserves ordinary comments once even when overlapping requests have no targets", async () => {
  const f = await setup();
  const refreshCalls = f.session.refreshCalls;
  const responses = await Promise.all([f.post(undefined, "plain"), f.post(undefined, "plain")]);
  expect(responses.map(({ status }) => status).sort()).toEqual([200, 201]);
  const replies = await Promise.all(responses.map((response) => response.json()));
  expect(replies[0].comment).toEqual(replies[1].comment);
  expect(await f.comments()).toEqual([replies[0].comment]);
  expect(f.session.refreshCalls).toBe(refreshCalls);
  expect(f.session.sends).toEqual([]);
});

it.each(["closure", "archived stage"] as const)("replays a saved notification after %s without sending again", async (change) => {
  const f = await setup();
  const run = f.run();
  const stageId = run.task_stage_id;
  const comment = await saved(await f.post(stageId, "retry-original"));
  await f.bridge.drain();
  const delivered = (await f.comments()).find((item) => item.id === comment.id)!;
  if (change === "closure") {
    await f.engine.closeTask(f.id, owner, { reason: "Closed", expectedRunId: run.id });
  } else {
    f.store.db.prepare("UPDATE task_stages SET archived_at = ? WHERE id = ?").run(new Date().toISOString(), stageId);
  }
  const replay = await f.post(stageId, "retry-original");
  expect(replay.status).toBe(200);
  expect((await replay.json()).comment).toEqual(delivered);
  expect((await f.post(stageId, "new-action")).status).toBe(change === "closure" ? 409 : 400);
  expect(await f.comments()).toContainEqual(delivered);
  expect(f.session.sends).toHaveLength(1);
});

it.each(["running", "closed", "awaiting_delivery"] as const)("steers a current %s stage without mutating its run", async (state) => {
  const f = await setup();
  const run = f.run();
  if (state === "closed") f.patchAgent(run.paseo_agent_id!, { status: "closed", resumable: true });
  if (state === "awaiting_delivery") {
    f.session.releaseWait({ status: "idle", error: null, lastMessage: null });
    await vi.waitFor(() => expect(f.run().status).toBe("awaiting_delivery"));
  }
  const before = f.run();
  const comment = await saved(await f.post(run.task_stage_id));
  expect(comment.notifications).toMatchObject([{ status: "pending", phase: "checking" }]);
  await f.bridge.drain();
  const delivered = (await f.comments()).find((item) => item.id === comment.id)!;
  expect(delivered.notifications?.[0]?.status).toBe("sent");
  expect(f.session.sends).toEqual([expect.objectContaining({ id: run.paseo_agent_id, behavior: "steer", messageId: `comment:${comment.id}:${run.task_stage_id}` })]);
  expect(f.run()).toEqual(before);
  expect(f.session.creates).toHaveLength(1);
});

it("keeps a comment-started turn parked, and resumes the same run for a later direct Paseo prompt", async () => {
  const f = await setup();
  const run = f.run();
  const agentId = run.paseo_agent_id!;
  f.session.releaseWait({ status: "idle", error: null, lastMessage: null });
  await vi.waitFor(() => expect(f.run().status).toBe("awaiting_delivery"));
  f.patchAgent(agentId, { status: "idle", activeTurn: null });
  const before = f.store.tasks.getTask(f.id);
  const accepted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const send = f.session.send.bind(f.session);
  const source = vi.spyOn(f.session, "parkedTurnHumanMessages");
  vi.spyOn(f.session, "send").mockImplementation(async (id, text, options) => {
    await send(id, text, options);
    f.patchAgent(agentId, { status: "running", activeTurn: null });
    f.session.emitAgents();
    await vi.waitFor(() => expect(source).toHaveBeenCalled());
    expect(f.run().status).toBe("awaiting_delivery");
    f.session.submittedPrompts.push({ agentId, clientMessageId: options.messageId, turnId: "comment-turn" });
    f.patchAgent(agentId, { status: "running", activeTurn: { turnId: "comment-turn", startedAt: null } });
    f.session.emitAgents();
    accepted.resolve();
    await release.promise;
  });
  let comment;
  try {
    comment = await saved(await f.post(run.task_stage_id));
    expect(comment.notifications).toMatchObject([{ status: "pending", phase: "checking" }]);
    await accepted.promise;
    expect(f.run().status).toBe("awaiting_delivery");
    const current = f.store.tasks.getTask(f.id)!;
    expect({ ...current, next_comment_seq: 0 }).toEqual({ ...before!, next_comment_seq: 0 });
    expect(current.next_comment_seq).toBe((before!.next_comment_seq ?? 0) + 1);
  } finally { release.resolve(); }
  await f.bridge.drain();
  expect((await f.comments()).find((item) => item.id === comment.id)?.notifications?.[0]?.status).toBe("sent");
  // Repeat the running snapshot after acknowledgement (attribution must survive the RPC).
  f.session.emitAgents();
  await f.bridge.drain();
  expect(f.run().status).toBe("awaiting_delivery");
  expect(f.store.collaboration.listActivity(f.id).some((entry) => entry.kind === "stage_resumed")).toBe(false);

  // An error in the detached comment turn must not trigger the workflow's failure path either.
  f.patchAgent(agentId, { status: "error", lastError: "429 comment turn", activeTurn: null });
  f.session.emitAgents();
  await vi.waitFor(() => expect(source).toHaveBeenCalledWith(agentId, expect.objectContaining({ status: "error" })));
  expect(f.run().error).toBeNull();

  f.session.submittedPrompts.push({ agentId, clientMessageId: "direct-from-paseo", turnId: "person-turn" });
  f.patchAgent(agentId, { status: "running", lastError: null, activeTurn: { turnId: "person-turn", startedAt: null } });
  f.session.emitAgents();
  await vi.waitFor(() => expect(f.run()).toMatchObject({ status: "running", id: run.id }));
  expect(f.session.sends).toHaveLength(1);
  expect(f.session.creates).toHaveLength(1);
  expect(f.store.collaboration.listActivity(f.id).filter((entry) => entry.kind === "stage_resumed")).toHaveLength(1);
});

it("resumes the same direct turn when attribution fails once and the host repeats that running snapshot", async () => {
  const f = await setup();
  const run = f.run();
  const agentId = run.paseo_agent_id!;
  f.session.releaseWait({ status: "idle", error: null, lastMessage: null });
  await vi.waitFor(() => expect(f.run().status).toBe("awaiting_delivery"));
  f.patchAgent(agentId, { status: "idle", activeTurn: null, updatedAt: "2026-12-05T11:00:00.000Z" });
  f.session.emitAgents();
  f.store.collaboration.recordCommentTurnDispatch(f.run(), "comment:cmt_prior");
  const read = f.session.parkedTurnHumanMessages.bind(f.session);
  let humanReads = 0;
  let statusBeforeProvenRead = "";
  vi.spyOn(f.session, "parkedTurnHumanMessages").mockImplementation(async (id, snapshot) => {
    if (snapshot.activeTurn?.turnId !== "person-turn") return read(id, snapshot);
    humanReads += 1;
    if (humanReads === 1) throw Object.assign(new Error("timeline timed out"), { code: "DAEMON_REQUEST_TIMEOUT" });
    statusBeforeProvenRead = f.run().status;
    return read(id, snapshot);
  });
  f.session.submittedPrompts.push({ agentId, clientMessageId: "direct-from-paseo", turnId: "person-turn" });
  f.patchAgent(agentId, {
    status: "running", activeTurn: { turnId: "person-turn", startedAt: null }, updatedAt: "2026-12-05T12:00:00.000Z",
  });
  f.session.emitAgents();
  f.session.emitAgents();
  await vi.waitFor(() => expect(f.run()).toMatchObject({ id: run.id, status: "running" }));
  expect(statusBeforeProvenRead).toBe("awaiting_delivery");
  expect(humanReads).toBeGreaterThanOrEqual(2);
  expect(f.session.pendingWaitCount()).toBe(1);
  expect(f.store.collaboration.listActivity(f.id).filter((entry) => entry.kind === "stage_resumed")).toHaveLength(1);
  expect(f.session.sends).toEqual([]);
});

it("checks a newer running snapshot that arrives while attribution is still in flight", async () => {
  const f = await setup();
  const run = f.run();
  const agentId = run.paseo_agent_id!;
  f.session.releaseWait({ status: "idle", error: null, lastMessage: null });
  await vi.waitFor(() => expect(f.run().status).toBe("awaiting_delivery"));
  f.patchAgent(agentId, { status: "idle", activeTurn: null, updatedAt: "2026-12-05T11:00:00.000Z" });
  f.session.emitAgents();
  f.store.collaboration.recordCommentTurnDispatch(f.run(), "comment:cmt_prior");
  const firstTurn = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const proof = vi.spyOn(f.session, "parkedTurnHumanMessages").mockImplementation(async (_id, snapshot) => {
    if (snapshot.activeTurn?.turnId === "comment-turn") {
      firstTurn.resolve();
      await releaseFirst.promise;
      return { turnId: "comment-turn", openerMessageId: "comment:cmt_prior", humanMessageIds: ["comment:cmt_prior"] };
    }
    return { turnId: "person-turn", openerMessageId: "direct-from-paseo", humanMessageIds: ["direct-from-paseo"] };
  });
  f.patchAgent(agentId, {
    status: "running", activeTurn: { turnId: "comment-turn", startedAt: null }, updatedAt: "2026-12-05T12:00:00.000Z",
  });
  f.session.emitAgents();
  await firstTurn.promise;
  f.patchAgent(agentId, {
    status: "running", activeTurn: { turnId: "person-turn", startedAt: null }, updatedAt: "2026-12-05T12:00:01.000Z",
  });
  f.session.emitAgents();
  releaseFirst.resolve();
  await vi.waitFor(() => expect(f.run()).toMatchObject({ id: run.id, status: "running" }));
  expect(proof.mock.calls.some(([, snapshot]) => snapshot.activeTurn?.turnId === "person-turn")).toBe(true);
  expect(f.session.pendingWaitCount()).toBe(1);
  expect(f.store.collaboration.listActivity(f.id).filter((entry) => entry.kind === "stage_resumed")).toHaveLength(1);
  expect(f.session.sends).toEqual([]);
});

it.each(["comment opener", "missing message id"] as const)("does not resume when a repeated running snapshot is %s", async (kind) => {
  const f = await setup();
  const run = f.run();
  const agentId = run.paseo_agent_id!;
  f.session.releaseWait({ status: "idle", error: null, lastMessage: null });
  await vi.waitFor(() => expect(f.run().status).toBe("awaiting_delivery"));
  f.patchAgent(agentId, { status: "idle", activeTurn: null, updatedAt: "2026-12-05T11:00:00.000Z" });
  f.session.emitAgents();
  f.store.collaboration.recordCommentTurnDispatch(f.run(), "comment:cmt_prior");
  const proof = vi.spyOn(f.session, "parkedTurnHumanMessages").mockResolvedValue(kind === "comment opener"
    ? { turnId: "person-turn", openerMessageId: "comment:cmt_prior", humanMessageIds: ["comment:cmt_prior"] }
    : { turnId: "person-turn", openerMessageId: null, humanMessageIds: [] });
  f.patchAgent(agentId, {
    status: "running", activeTurn: { turnId: "person-turn", startedAt: null }, updatedAt: "2026-12-05T12:00:00.000Z",
  });
  f.session.emitAgents();
  await vi.waitFor(() => expect(proof.mock.calls.length).toBeGreaterThanOrEqual(kind === "missing message id" ? 2 : 1));
  expect(f.run()).toMatchObject({ id: run.id, status: "awaiting_delivery" });
  expect(f.store.collaboration.listActivity(f.id).some((entry) => entry.kind === "stage_resumed")).toBe(false);
  expect(f.session.sends).toEqual([]);
});

it.each([false, true])("preserves automatic archive before notification (pending: %s)", async (pending) => {
  const f = await setup({ archive: true });
  const run = f.run();
  const archive = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const directory = f.session.refreshAgent.bind(f.session);
  const before = f.session.agents.find((agent) => agent.id === run.paseo_agent_id)!;
  let archivedAt: string | null = null;
  const archiveAgent = f.session.archiveAgent.bind(f.session);
  vi.spyOn(f.session, "archiveAgent").mockImplementation(async (id) => {
    const result = await archiveAgent(id);
    archivedAt = result.archivedAt;
    return result;
  });
  // The fake drops archived Agents from its directory. A real direct fetch retains archivedAt.
  vi.spyOn(f.session, "refreshAgent").mockImplementation((id) => id === before.id && archivedAt
    ? Promise.resolve({ ...before, archivedAt }) : directory(id));
  if (pending) f.session.archiveAgentHook = () => { started.resolve(); return archive.promise; };
  try {
    await f.engine.deliverStage(f.id, run.id, owner, { summary: "Done" });
    if (pending) await started.promise;
    else await f.bridge.drain();
    const comment = await saved(await f.post(run.task_stage_id));
    if (pending) {
      expect(comment.notifications).toMatchObject([{ status: "skipped", reason: "archiving" }]);
      expect(await f.comments()).toContainEqual(comment);
    } else {
      expect(comment.notifications).toMatchObject([{ status: "pending", phase: "checking" }]);
      await f.bridge.drain();
      const delivered = (await f.comments()).find((item) => item.id === comment.id)!;
      expect(delivered.notifications).toMatchObject([{ status: "skipped", reason: "archived" }]);
    }
    expect(f.session.sends).toEqual([]);
  } finally { archive.resolve(); }
  await f.bridge.drain();
  expect(f.session.archivedAgents).toEqual([run.paseo_agent_id]);
  expect((await f.session.refreshAgent(run.paseo_agent_id!))?.archivedAt).toBeTruthy();
});

it("rejects invalid targets, permits an unbound stage receipt, and keeps closed tasks read-only", async () => {
  const f = await setup({ start: false });
  for (const stageId of [f.stages[2]!.id, f.stages[3]!.id, "stage_not_here"]) {
    expect((await f.post(stageId)).status).toBe(400);
  }
  expect(await f.comments()).toEqual([]);
  const noAgent = await saved(await f.post(f.stages[0]!.id));
  expect(noAgent.notifications).toMatchObject([{ status: "skipped", reason: "no_agent" }]);
  await f.engine.closeTask(f.id, owner, { reason: "Closed", expectedRunId: null });
  expect((await f.post(f.stages[0]!.id)).status).toBe(409);
  expect((await f.post()).status).toBe(409);
  expect(f.session.sends).toEqual([]);
});

it.each([
  "offline", "endpoint_changed", "permissions", "agent_missing", "agent_closed", "agent_unknown", "agent_mismatch", "inspection_failed",
  "rejected", "unconfirmed",
] as const)("saves and reports %s without fan-out or resend", async (reason) => {
  const f = await setup();
  const run = f.run();
  const agentId = run.paseo_agent_id!;
  const send = vi.spyOn(f.session, "send");
  if (reason === "offline") await f.bridge.unwatch(f.connectionId, false);
  if (reason === "endpoint_changed") f.store.db.prepare("UPDATE connections SET endpoint_generation = endpoint_generation + 1 WHERE id = ?").run(f.connectionId);
  if (reason === "permissions") f.patchAgent(agentId, { pendingPermissions: [{ id: "approval", name: "edit", kind: "tool", title: null, description: null }] });
  if (reason === "agent_missing") f.session.agents = [];
  if (reason === "agent_closed") f.patchAgent(agentId, { status: "closed", resumable: false });
  if (reason === "agent_unknown") f.patchAgent(agentId, { status: "unknown" });
  if (reason === "agent_mismatch") f.patchAgent(agentId, { labels: { "folio.task_id": "tsk_other" } });
  if (reason === "inspection_failed") vi.spyOn(f.session, "refreshAgent").mockRejectedValueOnce(new Error("Bearer never-persist-me"));
  if (reason === "rejected") f.session.failSend = Object.assign(new Error("Host declined; password=secret-pass; ws://user:pass@loopback/ws; folio_run_secret"), { name: "DaemonRpcError" });
  if (reason === "unconfirmed") f.session.failSend = Object.assign(new Error("Timed out"), { code: "DAEMON_REQUEST_TIMEOUT" });
  const comment = await saved(await f.post(run.task_stage_id, "submission_1"));
  const localSkip = reason === "offline" || reason === "endpoint_changed";
  if (localSkip) {
    expect(comment.notifications).toMatchObject([{ status: "skipped", reason }]);
  } else {
    expect(comment.notifications).toMatchObject([{ status: "pending", phase: "checking" }]);
  }
  await f.bridge.drain();
  const delivered = (await f.comments()).find((item) => item.id === comment.id)!;
  expect(delivered.notifications).toMatchObject([{ status: reason === "rejected" ? "failed" : reason === "unconfirmed" ? "unknown" : "skipped", reason }]);
  const duplicate = await f.post(run.task_stage_id, "submission_1");
  expect(duplicate.status).toBe(200);
  expect((await duplicate.json()).comment).toEqual(delivered);
  const persisted = await f.comments();
  expect(persisted).toEqual([delivered]);
  expect(JSON.stringify(persisted)).not.toMatch(/secret-pass|user:pass|folio_run_secret|never-persist-me/);
  expect(send).toHaveBeenCalledTimes(reason === "rejected" || reason === "unconfirmed" ? 1 : 0);
  expect(f.session.permissionCalls).toBe(0);
});

it.each(["checking", "sending"] as const)("reports in-flight %s, not an unknown result or another send", async (phase) => {
  const f = await setup();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const inspect = f.session.refreshAgent.bind(f.session);
  const send = f.session.send.bind(f.session);
  async function gate() { entered.resolve(); await release.promise; }
  if (phase === "checking") vi.spyOn(f.session, "refreshAgent").mockImplementationOnce(async (id) => { await gate(); return inspect(id); });
  else vi.spyOn(f.session, "send").mockImplementationOnce(async (id, text, options) => { await gate(); await send(id, text, options); });
  const stage = f.run().task_stage_id;
  let comment;
  try {
    comment = await saved(await f.post(stage, "concurrent"));
    expect(comment.notifications).toMatchObject([{ status: "pending", phase: "checking" }]);
    await entered.promise;
    const [persisted] = await f.comments();
    expect(persisted?.body).toBe(body);
    expect(persisted?.notifications).toMatchObject([{ status: "pending", phase }]);
    const duplicate = await f.post(stage, "concurrent");
    expect(duplicate.status).toBe(200);
    expect((await duplicate.json()).comment).toEqual(persisted);
    expect(f.session.sends).toEqual([]);
  } finally { release.resolve(); }
  await f.bridge.drain();
  const [delivered] = await f.comments();
  expect(delivered?.notifications).toMatchObject([{ status: "sent" }]);
  expect(f.session.sends).toHaveLength(1);
});

it("settles interrupted verification and interrupted sends differently on restart without reissuing either", async () => {
  const f = await setup({ start: false });
  const stage = f.stages[0]!;
  const existing = [];
  for (const phase of ["checking", "sending"] as const) {
    const comment = await saved(await f.post());
    const receipt = { stageId: stage.id, stageName: stage.name, stagePosition: 0, status: "pending", phase } as const;
    if (phase === "checking") f.store.db.prepare("UPDATE comments SET notification_json = ? WHERE id = ?").run(JSON.stringify(receipt), comment.id);
    else f.store.collaboration.setCommentNotifications(comment.id, [receipt, { ...receipt, stageId: f.stages[1]!.id, status: "sent" }]);
    existing.push(comment);
  }
  await f.close();
  desks.splice(desks.findIndex((desk) => desk.root === f.root), 1);
  const reopened = openFolio({ DESK_DATA_DIR: f.dataDir }, { opener: () => f.session });
  desks.push({ ...reopened, root: f.root });
  const redactor = readRedactor(reopened.store);
  const comments = reopened.store.collaboration.listComments(f.id).map((row) => presentComment(row, redactor));
  expect(comments[0]).toMatchObject({ ...existing[0], notifications: [{ status: "skipped", reason: "inspection_failed" }] });
  expect(comments[1]).toMatchObject({ ...existing[1], notifications: [{ status: "unknown", reason: "unconfirmed" }, { status: "sent" }] });
  reopened.store.collaboration.settleInterruptedCommentNotifications();
  expect(reopened.store.collaboration.listComments(f.id).map((row) => presentComment(row, redactor))).toEqual(comments);
  expect(f.session.sends).toEqual([]);
});

it("uses a migrated stage's one-to-one history but rejects the archived stage ID", async () => {
  const f = await setup();
  const prior = f.run();
  const source = f.stages[0]!;
  f.store.db.prepare("UPDATE task_stages SET previous_agent_stage_id = ? WHERE id = ?").run(source.id, f.stages[1]!.id);
  f.store.db.prepare("UPDATE task_stages SET archived_at = ? WHERE id = ?").run(new Date().toISOString(), source.id);
  expect((await f.post(source.id)).status).toBe(400);
  const comment = await saved(await f.post(f.stages[1]!.id));
  expect(comment.notifications).toEqual([{ stageId: f.stages[1]!.id, stageName: "Verify", stagePosition: 1, status: "pending", phase: "checking" }]);
  await f.bridge.drain();
  const delivered = (await f.comments()).find((item) => item.id === comment.id)!;
  expect(delivered.notifications).toEqual([{
    stageId: f.stages[1]!.id,
    stageName: "Verify",
    stagePosition: 1,
    status: "sent",
    delivery: {
      connectionId: f.connectionId,
      endpointGeneration: prior.paseo_endpoint_generation ?? 0,
      agentId: prior.paseo_agent_id,
      messageId: `comment:${comment.id}:${f.stages[1]!.id}`,
    },
  }]);
  expect((await (await f.request("GET", f.detail)).json()).commentStageIds).toEqual([f.stages[1]!.id]);
  expect(f.session.sends).toEqual([expect.objectContaining({ id: prior.paseo_agent_id })]);
});

it("keeps stored comments intact when a pre-notification database is reopened twice", async () => {
  const f = await setup({ start: false });
  const original = await saved(await f.post());
  f.store.db.exec(`DROP INDEX idx_comments_notify_submission;
    ALTER TABLE comments DROP COLUMN notification_json;
    ALTER TABLE comments DROP COLUMN notify_submission_id;
    ALTER TABLE comments DROP COLUMN mentions_json;`);
  for (let i = 0; i < 2; i++) {
    const reopened = new FolioStore(path.join(f.dataDir, "desk.sqlite"));
    try {
      const redactor = readRedactor(reopened);
      expect(reopened.collaboration.listComments(f.id).map((row) => presentComment(row, redactor))).toEqual([original]);
    }
    finally { reopened.close(); }
  }
  const notification = await saved(await f.post(f.stages[0]!.id, "after_migration"));
  expect(notification.notifications).toMatchObject([{ status: "skipped", reason: "no_agent" }]);
  expect(await f.comments()).toEqual([original, notification]);
});

it("keeps deployed single and multi receipts without inventing mentions on upgrade", async () => {
  const f = await setup({ start: false });
  const single = await saved(await f.post());
  const multi = await saved(await f.post());
  const receipt = { stageId: f.stages[0]!.id, stageName: "Review", stagePosition: 0, status: "sent" };
  f.store.db.prepare("UPDATE comments SET notification_json = ? WHERE id = ?").run(JSON.stringify(receipt), single.id);
  const notifications = [receipt, { stageId: f.stages[1]!.id, stageName: "Verify", stagePosition: 1, status: "skipped", reason: "no_agent" }];
  f.store.db.prepare("UPDATE comments SET notification_json = ? WHERE id = ?").run(JSON.stringify(notifications), multi.id);
  f.store.db.exec("ALTER TABLE comments DROP COLUMN mentions_json");
  for (let i = 0; i < 2; i++) {
    const reopened = openFolio({ DESK_DATA_DIR: f.dataDir });
    try {
      const redactor = readRedactor(reopened.store);
      expect(reopened.store.collaboration.listComments(f.id).map((row) => presentComment(row, redactor))).toEqual([
        { ...single, notifications: [receipt] }, { ...multi, notifications },
      ]);
    } finally { await reopened.close(); }
  }
});

it("never falls back to an earlier Agent when the newest bound Agent is unavailable", async () => {
  const f = await setup();
  const first = f.run();
  await f.engine.rejectStage(f.id, first.task_stage_id, owner, { reason: "Retry review", expectedRunId: first.id });
  await f.bridge.drain();
  const latest = f.run();
  f.patchAgent(latest.paseo_agent_id!, { archivedAt: "2026-12-01T10:00:00Z" });
  expect(f.session.agents.some((agent) => agent.id === first.paseo_agent_id && agent.archivedAt === null)).toBe(true);
  const comment = await saved(await f.post(first.task_stage_id));
  expect(comment.notifications).toMatchObject([{ status: "pending", phase: "checking" }]);
  await f.bridge.drain();
  const delivered = (await f.comments()).find((item) => item.id === comment.id)!;
  expect(delivered.notifications).toMatchObject([{ status: "skipped", reason: "archived" }]);
  expect(f.session.sends).toEqual([]);
});
