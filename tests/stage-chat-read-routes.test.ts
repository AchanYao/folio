import { setImmediate } from "node:timers/promises";
import type { PaseoAgentTimelineHandle } from "@getpaseo/client";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatFrame, ChatPage } from "@shared/dto/stage-chat.js";
import { newId } from "../server/crypto.js";
import type { OpenedFolio } from "../server/open.js";
import type { RawTimelineEntry, RawTimelineEvent, RawTimelinePage, TimelineHandle } from "../server/paseo/chat-projection.js";
import { authed, bindTaskSnapshot, boot, cleanup, FakeSession, login, sampleAgent } from "./helpers.js";

const EPOCH = "ep_route";
const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length > 0) {
    const item = opened.pop()!;
    await item.close();
    await cleanup(item.root);
  }
});

class RouteTimelineHandle {
  requests: Array<Parameters<TimelineHandle["refetch"]>[0]> = [];
  pending: Array<{ resolve: (page: RawTimelinePage) => void }> = [];
  handler: ((event: RawTimelineEvent) => void) | null = null;
  releases = 0;
  respond: (options: Parameters<TimelineHandle["refetch"]>[0], index: number) => RawTimelinePage | undefined = () => undefined;

  refetch(options: Parameters<TimelineHandle["refetch"]>[0]): Promise<RawTimelinePage> {
    this.requests.push(options);
    const auto = this.respond(options, this.requests.length - 1);
    if (auto !== undefined) return Promise.resolve(auto);
    const deferred = Promise.withResolvers<RawTimelinePage>();
    this.pending.push({ resolve: deferred.resolve });
    return deferred.promise;
  }

  subscribe(handler: (event: RawTimelineEvent) => void) {
    this.handler = handler;
    return { ready: Promise.resolve(), release: async () => { this.releases += 1; } };
  }

  emit(event: RawTimelineEvent): void {
    this.handler?.(event);
  }
}

class TimelineSession extends FakeSession {
  handles = new Map<string, RouteTimelineHandle>();
  epoch = 1;

  override getConnectionState() { return { ...super.getConnectionState(), epoch: this.epoch }; }

  openAgentTimeline(agentId: string): PaseoAgentTimelineHandle {
    let handle = this.handles.get(agentId);
    if (!handle) {
      handle = new RouteTimelineHandle();
      this.handles.set(agentId, handle);
    }
    return handle as unknown as PaseoAgentTimelineHandle;
  }
}

function page(patch: Partial<RawTimelinePage> = {}): RawTimelinePage {
  return {
    agentId: "agt_chat",
    agent: { id: "agt_chat" },
    epoch: EPOCH,
    reset: false,
    staleCursor: false,
    gap: false,
    window: { minSeq: 1, maxSeq: 0, nextSeq: 1 },
    startCursor: null,
    endCursor: null,
    hasOlder: false,
    hasNewer: false,
    retirements: [],
    entries: [],
    error: null,
    ...patch,
  };
}

function entry(seqStart: number, seqEnd: number, patch: Partial<RawTimelineEntry> = {}): RawTimelineEntry {
  return {
    item: { type: "assistant_message", text: `reply-${seqEnd}` },
    timestamp: "2026-01-01T00:00:00.000Z",
    turnId: "turn_1",
    seqStart,
    seqEnd,
    sourceSeqRanges: [{ startSeq: seqStart, endSeq: seqEnd }],
    ...patch,
  };
}

function live(seq: number, item: Record<string, unknown> = { type: "assistant_message", text: `live-${seq}` }): RawTimelineEvent {
  return {
    agentId: "agt_chat",
    timestamp: "2026-01-01T00:00:01.000Z",
    seq,
    epoch: EPOCH,
    event: { type: "timeline", provider: "test", item },
  };
}

async function human(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, path: string, body?: unknown): Promise<Response> {
  return await desk.app.request(`http://localhost${path}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

async function jsonBody<T>(response: Response): Promise<T> {
  return await response.json() as T;
}

async function waitUntil(predicate: () => boolean, max = 200): Promise<void> {
  for (let index = 0; index < max; index += 1) {
    if (predicate()) return;
    await setImmediate();
  }
  throw new Error("condition was not reached");
}

async function setup(options: {
  driver?: "paseo" | "webhook";
  runKind?: "human_only" | "delay";
  bindingMissing?: boolean;
  archived?: boolean;
  watch?: boolean;
} = {}) {
  const session = new TimelineSession();
  if (options.archived) session.agents = [sampleAgent({ id: "agt_chat", archivedAt: "2026-12-01T00:00:00.000Z" })];
  const handle = new RouteTimelineHandle();
  session.handles.set("agt_chat", handle);
  const desk = await boot({ session });
  opened.push({ root: desk.root, close: () => desk.close() });
  const auth = await login(desk.app, desk.passphrase);
  const connRes = await human(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6999/ws" });
  expect(connRes.status).toBe(201);
  const connectionId = (await jsonBody<{ connection: { id: string } }>(connRes)).connection.id;
  if (options.watch !== false) {
    expect((await human(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
  }
  const projectRes = await human(desk, auth, "POST", "/api/projects", { name: "对话项目", defaultConnectionId: connectionId, defaultCwd: "/work/app" });
  expect(projectRes.status).toBe(201);
  const projectId = (await jsonBody<{ project: { id: string } }>(projectRes)).project.id;
  const templateRes = await human(desk, auth, "POST", "/api/templates", {
    name: `对话模板-${Math.random()}`,
    catalogConnectionId: connectionId,
    reuseStageAgent: false,
    stages: [{
      name: "对话",
      kind: "agent",
      position: 0,
      promptTemplate: "对话角色",
      modelCandidates: [{ provider: "omp/test", modeId: null, thinkingOptionId: null }],
      autoAdvance: true,
      isolateWorkspace: false,
    }],
  });
  expect(templateRes.status).toBe(201);
  const templateId = (await jsonBody<{ template: { id: string } }>(templateRes)).template.id;
  const taskRes = await human(desk, auth, "POST", "/api/tasks", { projectId, title: "对话任务", templateId, description: "" });
  expect(taskRes.status).toBe(201);
  const taskId = (await jsonBody<{ task: { id: string } }>(taskRes)).task.id;
  bindTaskSnapshot(desk.store, taskId, templateId);
  const stage = desk.store.workflow.listTaskStages(taskId)[0]!;
  const now = new Date().toISOString();
  const runId = newId("run");
  desk.store.runs.insertStageRun({
    id: runId,
    task_id: taskId,
    task_stage_id: stage.id,
    attempt: 1,
    kind: options.runKind ?? "agent",
    status: "running",
    connection_id: options.bindingMissing ? null : connectionId,
    paseo_agent_id: options.bindingMissing ? null : "agt_chat",
    paseo_agent_title: null,
    paseo_workspace_id: null,
    paseo_endpoint_generation: 0,
    provider: "omp/test",
    candidate_index: 0,
    fallback_history_json: "[]",
    spawn_nonce: null,
    unreconciled_nonce: null,
    pending_switch_json: null,
    cwd: "/work/app",
    wake_at: null,
    delivery_summary: null,
    delivered_by: null,
    last_message: null,
    error: null,
    started_at: now,
    finished_at: null,
    updated_at: now,
    auto_reject_parked: 0,
    ...(options.driver === "webhook" ? { driver_type: "webhook" as const } : {}),
  });
  desk.store.db.prepare("UPDATE task_stages SET status = 'active' WHERE id = ?").run(stage.id);
  desk.store.tasks.updateTask(taskId, { status: "in_progress", workflow_state: "running", current_stage_id: stage.id, current_run_id: runId, updated_at: now });
  return { desk, auth, session, handle, connectionId, projectId, templateId, taskId, stageId: stage.id, runId };
}

type SseBlock = { comment?: string; event?: string; frame?: ChatFrame };

async function openSse(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const nextBlock = async (): Promise<SseBlock | null> => {
    for (;;) {
      const index = buffer.indexOf("\n\n");
      if (index >= 0) {
        const raw = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (raw.startsWith(":")) return { comment: raw.slice(1).trim() };
        const event = /^event: (.+)$/m.exec(raw)?.[1];
        const data = /^data: (.+)$/m.exec(raw)?.[1];
        return { event, ...(data ? { frame: JSON.parse(data) as ChatFrame } : {}) };
      }
      const chunk = await reader.read();
      if (chunk.done) return null;
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  };
  const nextFrame = async (): Promise<ChatFrame> => {
    for (;;) {
      const block = await nextBlock();
      if (!block) throw new Error("SSE ended before a frame");
      if (block.frame) return block.frame;
    }
  };
  return {
    nextBlock,
    nextFrame,
    async close() { await reader.cancel(); },
  };
}

describe("stage chat read routes", () => {
  it.each(["human_only", "delay"] as const)("does not advertise or read a chat for a %s run", async (runKind) => {
    const { desk, auth, handle, connectionId, taskId, runId } = await setup({ runKind });
    const taskUrl = `/api/tasks/${taskId}`;
    const detail = await jsonBody<{ runs: Array<Record<string, unknown>> }>(await human(desk, auth, "GET", taskUrl));
    const run = detail.runs.find((item) => item.id === runId);
    expect(run).toMatchObject({ kind: runKind });
    expect(run).not.toHaveProperty("driverType");
    expect(run).not.toHaveProperty("capabilities");
    for (const path of ["timeline", "stream", `messages/${encodeURIComponent(`folio-chat:${runId}:test`)}/status?connectionId=${connectionId}&endpointGeneration=0&agentId=agt_chat`]) {
      const response = await human(desk, auth, "GET", `${taskUrl}/runs/${runId}/${path}`);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "unsupported_driver_capability" } });
    }
    expect(handle.requests).toHaveLength(0);
  });

  it("rejects a deferred timeline after a connected-to-connected handshake replacement", async () => {
    const { desk, auth, session, handle, taskId, runId } = await setup();
    const result = human(desk, auth, "GET", `/api/tasks/${taskId}/runs/${runId}/timeline`);
    await waitUntil(() => handle.pending.length === 1);
    session.epoch += 1;
    handle.pending[0]!.resolve(page({ entries: [entry(1, 1)] }));
    expect(await (await result).json()).toEqual({ available: false, reason: "offline", entries: [] });
  });

  it("discards a queued valid frame when the run rebinds before HTTP writes it", async () => {
    const { desk, auth, handle, taskId, runId } = await setup();
    handle.respond = () => page();
    const sse = await openSse(await human(desk, auth, "GET", `/api/tasks/${taskId}/runs/${runId}/stream`));
    expect((await sse.nextFrame()).type).toBe("snapshot");
    handle.emit(live(1));
    // Let iterator.next resolve, then invalidate before the awaiting HTTP consumer runs.
    await Promise.resolve();
    desk.store.db.prepare("UPDATE stage_runs SET paseo_agent_id = ? WHERE id = ?").run("agt_rebound", runId);
    expect(await sse.nextFrame()).toMatchObject({ type: "closed", reason: "run_changed" });
    expect(await sse.nextBlock()).toBeNull();
    await sse.close();
  });

  it("requires a human session and validates task/run ownership and query fields", async () => {
    const { desk, auth, taskId, runId } = await setup();
    expect((await desk.app.request(`http://localhost/api/tasks/${taskId}/runs/${runId}/timeline`)).status).toBe(401);
    expect((await desk.app.request(`http://localhost/api/tasks/${taskId}/runs/${runId}/stream`)).status).toBe(401);
    expect((await human(desk, auth, "GET", `/api/tasks/tsk_missing/runs/${runId}/timeline`)).status).toBe(404);
    expect((await human(desk, auth, "GET", `/api/tasks/${taskId}/runs/run_missing/timeline`)).status).toBe(404);
    const badDirection = await human(desk, auth, "GET", `/api/tasks/${taskId}/runs/${runId}/timeline?direction=sideways`);
    expect(badDirection.status).toBe(400);
    expect((await badDirection.json()) as { error: { code: string } }).toMatchObject({ error: { code: "bad_field" } });
    expect((await human(desk, auth, "GET", `/api/tasks/${taskId}/runs/${runId}/timeline?limit=0`)).status).toBe(400);
    expect((await human(desk, auth, "GET", `/api/tasks/${taskId}/runs/${runId}/timeline?limit=65`)).status).toBe(400);
    expect((await human(desk, auth, "GET", `/api/tasks/${taskId}/runs/${runId}/timeline?direction=after&epoch=ep`)).status).toBe(400);
    expect((await human(desk, auth, "GET", `/api/tasks/${taskId}/runs/${runId}/timeline?direction=before`)).status).toBe(400);
    expect((await human(desk, auth, "GET", `/api/tasks/${taskId}/runs/${runId}/stream?afterEpoch=ep`)).status).toBe(400);
  });

  it("refuses non-interactive drivers before touching Paseo and reports unavailable bindings honestly", async () => {
    const webhook = await setup({ driver: "webhook" });
    const webhookTimeline = await human(webhook.desk, webhook.auth, "GET", `/api/tasks/${webhook.taskId}/runs/${webhook.runId}/timeline`);
    expect(webhookTimeline.status).toBe(400);
    expect((await webhookTimeline.json()) as { error: { code: string } }).toMatchObject({ error: { code: "unsupported_driver_capability" } });
    expect((await human(webhook.desk, webhook.auth, "GET", `/api/tasks/${webhook.taskId}/runs/${webhook.runId}/stream`)).status).toBe(400);
    expect(webhook.handle.requests).toHaveLength(0);

    const missing = await setup({ bindingMissing: true });
    const absent = await human(missing.desk, missing.auth, "GET", `/api/tasks/${missing.taskId}/runs/${missing.runId}/timeline`);
    expect(absent.status).toBe(200);
    expect(await absent.json()).toEqual({ available: false, reason: "binding_missing", entries: [] });
    const stream = await human(missing.desk, missing.auth, "GET", `/api/tasks/${missing.taskId}/runs/${missing.runId}/stream`);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    const sse = await openSse(stream);
    expect(await sse.nextBlock()).toEqual({ comment: "connected" });
    expect(await sse.nextFrame()).toMatchObject({ type: "closed", reason: "binding_missing", agentId: "" });
    await sse.close();
  });

  it("returns unavailable for offline, endpoint_changed and archived runs", async () => {
    const offline = await setup();
    expect((await human(offline.desk, offline.auth, "POST", `/api/connections/${offline.connectionId}/unwatch`, {})).status).toBe(200);
    const offlineBody = await (await human(offline.desk, offline.auth, "GET", `/api/tasks/${offline.taskId}/runs/${offline.runId}/timeline`)).json();
    expect(offlineBody).toMatchObject({ available: false, reason: "offline", entries: [] });

    const retargeted = await setup();
    retargeted.desk.store.connections.updateConnection(retargeted.connectionId, { endpoint_generation: 1, updated_at: new Date().toISOString() });
    const endpointBody = await (await human(retargeted.desk, retargeted.auth, "GET", `/api/tasks/${retargeted.taskId}/runs/${retargeted.runId}/timeline`)).json();
    expect(endpointBody).toMatchObject({ available: false, reason: "endpoint_changed", entries: [] });

    const archived = await setup({ archived: true });
    const archivedBody = await (await human(archived.desk, archived.auth, "GET", `/api/tasks/${archived.taskId}/runs/${archived.runId}/timeline`)).json();
    expect(archivedBody).toMatchObject({ available: false, reason: "archived", entries: [] });
  });

  it("reads tail and cursor pages through the Paseo adapter with redacted safe entries", async () => {
    const { desk, auth, handle, taskId, runId, connectionId } = await setup();
    const secret = ["daemon", "secret", "value"].join("-");
    desk.secrets.set(connectionId, secret);
    handle.respond = () => page({
      window: { minSeq: 1, maxSeq: 5, nextSeq: 6 },
      startCursor: { epoch: EPOCH, seq: 1 },
      endCursor: { epoch: EPOCH, seq: 5 },
      retirements: [{ retireFromSeq: 3, seq: 4 }],
      entries: [
        entry(1, 1, { item: { type: "user_message", text: `hello ${secret}`, clientMessageId: "client_1" } }),
        entry(2, 3, { item: { type: "tool_call", name: "shell", detail: { type: "shell", command: `run ${secret}`, output: "SECRET OUTPUT" }, status: "completed" } }),
        entry(5, 5, { item: { type: "assistant_message", text: "done" } }),
      ],
    });
    const tail = await human(desk, auth, "GET", `/api/tasks/${taskId}/runs/${runId}/timeline?direction=tail&limit=10`);
    expect(tail.status).toBe(200);
    const tailBody = (await tail.json()) as ChatPage & { available: boolean; connectionId: string; endpointGeneration: number; agentId: string };
    expect(tailBody).toMatchObject({
      available: true,
      connectionId,
      endpointGeneration: 0,
      agentId: "agt_chat",
      epoch: EPOCH,
      window: { minSeq: 1, maxSeq: 5, nextSeq: 6 },
      startCursor: { epoch: EPOCH, seq: 1 },
      endCursor: { epoch: EPOCH, seq: 5 },
      retirements: [{ retireFromSeq: 3, seq: 4 }],
    });
    expect(tailBody.entries.map((item) => item.kind)).toEqual(["user", "tool", "assistant"]);
    expect(tailBody.entries[0]!.text).toContain("[REDACTED]");
    expect(tailBody.entries[1]).toMatchObject({ seq: 3, startSeq: 2, sourceSeqRanges: [{ startSeq: 2, endSeq: 3 }] });
    expect(JSON.stringify(tailBody)).not.toContain(secret);
    expect(JSON.stringify(tailBody)).not.toContain("SECRET OUTPUT");
    expect(handle.requests[0]).toMatchObject({ direction: "tail", limit: 10, projection: "projected", wholeTurns: true });

    const after = await human(desk, auth, "GET", `/api/tasks/${taskId}/runs/${runId}/timeline?direction=after&epoch=${EPOCH}&seq=5&limit=64`);
    expect(after.status).toBe(200);
    expect(handle.requests[1]).toMatchObject({ direction: "after", cursor: { epoch: EPOCH, seq: 5 }, limit: 64 });
  });

  it("streams snapshot then live entry frames and closes immediately on connection retarget", async () => {
    const { desk, auth, handle, connectionId, taskId, runId } = await setup();
    desk.secrets.set(connectionId, ["live", "secret"].join("-"));
    handle.respond = () => page({
      window: { minSeq: 1, maxSeq: 2, nextSeq: 3 },
      startCursor: { epoch: EPOCH, seq: 1 },
      endCursor: { epoch: EPOCH, seq: 2 },
      entries: [entry(1, 2)],
    });
    const response = await human(desk, auth, "GET", `/api/tasks/${taskId}/runs/${runId}/stream`);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const sse = await openSse(response);
    expect(await sse.nextBlock()).toEqual({ comment: "connected" });
    const snapshot = await sse.nextFrame();
    expect(snapshot).toMatchObject({ type: "snapshot", recoveryVersion: 1, connectionId, endpointGeneration: 0, agentId: "agt_chat" });
    if (snapshot.type !== "snapshot") throw new Error("expected snapshot");
    expect(snapshot.page.endCursor).toEqual({ epoch: EPOCH, seq: 2 });
    await waitUntil(() => handle.handler !== null);
    handle.emit(live(3, { type: "assistant_message", text: `stream ${["live", "secret"].join("-")}` }));
    const liveFrame = await sse.nextFrame();
    expect(liveFrame).toMatchObject({ type: "entry", recoveryVersion: 1, epoch: EPOCH, entry: { seq: 3, kind: "assistant", text: "stream [REDACTED]" } });

    const patch = await human(desk, auth, "PATCH", `/api/connections/${connectionId}`, { url: "ws://127.0.0.1:7000/ws" });
    expect(patch.status).toBe(200);
    const closed = await sse.nextFrame();
    expect(closed).toMatchObject({ type: "closed", connectionId, endpointGeneration: 0 });
    expect(closed.type === "closed" && closed.reason.length > 0).toBe(true);
    expect(await sse.nextBlock()).toBeNull();
    expect(handle.releases).toBeGreaterThan(0);
    handle.emit(live(4));
    await sse.close();
  });

  it("closes an active stream when the task current run changes and emits a closed frame for inactive runs", async () => {
    const { desk, auth, handle, taskId, runId } = await setup();
    handle.respond = () => page({ window: { minSeq: 1, maxSeq: 1, nextSeq: 2 }, endCursor: { epoch: EPOCH, seq: 1 }, entries: [entry(1, 1)] });
    const response = await human(desk, auth, "GET", `/api/tasks/${taskId}/runs/${runId}/stream`);
    const sse = await openSse(response);
    await sse.nextBlock();
    await sse.nextFrame();
    const now = new Date().toISOString();
    const run = desk.store.runs.getStageRun(runId)!;
    const replacementId = newId("run");
    desk.store.runs.insertStageRun({ ...run, id: replacementId, attempt: 2 });
    desk.store.tasks.updateTask(taskId, { current_run_id: replacementId, updated_at: now });
    const closed = await sse.nextFrame();
    expect(closed).toMatchObject({ type: "closed", reason: "run_changed" });
    await sse.close();

    const inactive = await human(desk, auth, "GET", `/api/tasks/${taskId}/runs/${runId}/stream`);
    const inactiveSse = await openSse(inactive);
    expect(await inactiveSse.nextBlock()).toEqual({ comment: "connected" });
    expect(await inactiveSse.nextFrame()).toMatchObject({ type: "closed", reason: "run_inactive", connectionId: run.connection_id, agentId: "agt_chat" });
    await inactiveSse.close();
  });

  it("streams after-cursor frames from query parameters and reports offline as a closed SSE frame", async () => {
    const { desk, auth, handle, taskId, runId, connectionId } = await setup();
    handle.respond = (options) => page({
      window: { minSeq: 1, maxSeq: 4, nextSeq: 5 },
      startCursor: { epoch: EPOCH, seq: options.cursor?.seq },
      endCursor: { epoch: EPOCH, seq: 4 },
      hasNewer: false,
      entries: [entry(3, 4)],
    });
    const response = await human(desk, auth, "GET", `/api/tasks/${taskId}/runs/${runId}/stream?afterEpoch=${EPOCH}&afterSeq=2`);
    const sse = await openSse(response);
    await sse.nextBlock();
    const pageFrame = await sse.nextFrame();
    expect(pageFrame).toMatchObject({ type: "page", recoveryVersion: 1 });
    expect(handle.requests[0]).toMatchObject({ direction: "after", cursor: { epoch: EPOCH, seq: 2 }, limit: 64 });
    await sse.close();

    expect((await human(desk, auth, "POST", `/api/connections/${connectionId}/unwatch`, {})).status).toBe(200);
    const offline = await human(desk, auth, "GET", `/api/tasks/${taskId}/runs/${runId}/stream`);
    const offlineSse = await openSse(offline);
    await offlineSse.nextBlock();
    expect(await offlineSse.nextFrame()).toMatchObject({ type: "closed", reason: "offline" });
    await offlineSse.close();
  });

  it("rejects a timeline read when the same run changes connection, endpoint generation or agent after the await", async () => {
    const mutations: Array<{ label: string; patch: Record<string, unknown> }> = [
      { label: "agent respawn", patch: { paseo_agent_id: "agt_respawned" } },
      { label: "connection", patch: { connection_id: "con_respawned" } },
      { label: "endpoint generation", patch: { paseo_endpoint_generation: 1 } },
    ];
    for (const mutation of mutations) {
      const { desk, auth, handle, taskId, runId } = await setup();
      handle.respond = () => undefined;
      const pendingResponse = human(desk, auth, "GET", `/api/tasks/${taskId}/runs/${runId}/timeline`);
      await waitUntil(() => handle.pending.length === 1);
      const pending = handle.pending.shift()!;
      desk.store.runs.updateStageRun(runId, { ...mutation.patch, updated_at: new Date().toISOString() });
      pending.resolve(page({
        window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
        endCursor: { epoch: EPOCH, seq: 1 },
        entries: [entry(1, 1)],
      }));
      const response = await pendingResponse;
      expect(response.status, mutation.label).toBe(200);
      expect(await response.json(), mutation.label).toEqual({ available: false, reason: "run_changed", entries: [] });
    }
  });

  it("closes an active SSE when the same run respawns its agent, including fences before live frames", async () => {
    const signaled = await setup();
    const snapshot = () => page({
      window: { minSeq: 1, maxSeq: 2, nextSeq: 3 },
      startCursor: { epoch: EPOCH, seq: 1 },
      endCursor: { epoch: EPOCH, seq: 2 },
      entries: [entry(1, 2)],
    });
    signaled.handle.respond = snapshot;
    const signaledResponse = await human(signaled.desk, signaled.auth, "GET", `/api/tasks/${signaled.taskId}/runs/${signaled.runId}/stream`);
    const signaledSse = await openSse(signaledResponse);
    await signaledSse.nextBlock();
    await signaledSse.nextFrame();
    await waitUntil(() => signaled.handle.handler !== null);
    signaled.desk.store.runs.updateStageRun(signaled.runId, {
      paseo_agent_id: "agt_respawned",
      updated_at: new Date().toISOString(),
    });
    const signaledClosed = await signaledSse.nextFrame();
    expect(signaledClosed).toMatchObject({
      type: "closed",
      reason: "run_changed",
      connectionId: signaled.connectionId,
      endpointGeneration: 0,
      agentId: "agt_chat",
    });
    expect(signaled.handle.releases).toBeGreaterThan(0);
    await signaledSse.close();

    const liveFixture = await setup();
    liveFixture.handle.respond = snapshot;
    const liveResponse = await human(liveFixture.desk, liveFixture.auth, "GET", `/api/tasks/${liveFixture.taskId}/runs/${liveFixture.runId}/stream`);
    const liveSse = await openSse(liveResponse);
    await liveSse.nextBlock();
    await liveSse.nextFrame();
    await waitUntil(() => liveFixture.handle.handler !== null);
    liveFixture.desk.store.db.prepare("UPDATE stage_runs SET paseo_agent_id = ? WHERE id = ?").run("agt_raw_respawned", liveFixture.runId);
    liveFixture.handle.emit(live(3));
    const liveClosed = await liveSse.nextFrame();
    expect(liveClosed).toMatchObject({ type: "closed", reason: "run_changed", agentId: "agt_chat" });
    expect(JSON.stringify(liveClosed)).not.toContain('"entry"');
    await liveSse.close();
  });

  it("rejects raw timeline pages with null agent, missing or mismatched agentId/agent.id, or empty epoch", async () => {
    const { desk, auth, handle, taskId, runId } = await setup();
    const cases: Array<{ label: string; raw: RawTimelinePage; reason: string }> = [
      { label: "null agent", raw: page({ agent: null }), reason: "agent_mismatch" },
      { label: "missing agentId", raw: page({ agentId: undefined }), reason: "agent_mismatch" },
      { label: "mismatched agentId", raw: page({ agentId: "agt_other" }), reason: "agent_mismatch" },
      { label: "empty agent.id", raw: page({ agent: { id: "" } }), reason: "agent_mismatch" },
      { label: "mismatched agent.id", raw: page({ agent: { id: "agt_other" } }), reason: "agent_mismatch" },
      { label: "empty epoch", raw: page({ epoch: "" }), reason: "read_failed" },
      { label: "blank epoch", raw: page({ epoch: "   " }), reason: "read_failed" },
    ];
    for (const item of cases) {
      handle.respond = () => item.raw;
      const res = await human(desk, auth, "GET", `/api/tasks/${taskId}/runs/${runId}/timeline?direction=tail&limit=10`);
      expect(res.status, item.label).toBe(200);
      expect(await res.json(), item.label).toEqual({ available: false, reason: item.reason, entries: [] });
    }
    handle.respond = () => page({ window: { minSeq: 1, maxSeq: 1, nextSeq: 2 }, endCursor: { epoch: EPOCH, seq: 1 }, entries: [entry(1, 1)] });
    const ok = await human(desk, auth, "GET", `/api/tasks/${taskId}/runs/${runId}/timeline?direction=tail&limit=10`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ available: true, epoch: EPOCH, agentId: "agt_chat" });
  });

  it("guards bridge timeline validation after shutdown without reading the closed store", async () => {
    const session = new TimelineSession();
    const handle = new RouteTimelineHandle();
    session.handles.set("agt_chat", handle);
    const desk = await boot({ session });
    const auth = await login(desk.app, desk.passphrase);
    const connRes = await human(desk, auth, "POST", "/api/connections", { name: "关闭", url: "ws://127.0.0.1:6998/ws" });
    const connectionId = (await jsonBody<{ connection: { id: string } }>(connRes)).connection.id;
    expect((await human(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
    const openedTimeline = desk.bridge.openAgentTimeline(connectionId, "agt_chat", 0);
    expect(openedTimeline.timeline).not.toBeNull();
    expect(openedTimeline.isValid()).toBe(true);
    await desk.close();
    await cleanup(desk.root);
    expect(() => openedTimeline.isValid()).not.toThrow();
    expect(openedTimeline.isValid()).toBe(false);
  });
});
